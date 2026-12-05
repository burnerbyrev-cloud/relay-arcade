"""Relay Arcade FastAPI + WebSocket backend."""

from contextlib import asynccontextmanager
import os
import re
from typing import Any

from fastapi import Depends, FastAPI, Header, HTTPException, Query, WebSocket, WebSocketDisconnect, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from db import db, init_db
from security import create_token, hash_password, verify_password, verify_token
from ws_manager import ws_manager

USERNAME_RE = re.compile(r"^[a-zA-Z0-9_]{3,24}$")
STATIC_DIR = os.path.join(os.path.dirname(__file__), "static")
ALLOWED_FRAMES = {"orange", "gold", "neon", "cyber"}


def compute_level_and_rank(xp: int) -> tuple[int, str, int]:
    """Compute gamer level, Omlet-style rank tier, and XP toward next level."""
    level = 1 + max(0, xp) // 50
    progress = max(0, xp) % 50
    if level >= 20:
        rank = "Legend"
    elif level >= 12:
        rank = "Elite"
    elif level >= 6:
        rank = "Pro"
    elif level >= 3:
        rank = "Junior"
    else:
        rank = "Rookie"
    return level, rank, progress


def _award_xp(user_id: int, amount: int) -> None:
    if amount > 0:
        db.execute("UPDATE users SET xp = xp + ? WHERE id = ?", (amount, user_id))


def _serialize_user(row: dict[str, Any]) -> dict[str, Any]:
    xp = int(row.get("xp", 0))
    level, rank, xp_in_level = compute_level_and_rank(xp)
    return {
        "id": int(row["id"]),
        "username": row["username"],
        "display_name": row["display_name"],
        "bio": row.get("bio", ""),
        "xp": xp,
        "level": level,
        "rank": rank,
        "xp_in_level": xp_in_level,
        "tokens": int(row.get("tokens", 100)),
        "favorite_games": row.get("favorite_games", "Minecraft,Roblox,Valorant"),
        "frame": row.get("frame", "orange"),
        "created_at": str(row["created_at"]),
    }


@asynccontextmanager
async def lifespan(_app: FastAPI):
    init_db()
    yield


app = FastAPI(title="Relay Arcade API", version="2.0.0", lifespan=lifespan)
app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)


class RegisterRequest(BaseModel):
    username: str = Field(min_length=3, max_length=24)
    password: str = Field(min_length=6, max_length=128)
    display_name: str = Field(default="", max_length=48)
    bio: str = Field(default="", max_length=200)


class LoginRequest(BaseModel):
    username: str
    password: str


class UpdateProfileRequest(BaseModel):
    display_name: str | None = Field(default=None, max_length=48)
    bio: str | None = Field(default=None, max_length=200)
    favorite_games: str | None = Field(default=None, max_length=120)
    frame: str | None = Field(default=None, max_length=16)


class CreatePostRequest(BaseModel):
    content: str = Field(min_length=1, max_length=500)
    game_tag: str = Field(default="General", max_length=32)


class CreateCommentRequest(BaseModel):
    content: str = Field(min_length=1, max_length=300)


class CreateSquadRequest(BaseModel):
    name: str = Field(min_length=2, max_length=48)
    game_tag: str = Field(default="Minecraft", max_length=32)
    description: str = Field(default="", max_length=200)
    max_members: int = Field(default=10, ge=2, le=100)


class CreateStreamRequest(BaseModel):
    title: str = Field(min_length=2, max_length=80)
    game_tag: str = Field(default="Minecraft", max_length=32)


def _extract_bearer(authorization: str | None) -> str | None:
    if not authorization:
        return None
    parts = authorization.split(" ", 1)
    if len(parts) == 2 and parts[0].lower() == "bearer":
        return parts[1].strip()
    return None


def get_optional_user(authorization: str | None = Header(default=None)) -> dict[str, Any] | None:
    token = _extract_bearer(authorization)
    if not token:
        return None
    claims = verify_token(token)
    if not claims:
        return None
    row = db.fetchone(
        """
        SELECT id, username, display_name, bio, xp, tokens, favorite_games, frame, created_at
        FROM users WHERE id = ?
        """,
        (int(claims["uid"]),),
    )
    return _serialize_user(row) if row else None


def get_current_user(user: dict[str, Any] | None = Depends(get_optional_user)) -> dict[str, Any]:
    if not user:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Authentication required")
    return user


def _serialize_post(row: dict[str, Any]) -> dict[str, Any]:
    xp = int(row.get("xp", 0))
    level, rank, _ = compute_level_and_rank(xp)
    return {
        "id": int(row["id"]),
        "content": row["content"],
        "game_tag": row.get("game_tag", "General"),
        "created_at": str(row["created_at"]),
        "author": {
            "id": int(row["user_id"]),
            "username": row["username"],
            "display_name": row["display_name"],
            "level": level,
            "rank": rank,
            "frame": row.get("frame", "orange"),
        },
        "like_count": int(row["like_count"]),
        "buff_total": int(row.get("buff_total") or 0),
        "comment_count": int(row["comment_count"]),
        "liked_by_me": bool(row["liked_by_me"]),
    }


def _fetch_post_by_id(post_id: int, viewer_id: int) -> dict[str, Any] | None:
    row = db.fetchone(
        """
        SELECT
            p.id,
            p.user_id,
            p.content,
            p.game_tag,
            p.created_at,
            u.username,
            u.display_name,
            u.xp,
            u.frame,
            (SELECT COUNT(*) FROM likes l WHERE l.post_id = p.id) AS like_count,
            (SELECT COALESCE(SUM(b.amount), 0) FROM buffs b WHERE b.post_id = p.id) AS buff_total,
            (SELECT COUNT(*) FROM comments c WHERE c.post_id = p.id) AS comment_count,
            EXISTS(SELECT 1 FROM likes l WHERE l.post_id = p.id AND l.user_id = ?) AS liked_by_me
        FROM posts p
        JOIN users u ON u.id = p.user_id
        WHERE p.id = ?
        """,
        (viewer_id, post_id),
    )
    return _serialize_post(row) if row else None


@app.get("/healthz")
def healthz() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/")
def serve_index() -> FileResponse:
    return FileResponse(os.path.join(STATIC_DIR, "index.html"))


@app.post("/api/auth/register", status_code=status.HTTP_201_CREATED)
def register(body: RegisterRequest) -> dict[str, Any]:
    username = body.username.strip().lower()
    if not USERNAME_RE.match(username):
        raise HTTPException(
            status_code=400,
            detail="Username must be 3-24 characters (letters, numbers, underscores).",
        )
    if db.fetchone("SELECT id FROM users WHERE username = ?", (username,)):
        raise HTTPException(status_code=409, detail="Username is already taken.")

    display_name = body.display_name.strip() or username
    user_id = db.insert_returning_id(
        "INSERT INTO users (username, display_name, bio, password_hash) VALUES (?, ?, ?, ?)",
        (username, display_name, body.bio.strip(), hash_password(body.password)),
    )
    row = db.fetchone(
        "SELECT id, username, display_name, bio, xp, tokens, favorite_games, frame, created_at FROM users WHERE id = ?",
        (user_id,),
    )
    assert row is not None
    return {"token": create_token(user_id, username), "user": _serialize_user(row)}


@app.post("/api/auth/login")
def login(body: LoginRequest) -> dict[str, Any]:
    username = body.username.strip().lower()
    row = db.fetchone(
        """
        SELECT id, username, display_name, bio, password_hash, xp, tokens, favorite_games, frame, created_at
        FROM users WHERE username = ?
        """,
        (username,),
    )
    if not row or not verify_password(body.password, row["password_hash"]):
        raise HTTPException(status_code=401, detail="Invalid username or password.")

    return {"token": create_token(int(row["id"]), row["username"]), "user": _serialize_user(row)}


@app.get("/api/auth/me")
def me(user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
    return {"user": user}


@app.patch("/api/auth/me")
def update_me(body: UpdateProfileRequest, user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
    display_name = body.display_name.strip() if body.display_name is not None else user["display_name"]
    if not display_name:
        display_name = user["username"]
    bio = body.bio.strip() if body.bio is not None else user["bio"]
    favorite_games = body.favorite_games.strip() if body.favorite_games is not None else user["favorite_games"]
    frame = body.frame.strip().lower() if body.frame is not None else user["frame"]
    if frame not in ALLOWED_FRAMES:
        raise HTTPException(status_code=400, detail="Invalid avatar frame.")

    db.execute(
        "UPDATE users SET display_name = ?, bio = ?, favorite_games = ?, frame = ? WHERE id = ?",
        (display_name, bio, favorite_games, frame, int(user["id"])),
    )
    row = db.fetchone(
        "SELECT id, username, display_name, bio, xp, tokens, favorite_games, frame, created_at FROM users WHERE id = ?",
        (int(user["id"]),),
    )
    assert row is not None
    return {"user": _serialize_user(row)}


@app.get("/api/posts")
def list_posts(
    limit: int = Query(default=30, ge=1, le=100),
    offset: int = Query(default=0, ge=0),
    game: str | None = Query(default=None),
    viewer: dict[str, Any] | None = Depends(get_optional_user),
) -> dict[str, Any]:
    viewer_id = int(viewer["id"]) if viewer else -1
    if game and game.strip().lower() != "all":
        rows = db.fetchall(
            """
            SELECT
                p.id, p.user_id, p.content, p.game_tag, p.created_at,
                u.username, u.display_name, u.xp, u.frame,
                (SELECT COUNT(*) FROM likes l WHERE l.post_id = p.id) AS like_count,
                (SELECT COALESCE(SUM(b.amount), 0) FROM buffs b WHERE b.post_id = p.id) AS buff_total,
                (SELECT COUNT(*) FROM comments c WHERE c.post_id = p.id) AS comment_count,
                EXISTS(SELECT 1 FROM likes l WHERE l.post_id = p.id AND l.user_id = ?) AS liked_by_me
            FROM posts p
            JOIN users u ON u.id = p.user_id
            WHERE LOWER(p.game_tag) = LOWER(?)
            ORDER BY p.id DESC
            LIMIT ? OFFSET ?
            """,
            (viewer_id, game.strip(), limit, offset),
        )
    else:
        rows = db.fetchall(
            """
            SELECT
                p.id, p.user_id, p.content, p.game_tag, p.created_at,
                u.username, u.display_name, u.xp, u.frame,
                (SELECT COUNT(*) FROM likes l WHERE l.post_id = p.id) AS like_count,
                (SELECT COALESCE(SUM(b.amount), 0) FROM buffs b WHERE b.post_id = p.id) AS buff_total,
                (SELECT COUNT(*) FROM comments c WHERE c.post_id = p.id) AS comment_count,
                EXISTS(SELECT 1 FROM likes l WHERE l.post_id = p.id AND l.user_id = ?) AS liked_by_me
            FROM posts p
            JOIN users u ON u.id = p.user_id
            ORDER BY p.id DESC
            LIMIT ? OFFSET ?
            """,
            (viewer_id, limit, offset),
        )
    return {"posts": [_serialize_post(r) for r in rows]}


@app.post("/api/posts", status_code=status.HTTP_201_CREATED)
async def create_post(
    body: CreatePostRequest,
    user: dict[str, Any] = Depends(get_current_user),
) -> dict[str, Any]:
    content = body.content.strip()
    if not content:
        raise HTTPException(status_code=400, detail="Post content cannot be empty.")
    game_tag = body.game_tag.strip() or "General"

    post_id = db.insert_returning_id(
        "INSERT INTO posts (user_id, content, game_tag) VALUES (?, ?, ?)",
        (int(user["id"]), content, game_tag),
    )
    _award_xp(int(user["id"]), 15)
    post = _fetch_post_by_id(post_id, int(user["id"]))
    assert post is not None
    await ws_manager.broadcast("new_post", post)
    return {"post": post}


@app.delete("/api/posts/{post_id}")
async def delete_post(post_id: int, user: dict[str, Any] = Depends(get_current_user)) -> dict[str, bool]:
    existing = db.fetchone("SELECT id, user_id FROM posts WHERE id = ?", (post_id,))
    if not existing:
        raise HTTPException(status_code=404, detail="Post not found.")
    if int(existing["user_id"]) != int(user["id"]):
        raise HTTPException(status_code=403, detail="You can only delete your own posts.")

    db.execute("DELETE FROM posts WHERE id = ?", (post_id,))
    await ws_manager.broadcast("post_deleted", {"post_id": post_id})
    return {"deleted": True}


@app.post("/api/posts/{post_id}/like")
async def toggle_like(post_id: int, user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
    target = db.fetchone("SELECT id, user_id FROM posts WHERE id = ?", (post_id,))
    if not target:
        raise HTTPException(status_code=404, detail="Post not found.")

    uid = int(user["id"])
    existing = db.fetchone("SELECT 1 AS ok FROM likes WHERE user_id = ? AND post_id = ?", (uid, post_id))
    if existing:
        db.execute("DELETE FROM likes WHERE user_id = ? AND post_id = ?", (uid, post_id))
        liked = False
    else:
        db.execute("INSERT INTO likes (user_id, post_id) VALUES (?, ?)", (uid, post_id))
        liked = True
        _award_xp(int(target["user_id"]), 3)

    row = db.fetchone("SELECT COUNT(*) AS cnt FROM likes WHERE post_id = ?", (post_id,))
    like_count = int(row["cnt"]) if row else 0
    await ws_manager.broadcast("post_liked", {"post_id": post_id, "like_count": like_count})
    return {"post_id": post_id, "liked": liked, "like_count": like_count}


@app.post("/api/posts/{post_id}/buff")
async def send_buff(post_id: int, user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
    target = db.fetchone("SELECT id, user_id FROM posts WHERE id = ?", (post_id,))
    if not target:
        raise HTTPException(status_code=404, detail="Post not found.")

    uid = int(user["id"])
    cost = 10
    if int(user["tokens"]) < cost:
        raise HTTPException(status_code=400, detail="Not enough Arcade Tokens to send a Buff.")

    db.execute("UPDATE users SET tokens = tokens - ? WHERE id = ? AND tokens >= ?", (cost, uid, cost))
    db.insert_returning_id(
        "INSERT INTO buffs (from_user_id, post_id, amount) VALUES (?, ?, ?)",
        (uid, post_id, cost),
    )
    _award_xp(int(target["user_id"]), 10)
    _award_xp(uid, 5)

    tot = db.fetchone("SELECT COALESCE(SUM(amount), 0) AS total FROM buffs WHERE post_id = ?", (post_id,))
    buff_total = int(tot["total"]) if tot else 0
    me_row = db.fetchone("SELECT tokens FROM users WHERE id = ?", (uid,))
    new_tokens = int(me_row["tokens"]) if me_row else 0

    await ws_manager.broadcast(
        "post_buffed",
        {"post_id": post_id, "buff_total": buff_total, "from": user["username"]},
    )
    return {"post_id": post_id, "buff_total": buff_total, "tokens": new_tokens}


@app.get("/api/posts/{post_id}/comments")
def list_comments(post_id: int) -> dict[str, Any]:
    if not db.fetchone("SELECT id FROM posts WHERE id = ?", (post_id,)):
        raise HTTPException(status_code=404, detail="Post not found.")

    rows = db.fetchall(
        """
        SELECT c.id, c.post_id, c.content, c.created_at, u.id AS user_id, u.username, u.display_name, u.xp
        FROM comments c
        JOIN users u ON u.id = c.user_id
        WHERE c.post_id = ?
        ORDER BY c.id ASC
        """,
        (post_id,),
    )
    comments = []
    for r in rows:
        lvl, rank, _ = compute_level_and_rank(int(r.get("xp", 0)))
        comments.append(
            {
                "id": int(r["id"]),
                "post_id": int(r["post_id"]),
                "content": r["content"],
                "created_at": str(r["created_at"]),
                "author": {
                    "id": int(r["user_id"]),
                    "username": r["username"],
                    "display_name": r["display_name"],
                    "level": lvl,
                    "rank": rank,
                },
            }
        )
    return {"comments": comments}


@app.post("/api/posts/{post_id}/comments", status_code=status.HTTP_201_CREATED)
async def create_comment(
    post_id: int,
    body: CreateCommentRequest,
    user: dict[str, Any] = Depends(get_current_user),
) -> dict[str, Any]:
    if not db.fetchone("SELECT id FROM posts WHERE id = ?", (post_id,)):
        raise HTTPException(status_code=404, detail="Post not found.")

    content = body.content.strip()
    if not content:
        raise HTTPException(status_code=400, detail="Comment cannot be empty.")

    cid = db.insert_returning_id(
        "INSERT INTO comments (post_id, user_id, content) VALUES (?, ?, ?)",
        (post_id, int(user["id"]), content),
    )
    _award_xp(int(user["id"]), 5)
    row = db.fetchone(
        """
        SELECT c.id, c.post_id, c.content, c.created_at, u.id AS user_id, u.username, u.display_name, u.xp
        FROM comments c
        JOIN users u ON u.id = c.user_id
        WHERE c.id = ?
        """,
        (cid,),
    )
    assert row is not None
    lvl, rank, _ = compute_level_and_rank(int(row.get("xp", 0)))
    comment = {
        "id": int(row["id"]),
        "post_id": int(row["post_id"]),
        "content": row["content"],
        "created_at": str(row["created_at"]),
        "author": {
            "id": int(row["user_id"]),
            "username": row["username"],
            "display_name": row["display_name"],
            "level": lvl,
            "rank": rank,
        },
    }
    count_row = db.fetchone("SELECT COUNT(*) AS cnt FROM comments WHERE post_id = ?", (post_id,))
    comment_count = int(count_row["cnt"]) if count_row else 0
    await ws_manager.broadcast(
        "new_comment",
        {"post_id": post_id, "comment": comment, "comment_count": comment_count},
    )
    return {"comment": comment}


@app.get("/api/squads")
def list_squads(viewer: dict[str, Any] | None = Depends(get_optional_user)) -> dict[str, Any]:
    viewer_id = int(viewer["id"]) if viewer else -1
    rows = db.fetchall(
        """
        SELECT
            s.id, s.name, s.game_tag, s.description, s.max_members, s.created_at,
            u.username AS owner_username, u.display_name AS owner_display_name,
            (SELECT COUNT(*) FROM squad_members sm WHERE sm.squad_id = s.id) AS member_count,
            EXISTS(SELECT 1 FROM squad_members sm WHERE sm.squad_id = s.id AND sm.user_id = ?) AS joined_by_me
        FROM squads s
        JOIN users u ON u.id = s.owner_id
        ORDER BY s.id DESC
        LIMIT 50
        """,
        (viewer_id,),
    )
    squads = [
        {
            "id": int(r["id"]),
            "name": r["name"],
            "game_tag": r["game_tag"],
            "description": r["description"],
            "max_members": int(r["max_members"]),
            "member_count": int(r["member_count"]),
            "joined_by_me": bool(r["joined_by_me"]),
            "owner": {"username": r["owner_username"], "display_name": r["owner_display_name"]},
            "created_at": str(r["created_at"]),
        }
        for r in rows
    ]
    return {"squads": squads}


@app.post("/api/squads", status_code=status.HTTP_201_CREATED)
async def create_squad(body: CreateSquadRequest, user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
    uid = int(user["id"])
    sid = db.insert_returning_id(
        "INSERT INTO squads (owner_id, name, game_tag, description, max_members) VALUES (?, ?, ?, ?, ?)",
        (uid, body.name.strip(), body.game_tag.strip() or "General", body.description.strip(), body.max_members),
    )
    db.execute("INSERT INTO squad_members (squad_id, user_id) VALUES (?, ?)", (sid, uid))
    _award_xp(uid, 20)
    squad = {
        "id": sid,
        "name": body.name.strip(),
        "game_tag": body.game_tag.strip() or "General",
        "description": body.description.strip(),
        "max_members": body.max_members,
        "member_count": 1,
        "joined_by_me": True,
        "owner": {"username": user["username"], "display_name": user["display_name"]},
    }
    await ws_manager.broadcast("new_squad", squad)
    return {"squad": squad}


@app.post("/api/squads/{squad_id}/join")
def toggle_squad_join(squad_id: int, user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
    squad = db.fetchone("SELECT id, max_members FROM squads WHERE id = ?", (squad_id,))
    if not squad:
        raise HTTPException(status_code=404, detail="Squad not found.")
    uid = int(user["id"])
    existing = db.fetchone(
        "SELECT 1 AS ok FROM squad_members WHERE squad_id = ? AND user_id = ?",
        (squad_id, uid),
    )
    if existing:
        db.execute("DELETE FROM squad_members WHERE squad_id = ? AND user_id = ?", (squad_id, uid))
        joined = False
    else:
        cnt_row = db.fetchone("SELECT COUNT(*) AS cnt FROM squad_members WHERE squad_id = ?", (squad_id,))
        cnt = int(cnt_row["cnt"]) if cnt_row else 0
        if cnt >= int(squad["max_members"]):
            raise HTTPException(status_code=400, detail="Squad is full.")
        db.execute("INSERT INTO squad_members (squad_id, user_id) VALUES (?, ?)", (squad_id, uid))
        joined = True
        _award_xp(uid, 5)

    cnt_row = db.fetchone("SELECT COUNT(*) AS cnt FROM squad_members WHERE squad_id = ?", (squad_id,))
    return {"squad_id": squad_id, "joined": joined, "member_count": int(cnt_row["cnt"]) if cnt_row else 0}


@app.get("/api/streams")
def list_streams() -> dict[str, Any]:
    rows = db.fetchall(
        """
        SELECT st.id, st.title, st.game_tag, st.is_live, st.created_at,
               u.id AS host_id, u.username, u.display_name, u.xp, u.frame
        FROM streams st
        JOIN users u ON u.id = st.host_id
        WHERE st.is_live = 1
        ORDER BY st.id DESC
        LIMIT 25
        """
    )
    streams = []
    for r in rows:
        lvl, rank, _ = compute_level_and_rank(int(r.get("xp", 0)))
        streams.append(
            {
                "id": int(r["id"]),
                "title": r["title"],
                "game_tag": r["game_tag"],
                "is_live": bool(r["is_live"]),
                "created_at": str(r["created_at"]),
                "host": {
                    "id": int(r["host_id"]),
                    "username": r["username"],
                    "display_name": r["display_name"],
                    "level": lvl,
                    "rank": rank,
                    "frame": r.get("frame", "orange"),
                },
            }
        )
    return {"streams": streams}


@app.post("/api/streams", status_code=status.HTTP_201_CREATED)
async def start_stream(body: CreateStreamRequest, user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
    uid = int(user["id"])
    # End any previous active stream by this host
    db.execute("UPDATE streams SET is_live = 0 WHERE host_id = ? AND is_live = 1", (uid,))
    sid = db.insert_returning_id(
        "INSERT INTO streams (host_id, title, game_tag, is_live) VALUES (?, ?, ?, 1)",
        (uid, body.title.strip(), body.game_tag.strip() or "Minecraft"),
    )
    _award_xp(uid, 25)
    stream = {
        "id": sid,
        "title": body.title.strip(),
        "game_tag": body.game_tag.strip() or "Minecraft",
        "is_live": True,
        "host": {
            "id": uid,
            "username": user["username"],
            "display_name": user["display_name"],
            "level": user["level"],
            "rank": user["rank"],
            "frame": user["frame"],
        },
    }
    await ws_manager.broadcast("stream_started", stream)
    return {"stream": stream}


@app.post("/api/streams/{stream_id}/end")
async def end_stream(stream_id: int, user: dict[str, Any] = Depends(get_current_user)) -> dict[str, bool]:
    existing = db.fetchone("SELECT id, host_id FROM streams WHERE id = ?", (stream_id,))
    if not existing:
        raise HTTPException(status_code=404, detail="Stream not found.")
    if int(existing["host_id"]) != int(user["id"]):
        raise HTTPException(status_code=403, detail="Only the host can end this stream.")
    db.execute("UPDATE streams SET is_live = 0 WHERE id = ?", (stream_id,))
    await ws_manager.broadcast("stream_ended", {"stream_id": stream_id})
    return {"ended": True}


@app.get("/api/users/{username}")
def get_profile(
    username: str,
    viewer: dict[str, Any] | None = Depends(get_optional_user),
) -> dict[str, Any]:
    target = db.fetchone(
        "SELECT id, username, display_name, bio, xp, tokens, favorite_games, frame, created_at FROM users WHERE username = ?",
        (username.strip().lower(),),
    )
    if not target:
        raise HTTPException(status_code=404, detail="User not found.")

    uid = int(target["id"])
    followers = db.fetchone("SELECT COUNT(*) AS cnt FROM follows WHERE following_id = ?", (uid,))
    following = db.fetchone("SELECT COUNT(*) AS cnt FROM follows WHERE follower_id = ?", (uid,))
    posts_count = db.fetchone("SELECT COUNT(*) AS cnt FROM posts WHERE user_id = ?", (uid,))

    is_following = False
    if viewer:
        rel = db.fetchone(
            "SELECT 1 AS ok FROM follows WHERE follower_id = ? AND following_id = ?",
            (int(viewer["id"]), uid),
        )
        is_following = rel is not None

    prof = _serialize_user(target)
    prof["followers_count"] = int(followers["cnt"]) if followers else 0
    prof["following_count"] = int(following["cnt"]) if following else 0
    prof["posts_count"] = int(posts_count["cnt"]) if posts_count else 0
    prof["is_following"] = is_following
    return {"profile": prof}


@app.post("/api/users/{username}/follow")
def toggle_follow(username: str, user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
    target = db.fetchone("SELECT id, username FROM users WHERE username = ?", (username.strip().lower(),))
    if not target:
        raise HTTPException(status_code=404, detail="User not found.")

    uid = int(user["id"])
    tid = int(target["id"])
    if uid == tid:
        raise HTTPException(status_code=400, detail="You cannot follow yourself.")

    existing = db.fetchone(
        "SELECT 1 AS ok FROM follows WHERE follower_id = ? AND following_id = ?",
        (uid, tid),
    )
    if existing:
        db.execute("DELETE FROM follows WHERE follower_id = ? AND following_id = ?", (uid, tid))
        following = False
    else:
        db.execute("INSERT INTO follows (follower_id, following_id) VALUES (?, ?)", (uid, tid))
        following = True

    row = db.fetchone("SELECT COUNT(*) AS cnt FROM follows WHERE following_id = ?", (tid,))
    return {"following": following, "followers_count": int(row["cnt"]) if row else 0}


@app.get("/api/chat")
def list_chat(
    room: str = Query(default="global", max_length=64),
    limit: int = Query(default=50, ge=1, le=100),
) -> dict[str, Any]:
    rows = db.fetchall(
        """
        SELECT m.id, m.room, m.content, m.created_at, u.id AS user_id, u.username, u.display_name, u.xp
        FROM chat_messages m
        JOIN users u ON u.id = m.user_id
        WHERE m.room = ?
        ORDER BY m.id DESC
        LIMIT ?
        """,
        (room.strip() or "global", limit),
    )
    messages = []
    for r in reversed(rows):
        lvl, rank, _ = compute_level_and_rank(int(r.get("xp", 0)))
        messages.append(
            {
                "id": int(r["id"]),
                "room": r["room"],
                "content": r["content"],
                "created_at": str(r["created_at"]),
                "author": {
                    "id": int(r["user_id"]),
                    "username": r["username"],
                    "display_name": r["display_name"],
                    "level": lvl,
                    "rank": rank,
                },
            }
        )
    return {"messages": messages}


@app.websocket("/ws")
async def websocket_endpoint(
    websocket: WebSocket,
    token: str | None = Query(default=None),
    room: str = Query(default="global"),
) -> None:
    user: dict[str, Any] | None = None
    if token:
        claims = verify_token(token)
        if claims:
            row = db.fetchone(
                "SELECT id, username, display_name, bio, xp, tokens, favorite_games, frame, created_at FROM users WHERE id = ?",
                (int(claims["uid"]),),
            )
            if row:
                user = _serialize_user(row)

    active_room = room.strip() or "global"
    await ws_manager.connect(websocket, user, room=active_room)
    try:
        while True:
            payload = await websocket.receive_json()
            msg_type = payload.get("type")
            if msg_type == "ping":
                await websocket.send_json({"type": "pong"})
                continue

            if msg_type == "join_room":
                new_room = str(payload.get("room", "global")).strip()[:64] or "global"
                active_room = new_room
                await ws_manager.set_room(websocket, active_room)
                continue

            if msg_type == "chat":
                if not user:
                    await websocket.send_json({"type": "error", "data": {"message": "Sign in to chat."}})
                    continue
                target_room = str(payload.get("room", active_room)).strip()[:64] or "global"
                content = str(payload.get("content", "")).strip()
                if not content or len(content) > 500:
                    continue
                mid = db.insert_returning_id(
                    "INSERT INTO chat_messages (user_id, room, content) VALUES (?, ?, ?)",
                    (int(user["id"]), target_room, content),
                )
                _award_xp(int(user["id"]), 2)
                row = db.fetchone("SELECT created_at FROM chat_messages WHERE id = ?", (mid,))
                await ws_manager.broadcast(
                    "chat_message",
                    {
                        "id": mid,
                        "room": target_room,
                        "content": content,
                        "created_at": str(row["created_at"]) if row else "",
                        "author": {
                            "id": int(user["id"]),
                            "username": user["username"],
                            "display_name": user["display_name"],
                            "level": user["level"],
                            "rank": user["rank"],
                        },
                    },
                    room=target_room,
                )
    except WebSocketDisconnect:
        await ws_manager.disconnect(websocket)
    except Exception:
        await ws_manager.disconnect(websocket)
