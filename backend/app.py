"""Relay Arcade FastAPI + Multi-Conversation WebSocket backend."""

from contextlib import asynccontextmanager
import os
import re
from typing import Any
import uuid

from fastapi import Depends, FastAPI, File, Header, HTTPException, Query, Response, UploadFile, WebSocket, WebSocketDisconnect, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from db import db, init_db
import s3
from security import create_token, hash_password, verify_password, verify_token
from ws_manager import ws_manager

USERNAME_RE = re.compile(r"^[a-zA-Z0-9_]{3,24}$")
STATIC_DIR = os.path.join(os.path.dirname(__file__), "static")
ALLOWED_IMAGE_TYPES = {
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
    "image/gif": "gif",
}
MAX_UPLOAD_BYTES = 4 * 1024 * 1024


def compute_level(xp: int) -> tuple[int, int]:
    level = 1 + max(0, xp) // 100
    progress = max(0, xp) % 100
    return level, progress


def _serialize_user(row: dict[str, Any]) -> dict[str, Any]:
    xp = int(row.get("xp", 0))
    level, xp_progress = compute_level(xp)
    return {
        "id": int(row["id"]),
        "username": row["username"],
        "display_name": row["display_name"],
        "bio": row.get("bio", ""),
        "avatar_url": row.get("avatar_url", ""),
        "xp": xp,
        "level": level,
        "xp_progress": xp_progress,
        "favorite_games": row.get("favorite_games", "Minecraft,Roblox,Valorant"),
        "created_at": str(row["created_at"]),
    }


def _award_xp(user_id: int, amount: int) -> None:
    if amount > 0:
        db.execute("UPDATE users SET xp = xp + ? WHERE id = ?", (amount, user_id))


async def _notify(user_id: int, actor_id: int, kind: str, text: str, ref_id: int = 0) -> None:
    if user_id == actor_id:
        return
    nid = db.insert_returning_id(
        "INSERT INTO notifications (user_id, actor_id, kind, text, ref_id) VALUES (?, ?, ?, ?, ?)",
        (user_id, actor_id, kind, text, ref_id),
    )
    await ws_manager.send_to_users(
        [user_id],
        "notification",
        {"id": nid, "kind": kind, "text": text, "ref_id": ref_id},
    )


@asynccontextmanager
async def lifespan(_app: FastAPI):
    init_db()
    yield


app = FastAPI(title="Relay Arcade API", version="3.0.0", lifespan=lifespan)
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
    avatar_url: str | None = Field(default=None, max_length=500)


class CreatePostRequest(BaseModel):
    content: str = Field(min_length=1, max_length=500)
    image_url: str = Field(default="", max_length=500)
    game_tag: str = Field(default="General", max_length=32)


class CreateCommentRequest(BaseModel):
    content: str = Field(min_length=1, max_length=300)


class CreateSquadRequest(BaseModel):
    name: str = Field(min_length=2, max_length=48)
    game_tag: str = Field(default="Minecraft", max_length=32)
    description: str = Field(default="", max_length=200)
    max_members: int = Field(default=25, ge=2, le=100)


class CreateStreamRequest(BaseModel):
    title: str = Field(min_length=2, max_length=80)
    game_tag: str = Field(default="Minecraft", max_length=32)


class StartDMRequest(BaseModel):
    username: str = Field(min_length=1, max_length=24)


class CreateRoomRequest(BaseModel):
    title: str = Field(min_length=2, max_length=48)
    kind: str = Field(default="group")
    game_tag: str = Field(default="General", max_length=32)
    members: list[str] = Field(default_factory=list)


class SendMessageRequest(BaseModel):
    content: str = Field(default="", max_length=1000)
    image_url: str = Field(default="", max_length=500)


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
        "SELECT id, username, display_name, bio, avatar_url, xp, favorite_games, created_at FROM users WHERE id = ?",
        (int(claims["uid"]),),
    )
    return _serialize_user(row) if row else None


def get_current_user(user: dict[str, Any] | None = Depends(get_optional_user)) -> dict[str, Any]:
    if not user:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Sign in required")
    return user


def _serialize_post(row: dict[str, Any]) -> dict[str, Any]:
    level, _ = compute_level(int(row.get("xp", 0)))
    return {
        "id": int(row["id"]),
        "content": row["content"],
        "image_url": row.get("image_url", ""),
        "game_tag": row.get("game_tag", "General"),
        "created_at": str(row["created_at"]),
        "author": {
            "id": int(row["user_id"]),
            "username": row["username"],
            "display_name": row["display_name"],
            "avatar_url": row.get("avatar_url", ""),
            "level": level,
        },
        "like_count": int(row["like_count"]),
        "comment_count": int(row["comment_count"]),
        "liked_by_me": bool(row["liked_by_me"]),
    }


def _fetch_post_by_id(post_id: int, viewer_id: int) -> dict[str, Any] | None:
    row = db.fetchone(
        """
        SELECT
            p.id, p.user_id, p.content, p.image_url, p.game_tag, p.created_at,
            u.username, u.display_name, u.avatar_url, u.xp,
            (SELECT COUNT(*) FROM likes l WHERE l.post_id = p.id) AS like_count,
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


# --- Media Uploads (Neon S3) ---

@app.post("/api/uploads")
async def upload_media(
    file: UploadFile = File(...),
    _user: dict[str, Any] = Depends(get_current_user),
) -> dict[str, str]:
    if not s3.s3_configured():
        raise HTTPException(status_code=503, detail="Object storage is not configured on this server.")
    ext = ALLOWED_IMAGE_TYPES.get((file.content_type or "").lower())
    if not ext:
        raise HTTPException(status_code=400, detail="Only JPG, PNG, WebP, or GIF images are supported.")
    data = await file.read()
    if not data or len(data) > MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=400, detail="Image must be under 4 MB.")
    key = f"media/{uuid.uuid4().hex}.{ext}"
    s3.put_object(key, data, file.content_type or "image/jpeg")
    return {"url": f"/api/media/{key}", "key": key}


@app.get("/api/media/{key:path}")
def get_media(key: str) -> Response:
    if not s3.s3_configured() or ".." in key or not key.startswith("media/"):
        raise HTTPException(status_code=404, detail="Media not found")
    try:
        data, ctype = s3.get_object(key)
    except Exception:
        raise HTTPException(status_code=404, detail="Media not found")
    return Response(
        content=data,
        media_type=ctype,
        headers={"Cache-Control": "public, max-age=31536000, immutable"},
    )


# --- Auth & Users ---

@app.post("/api/auth/register", status_code=status.HTTP_201_CREATED)
def register(body: RegisterRequest) -> dict[str, Any]:
    username = body.username.strip().lower()
    if not USERNAME_RE.match(username):
        raise HTTPException(status_code=400, detail="Username must be 3-24 letters, numbers, or underscores.")
    if db.fetchone("SELECT id FROM users WHERE username = ?", (username,)):
        raise HTTPException(status_code=409, detail="Username is already taken.")

    display_name = body.display_name.strip() or username
    user_id = db.insert_returning_id(
        "INSERT INTO users (username, display_name, bio, password_hash) VALUES (?, ?, ?, ?)",
        (username, display_name, body.bio.strip(), hash_password(body.password)),
    )
    row = db.fetchone(
        "SELECT id, username, display_name, bio, avatar_url, xp, favorite_games, created_at FROM users WHERE id = ?",
        (user_id,),
    )
    assert row is not None
    return {"token": create_token(user_id, username), "user": _serialize_user(row)}


@app.post("/api/auth/login")
def login(body: LoginRequest) -> dict[str, Any]:
    username = body.username.strip().lower()
    row = db.fetchone(
        "SELECT id, username, display_name, bio, avatar_url, password_hash, xp, favorite_games, created_at FROM users WHERE username = ?",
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
    display_name = (body.display_name.strip() if body.display_name is not None else user["display_name"]) or user["username"]
    bio = body.bio.strip() if body.bio is not None else user["bio"]
    favorite_games = body.favorite_games.strip() if body.favorite_games is not None else user["favorite_games"]
    avatar_url = body.avatar_url.strip() if body.avatar_url is not None else user["avatar_url"]

    db.execute(
        "UPDATE users SET display_name = ?, bio = ?, favorite_games = ?, avatar_url = ? WHERE id = ?",
        (display_name, bio, favorite_games, avatar_url, int(user["id"])),
    )
    row = db.fetchone(
        "SELECT id, username, display_name, bio, avatar_url, xp, favorite_games, created_at FROM users WHERE id = ?",
        (int(user["id"]),),
    )
    assert row is not None
    return {"user": _serialize_user(row)}


@app.get("/api/users")
def search_users(
    q: str = Query(default="", max_length=48),
    viewer: dict[str, Any] | None = Depends(get_optional_user),
) -> dict[str, Any]:
    viewer_id = int(viewer["id"]) if viewer else -1
    term = f"%{q.strip().lower()}%"
    rows = db.fetchall(
        """
        SELECT id, username, display_name, bio, avatar_url, xp, favorite_games, created_at
        FROM users
        WHERE id != ? AND (LOWER(username) LIKE ? OR LOWER(display_name) LIKE ?)
        ORDER BY id DESC
        LIMIT 25
        """,
        (viewer_id, term, term),
    )
    return {"users": [_serialize_user(r) for r in rows]}


@app.get("/api/users/{username}")
def get_profile(username: str, viewer: dict[str, Any] | None = Depends(get_optional_user)) -> dict[str, Any]:
    target = db.fetchone(
        "SELECT id, username, display_name, bio, avatar_url, xp, favorite_games, created_at FROM users WHERE username = ?",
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
        is_following = db.fetchone(
            "SELECT 1 AS ok FROM follows WHERE follower_id = ? AND following_id = ?",
            (int(viewer["id"]), uid),
        ) is not None

    prof = _serialize_user(target)
    prof["followers_count"] = int(followers["cnt"]) if followers else 0
    prof["following_count"] = int(following["cnt"]) if following else 0
    prof["posts_count"] = int(posts_count["cnt"]) if posts_count else 0
    prof["is_following"] = is_following
    return {"profile": prof}


@app.get("/api/users/{username}/posts")
def get_user_posts(username: str, viewer: dict[str, Any] | None = Depends(get_optional_user)) -> dict[str, Any]:
    target = db.fetchone("SELECT id FROM users WHERE username = ?", (username.strip().lower(),))
    if not target:
        raise HTTPException(status_code=404, detail="User not found.")
    viewer_id = int(viewer["id"]) if viewer else -1
    rows = db.fetchall(
        """
        SELECT
            p.id, p.user_id, p.content, p.image_url, p.game_tag, p.created_at,
            u.username, u.display_name, u.avatar_url, u.xp,
            (SELECT COUNT(*) FROM likes l WHERE l.post_id = p.id) AS like_count,
            (SELECT COUNT(*) FROM comments c WHERE c.post_id = p.id) AS comment_count,
            EXISTS(SELECT 1 FROM likes l WHERE l.post_id = p.id AND l.user_id = ?) AS liked_by_me
        FROM posts p
        JOIN users u ON u.id = p.user_id
        WHERE p.user_id = ?
        ORDER BY p.id DESC
        LIMIT 30
        """,
        (viewer_id, int(target["id"])),
    )
    return {"posts": [_serialize_post(r) for r in rows]}


@app.post("/api/users/{username}/follow")
async def toggle_follow(username: str, user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
    target = db.fetchone("SELECT id, username FROM users WHERE username = ?", (username.strip().lower(),))
    if not target:
        raise HTTPException(status_code=404, detail="User not found.")
    uid, tid = int(user["id"]), int(target["id"])
    if uid == tid:
        raise HTTPException(status_code=400, detail="You cannot follow yourself.")

    if db.fetchone("SELECT 1 AS ok FROM follows WHERE follower_id = ? AND following_id = ?", (uid, tid)):
        db.execute("DELETE FROM follows WHERE follower_id = ? AND following_id = ?", (uid, tid))
        following = False
    else:
        db.execute("INSERT INTO follows (follower_id, following_id) VALUES (?, ?)", (uid, tid))
        following = True
        await _notify(tid, uid, "follow", f"@{user['username']} followed you", uid)

    row = db.fetchone("SELECT COUNT(*) AS cnt FROM follows WHERE following_id = ?", (tid,))
    return {"following": following, "followers_count": int(row["cnt"]) if row else 0}


# --- Posts & Comments ---

@app.get("/api/posts")
def list_posts(
    limit: int = Query(default=30, ge=1, le=100),
    offset: int = Query(default=0, ge=0),
    feed: str = Query(default="all"),
    game: str | None = Query(default=None),
    q: str | None = Query(default=None),
    viewer: dict[str, Any] | None = Depends(get_optional_user),
) -> dict[str, Any]:
    viewer_id = int(viewer["id"]) if viewer else -1
    wheres = ["1=1"]
    params: list[Any] = [viewer_id]

    if feed == "following" and viewer:
        wheres.append("(p.user_id = ? OR p.user_id IN (SELECT following_id FROM follows WHERE follower_id = ?))")
        params.extend([viewer_id, viewer_id])
    if game and game.strip().lower() != "all":
        wheres.append("LOWER(p.game_tag) = LOWER(?)")
        params.append(game.strip())
    if q and q.strip():
        like_q = f"%{q.strip().lower()}%"
        wheres.append("(LOWER(p.content) LIKE ? OR LOWER(u.username) LIKE ?)")
        params.extend([like_q, like_q])

    params.extend([limit, offset])
    rows = db.fetchall(
        f"""
        SELECT
            p.id, p.user_id, p.content, p.image_url, p.game_tag, p.created_at,
            u.username, u.display_name, u.avatar_url, u.xp,
            (SELECT COUNT(*) FROM likes l WHERE l.post_id = p.id) AS like_count,
            (SELECT COUNT(*) FROM comments c WHERE c.post_id = p.id) AS comment_count,
            EXISTS(SELECT 1 FROM likes l WHERE l.post_id = p.id AND l.user_id = ?) AS liked_by_me
        FROM posts p
        JOIN users u ON u.id = p.user_id
        WHERE {' AND '.join(wheres)}
        ORDER BY p.id DESC
        LIMIT ? OFFSET ?
        """,
        tuple(params),
    )
    return {"posts": [_serialize_post(r) for r in rows]}


@app.post("/api/posts", status_code=status.HTTP_201_CREATED)
async def create_post(body: CreatePostRequest, user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
    content = body.content.strip()
    if not content:
        raise HTTPException(status_code=400, detail="Post content cannot be empty.")
    post_id = db.insert_returning_id(
        "INSERT INTO posts (user_id, content, image_url, game_tag) VALUES (?, ?, ?, ?)",
        (int(user["id"]), content, body.image_url.strip(), body.game_tag.strip() or "General"),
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
    if db.fetchone("SELECT 1 AS ok FROM likes WHERE user_id = ? AND post_id = ?", (uid, post_id)):
        db.execute("DELETE FROM likes WHERE user_id = ? AND post_id = ?", (uid, post_id))
        liked = False
    else:
        db.execute("INSERT INTO likes (user_id, post_id) VALUES (?, ?)", (uid, post_id))
        liked = True
        _award_xp(int(target["user_id"]), 5)
        await _notify(int(target["user_id"]), uid, "like", f"@{user['username']} liked your post", post_id)

    row = db.fetchone("SELECT COUNT(*) AS cnt FROM likes WHERE post_id = ?", (post_id,))
    like_count = int(row["cnt"]) if row else 0
    await ws_manager.broadcast("post_liked", {"post_id": post_id, "like_count": like_count})
    return {"post_id": post_id, "liked": liked, "like_count": like_count}


@app.get("/api/posts/{post_id}/comments")
def list_comments(post_id: int) -> dict[str, Any]:
    if not db.fetchone("SELECT id FROM posts WHERE id = ?", (post_id,)):
        raise HTTPException(status_code=404, detail="Post not found.")
    rows = db.fetchall(
        """
        SELECT c.id, c.post_id, c.content, c.created_at, u.id AS user_id, u.username, u.display_name, u.avatar_url
        FROM comments c
        JOIN users u ON u.id = c.user_id
        WHERE c.post_id = ?
        ORDER BY c.id ASC
        """,
        (post_id,),
    )
    comments = [
        {
            "id": int(r["id"]),
            "post_id": int(r["post_id"]),
            "content": r["content"],
            "created_at": str(r["created_at"]),
            "author": {
                "id": int(r["user_id"]),
                "username": r["username"],
                "display_name": r["display_name"],
                "avatar_url": r.get("avatar_url", ""),
            },
        }
        for r in rows
    ]
    return {"comments": comments}


@app.post("/api/posts/{post_id}/comments", status_code=status.HTTP_201_CREATED)
async def create_comment(
    post_id: int,
    body: CreateCommentRequest,
    user: dict[str, Any] = Depends(get_current_user),
) -> dict[str, Any]:
    post = db.fetchone("SELECT id, user_id FROM posts WHERE id = ?", (post_id,))
    if not post:
        raise HTTPException(status_code=404, detail="Post not found.")
    content = body.content.strip()
    if not content:
        raise HTTPException(status_code=400, detail="Comment cannot be empty.")

    uid = int(user["id"])
    cid = db.insert_returning_id(
        "INSERT INTO comments (post_id, user_id, content) VALUES (?, ?, ?)",
        (post_id, uid, content),
    )
    _award_xp(uid, 5)
    await _notify(int(post["user_id"]), uid, "comment", f"@{user['username']} commented: {content[:50]}", post_id)

    row = db.fetchone(
        """
        SELECT c.id, c.post_id, c.content, c.created_at, u.id AS user_id, u.username, u.display_name, u.avatar_url
        FROM comments c JOIN users u ON u.id = c.user_id WHERE c.id = ?
        """,
        (cid,),
    )
    assert row is not None
    comment = {
        "id": int(row["id"]),
        "post_id": int(row["post_id"]),
        "content": row["content"],
        "created_at": str(row["created_at"]),
        "author": {
            "id": int(row["user_id"]),
            "username": row["username"],
            "display_name": row["display_name"],
            "avatar_url": row.get("avatar_url", ""),
        },
    }
    count_row = db.fetchone("SELECT COUNT(*) AS cnt FROM comments WHERE post_id = ?", (post_id,))
    comment_count = int(count_row["cnt"]) if count_row else 0
    await ws_manager.broadcast("new_comment", {"post_id": post_id, "comment": comment, "comment_count": comment_count})
    return {"comment": comment}


# --- Squads & Streams ---

@app.get("/api/squads")
def list_squads(viewer: dict[str, Any] | None = Depends(get_optional_user)) -> dict[str, Any]:
    viewer_id = int(viewer["id"]) if viewer else -1
    rows = db.fetchall(
        """
        SELECT
            s.id, s.name, s.game_tag, s.description, s.max_members, s.created_at,
            u.username AS owner_username, u.display_name AS owner_display_name,
            (SELECT COUNT(*) FROM squad_members sm WHERE sm.squad_id = s.id) AS member_count,
            EXISTS(SELECT 1 FROM squad_members sm WHERE sm.squad_id = s.id AND sm.user_id = ?) AS joined_by_me,
            (SELECT id FROM conversations c WHERE c.squad_id = s.id LIMIT 1) AS conversation_id
        FROM squads s
        JOIN users u ON u.id = s.owner_id
        ORDER BY s.id DESC
        LIMIT 50
        """,
        (viewer_id,),
    )
    return {
        "squads": [
            {
                "id": int(r["id"]),
                "name": r["name"],
                "game_tag": r["game_tag"],
                "description": r["description"],
                "max_members": int(r["max_members"]),
                "member_count": int(r["member_count"]),
                "joined_by_me": bool(r["joined_by_me"]),
                "conversation_id": int(r["conversation_id"]) if r.get("conversation_id") else None,
                "owner": {"username": r["owner_username"], "display_name": r["owner_display_name"]},
                "created_at": str(r["created_at"]),
            }
            for r in rows
        ]
    }


@app.post("/api/squads", status_code=status.HTTP_201_CREATED)
async def create_squad(body: CreateSquadRequest, user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
    uid = int(user["id"])
    name = body.name.strip()
    game_tag = body.game_tag.strip() or "General"
    sid = db.insert_returning_id(
        "INSERT INTO squads (owner_id, name, game_tag, description, max_members) VALUES (?, ?, ?, ?, ?)",
        (uid, name, game_tag, body.description.strip(), body.max_members),
    )
    db.execute("INSERT INTO squad_members (squad_id, user_id) VALUES (?, ?)", (sid, uid))

    # Linked squad group conversation
    cid = db.insert_returning_id(
        "INSERT INTO conversations (kind, title, game_tag, dm_key, squad_id, created_by) VALUES ('squad', ?, ?, ?, ?, ?)",
        (name, game_tag, f"squad:{sid}", sid, uid),
    )
    db.execute("INSERT INTO conversation_members (conversation_id, user_id) VALUES (?, ?)", (cid, uid))
    _award_xp(uid, 20)

    squad = {
        "id": sid,
        "name": name,
        "game_tag": game_tag,
        "description": body.description.strip(),
        "max_members": body.max_members,
        "member_count": 1,
        "joined_by_me": True,
        "conversation_id": cid,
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
    conv = db.fetchone("SELECT id FROM conversations WHERE squad_id = ? LIMIT 1", (squad_id,))

    if db.fetchone("SELECT 1 AS ok FROM squad_members WHERE squad_id = ? AND user_id = ?", (squad_id, uid)):
        db.execute("DELETE FROM squad_members WHERE squad_id = ? AND user_id = ?", (squad_id, uid))
        if conv:
            db.execute("DELETE FROM conversation_members WHERE conversation_id = ? AND user_id = ?", (int(conv["id"]), uid))
        joined = False
    else:
        cnt_row = db.fetchone("SELECT COUNT(*) AS cnt FROM squad_members WHERE squad_id = ?", (squad_id,))
        if cnt_row and int(cnt_row["cnt"]) >= int(squad["max_members"]):
            raise HTTPException(status_code=400, detail="Squad is full.")
        db.execute("INSERT INTO squad_members (squad_id, user_id) VALUES (?, ?)", (squad_id, uid))
        if conv:
            db.execute(
                "INSERT INTO conversation_members (conversation_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING"
                if db.postgres else
                "INSERT OR IGNORE INTO conversation_members (conversation_id, user_id) VALUES (?, ?)",
                (int(conv["id"]), uid),
            )
        joined = True

    cnt_row = db.fetchone("SELECT COUNT(*) AS cnt FROM squad_members WHERE squad_id = ?", (squad_id,))
    return {
        "squad_id": squad_id,
        "joined": joined,
        "member_count": int(cnt_row["cnt"]) if cnt_row else 0,
        "conversation_id": int(conv["id"]) if conv else None,
    }


@app.get("/api/streams")
def list_streams() -> dict[str, Any]:
    rows = db.fetchall(
        """
        SELECT st.id, st.title, st.game_tag, st.is_live, st.created_at,
               u.id AS host_id, u.username, u.display_name, u.avatar_url, u.xp,
               (SELECT id FROM conversations c WHERE c.dm_key = ? || st.id LIMIT 1) AS conversation_id
        FROM streams st
        JOIN users u ON u.id = st.host_id
        WHERE st.is_live = 1
        ORDER BY st.id DESC
        LIMIT 25
        """
        if not db.postgres else
        """
        SELECT st.id, st.title, st.game_tag, st.is_live, st.created_at,
               u.id AS host_id, u.username, u.display_name, u.avatar_url, u.xp,
               (SELECT id FROM conversations c WHERE c.dm_key = 'stream:' || st.id::text LIMIT 1) AS conversation_id
        FROM streams st
        JOIN users u ON u.id = st.host_id
        WHERE st.is_live = 1
        ORDER BY st.id DESC
        LIMIT 25
        """,
        () if db.postgres else ("stream:",),
    )
    streams = []
    for r in rows:
        lvl, _ = compute_level(int(r.get("xp", 0)))
        streams.append(
            {
                "id": int(r["id"]),
                "title": r["title"],
                "game_tag": r["game_tag"],
                "is_live": True,
                "conversation_id": int(r["conversation_id"]) if r.get("conversation_id") else None,
                "created_at": str(r["created_at"]),
                "host": {
                    "id": int(r["host_id"]),
                    "username": r["username"],
                    "display_name": r["display_name"],
                    "avatar_url": r.get("avatar_url", ""),
                    "level": lvl,
                },
            }
        )
    return {"streams": streams}


@app.post("/api/streams", status_code=status.HTTP_201_CREATED)
async def start_stream(body: CreateStreamRequest, user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
    uid = int(user["id"])
    db.execute("UPDATE streams SET is_live = 0 WHERE host_id = ? AND is_live = 1", (uid,))
    title = body.title.strip()
    game_tag = body.game_tag.strip() or "Minecraft"
    sid = db.insert_returning_id(
        "INSERT INTO streams (host_id, title, game_tag, is_live) VALUES (?, ?, ?, 1)",
        (uid, title, game_tag),
    )
    cid = db.insert_returning_id(
        "INSERT INTO conversations (kind, title, game_tag, dm_key, created_by) VALUES ('public', ?, ?, ?, ?)",
        (f"Live: {title}", game_tag, f"stream:{sid}", uid),
    )
    _award_xp(uid, 25)
    stream = {
        "id": sid,
        "title": title,
        "game_tag": game_tag,
        "is_live": True,
        "conversation_id": cid,
        "host": {
            "id": uid,
            "username": user["username"],
            "display_name": user["display_name"],
            "avatar_url": user["avatar_url"],
            "level": user["level"],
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


# --- Multi-Conversation Chats (DMs, Group Chats, Public Game Rooms) ---

def _hydrate_conversation(conv: dict[str, Any], viewer_id: int) -> dict[str, Any]:
    cid = int(conv["id"])
    last_msg = db.fetchone(
        """
        SELECT m.id, m.content, m.image_url, m.created_at, u.username, u.display_name
        FROM messages m
        JOIN users u ON u.id = m.user_id
        WHERE m.conversation_id = ?
        ORDER BY m.id DESC
        LIMIT 1
        """,
        (cid,),
    )
    member_count_row = db.fetchone("SELECT COUNT(*) AS cnt FROM conversation_members WHERE conversation_id = ?", (cid,))
    partner = None
    title = conv["title"]
    if conv["kind"] == "dm":
        p_row = db.fetchone(
            """
            SELECT u.id, u.username, u.display_name, u.avatar_url, u.xp
            FROM conversation_members cm
            JOIN users u ON u.id = cm.user_id
            WHERE cm.conversation_id = ? AND cm.user_id != ?
            LIMIT 1
            """,
            (cid, viewer_id),
        )
        if p_row:
            lvl, _ = compute_level(int(p_row.get("xp", 0)))
            partner = {
                "id": int(p_row["id"]),
                "username": p_row["username"],
                "display_name": p_row["display_name"],
                "avatar_url": p_row.get("avatar_url", ""),
                "level": lvl,
            }
            title = p_row["display_name"]

    unread = 0
    if viewer_id > 0 and conv["kind"] != "public":
        mem = db.fetchone(
            "SELECT last_read_id FROM conversation_members WHERE conversation_id = ? AND user_id = ?",
            (cid, viewer_id),
        )
        last_read = int(mem["last_read_id"]) if mem else 0
        u_row = db.fetchone(
            "SELECT COUNT(*) AS cnt FROM messages WHERE conversation_id = ? AND id > ? AND user_id != ?",
            (cid, last_read, viewer_id),
        )
        unread = int(u_row["cnt"]) if u_row else 0

    return {
        "id": cid,
        "kind": conv["kind"],
        "title": title,
        "game_tag": conv.get("game_tag", "General"),
        "partner": partner,
        "member_count": int(member_count_row["cnt"]) if member_count_row else 0,
        "unread_count": unread,
        "last_message": {
            "id": int(last_msg["id"]),
            "content": last_msg["content"] or ("[Image]" if last_msg.get("image_url") else ""),
            "sender_username": last_msg["username"],
            "created_at": str(last_msg["created_at"]),
        } if last_msg else None,
    }


@app.get("/api/chats")
def list_chats(viewer: dict[str, Any] | None = Depends(get_optional_user)) -> dict[str, Any]:
    viewer_id = int(viewer["id"]) if viewer else -1
    inbox = []
    if viewer:
        rows = db.fetchall(
            """
            SELECT c.*
            FROM conversations c
            JOIN conversation_members cm ON cm.conversation_id = c.id
            WHERE cm.user_id = ? AND c.kind != 'public'
            ORDER BY COALESCE((SELECT MAX(m.id) FROM messages m WHERE m.conversation_id = c.id), 0) DESC, c.id DESC
            """,
            (viewer_id,),
        )
        inbox = [_hydrate_conversation(r, viewer_id) for r in rows]

    pub_rows = db.fetchall(
        """
        SELECT * FROM conversations
        WHERE kind = 'public' AND COALESCE(dm_key, '') NOT LIKE ?
        ORDER BY id ASC
        """,
        ("stream:%",),
    )
    public_rooms = [_hydrate_conversation(r, viewer_id) for r in pub_rows]
    return {"inbox": inbox, "public_rooms": public_rooms}


@app.post("/api/chats/dm")
def start_or_get_dm(body: StartDMRequest, user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
    target = db.fetchone(
        "SELECT id, username, display_name FROM users WHERE username = ?",
        (body.username.strip().lower(),),
    )
    if not target:
        raise HTTPException(status_code=404, detail="User not found.")
    uid, tid = int(user["id"]), int(target["id"])
    if uid == tid:
        raise HTTPException(status_code=400, detail="Cannot start a DM with yourself.")

    a, b = sorted((uid, tid))
    dm_key = f"dm:{a}:{b}"
    conv = db.fetchone("SELECT * FROM conversations WHERE dm_key = ?", (dm_key,))
    if not conv:
        cid = db.insert_returning_id(
            "INSERT INTO conversations (kind, title, game_tag, dm_key, created_by) VALUES ('dm', ?, 'Direct', ?, ?)",
            (target["display_name"], dm_key, uid),
        )
        db.execute("INSERT INTO conversation_members (conversation_id, user_id) VALUES (?, ?)", (cid, uid))
        db.execute("INSERT INTO conversation_members (conversation_id, user_id) VALUES (?, ?)", (cid, tid))
        conv = db.fetchone("SELECT * FROM conversations WHERE id = ?", (cid,))
    assert conv is not None
    return {"conversation": _hydrate_conversation(conv, uid)}


@app.post("/api/chats", status_code=status.HTTP_201_CREATED)
def create_chat_room(body: CreateRoomRequest, user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
    kind = body.kind.strip().lower()
    if kind not in ("group", "public"):
        raise HTTPException(status_code=400, detail="Kind must be group or public.")
    uid = int(user["id"])
    title = body.title.strip()
    game_tag = body.game_tag.strip() or "General"
    cid = db.insert_returning_id(
        "INSERT INTO conversations (kind, title, game_tag, created_by) VALUES (?, ?, ?, ?)",
        (kind, title, game_tag, uid),
    )
    db.execute("INSERT INTO conversation_members (conversation_id, user_id) VALUES (?, ?)", (cid, uid))
    for uname in body.members:
        u = db.fetchone("SELECT id FROM users WHERE username = ?", (uname.strip().lower(),))
        if u and int(u["id"]) != uid:
            db.execute(
                "INSERT INTO conversation_members (conversation_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING"
                if db.postgres else
                "INSERT OR IGNORE INTO conversation_members (conversation_id, user_id) VALUES (?, ?)",
                (cid, int(u["id"])),
            )
    conv = db.fetchone("SELECT * FROM conversations WHERE id = ?", (cid,))
    assert conv is not None
    return {"conversation": _hydrate_conversation(conv, uid)}


def _can_access_conversation(conv: dict[str, Any], user_id: int | None) -> bool:
    if conv["kind"] == "public":
        return True
    if not user_id:
        return False
    return db.fetchone(
        "SELECT 1 AS ok FROM conversation_members WHERE conversation_id = ? AND user_id = ?",
        (int(conv["id"]), user_id),
    ) is not None


@app.get("/api/chats/{conversation_id}/messages")
def list_conversation_messages(
    conversation_id: int,
    limit: int = Query(default=60, ge=1, le=100),
    viewer: dict[str, Any] | None = Depends(get_optional_user),
) -> dict[str, Any]:
    conv = db.fetchone("SELECT * FROM conversations WHERE id = ?", (conversation_id,))
    if not conv:
        raise HTTPException(status_code=404, detail="Conversation not found.")
    viewer_id = int(viewer["id"]) if viewer else None
    if not _can_access_conversation(conv, viewer_id):
        raise HTTPException(status_code=403, detail="Not a member of this chat.")

    rows = db.fetchall(
        """
        SELECT m.id, m.conversation_id, m.content, m.image_url, m.created_at,
               u.id AS user_id, u.username, u.display_name, u.avatar_url
        FROM messages m
        JOIN users u ON u.id = m.user_id
        WHERE m.conversation_id = ?
        ORDER BY m.id DESC
        LIMIT ?
        """,
        (conversation_id, limit),
    )
    if viewer_id and rows and conv["kind"] != "public":
        max_id = max(int(r["id"]) for r in rows)
        db.execute(
            "UPDATE conversation_members SET last_read_id = ? WHERE conversation_id = ? AND user_id = ? AND last_read_id < ?",
            (max_id, conversation_id, viewer_id, max_id),
        )

    messages = [
        {
            "id": int(r["id"]),
            "conversation_id": int(r["conversation_id"]),
            "content": r["content"],
            "image_url": r.get("image_url", ""),
            "created_at": str(r["created_at"]),
            "author": {
                "id": int(r["user_id"]),
                "username": r["username"],
                "display_name": r["display_name"],
                "avatar_url": r.get("avatar_url", ""),
            },
        }
        for r in reversed(rows)
    ]
    return {
        "conversation": _hydrate_conversation(conv, viewer_id or -1),
        "messages": messages,
    }


@app.post("/api/chats/{conversation_id}/messages", status_code=status.HTTP_201_CREATED)
async def send_conversation_message(
    conversation_id: int,
    body: SendMessageRequest,
    user: dict[str, Any] = Depends(get_current_user),
) -> dict[str, Any]:
    conv = db.fetchone("SELECT * FROM conversations WHERE id = ?", (conversation_id,))
    if not conv:
        raise HTTPException(status_code=404, detail="Conversation not found.")
    uid = int(user["id"])
    if not _can_access_conversation(conv, uid):
        raise HTTPException(status_code=403, detail="Not a member of this chat.")

    content = body.content.strip()
    image_url = body.image_url.strip()
    if not content and not image_url:
        raise HTTPException(status_code=400, detail="Message cannot be empty.")

    mid = db.insert_returning_id(
        "INSERT INTO messages (conversation_id, user_id, content, image_url) VALUES (?, ?, ?, ?)",
        (conversation_id, uid, content, image_url),
    )
    _award_xp(uid, 2)
    db.execute(
        "UPDATE conversation_members SET last_read_id = ? WHERE conversation_id = ? AND user_id = ?",
        (mid, conversation_id, uid),
    )
    row = db.fetchone("SELECT created_at FROM messages WHERE id = ?", (mid,))
    msg_payload = {
        "id": mid,
        "conversation_id": conversation_id,
        "kind": conv["kind"],
        "content": content,
        "image_url": image_url,
        "created_at": str(row["created_at"]) if row else "",
        "author": {
            "id": uid,
            "username": user["username"],
            "display_name": user["display_name"],
            "avatar_url": user["avatar_url"],
        },
    }

    if conv["kind"] == "public":
        await ws_manager.broadcast("chat_message", msg_payload)
    else:
        members = db.fetchall(
            "SELECT user_id FROM conversation_members WHERE conversation_id = ?",
            (conversation_id,),
        )
        member_ids = [int(m["user_id"]) for m in members]
        await ws_manager.send_to_users(member_ids, "chat_message", msg_payload)
        if conv["kind"] == "dm":
            for m_id in member_ids:
                if m_id != uid:
                    await _notify(m_id, uid, "dm", f"New message from @{user['username']}", conversation_id)

    return {"message": msg_payload}


# --- Notifications ---

@app.get("/api/notifications")
def list_notifications(user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
    uid = int(user["id"])
    rows = db.fetchall(
        "SELECT id, kind, text, ref_id, is_read, created_at FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT 40",
        (uid,),
    )
    unread_row = db.fetchone("SELECT COUNT(*) AS cnt FROM notifications WHERE user_id = ? AND is_read = 0", (uid,))
    return {
        "notifications": [
            {
                "id": int(r["id"]),
                "kind": r["kind"],
                "text": r["text"],
                "ref_id": int(r["ref_id"]),
                "is_read": bool(r["is_read"]),
                "created_at": str(r["created_at"]),
            }
            for r in rows
        ],
        "unread_count": int(unread_row["cnt"]) if unread_row else 0,
    }


@app.post("/api/notifications/read")
def mark_notifications_read(user: dict[str, Any] = Depends(get_current_user)) -> dict[str, bool]:
    db.execute("UPDATE notifications SET is_read = 1 WHERE user_id = ? AND is_read = 0", (int(user["id"]),))
    return {"ok": True}


# --- WebSocket Endpoint ---

@app.websocket("/ws")
async def websocket_endpoint(websocket: WebSocket, token: str | None = Query(default=None)) -> None:
    user_id: int | None = None
    if token:
        claims = verify_token(token)
        if claims:
            row = db.fetchone("SELECT id FROM users WHERE id = ?", (int(claims["uid"]),))
            if row:
                user_id = int(row["id"])

    await ws_manager.connect(websocket, user_id)
    try:
        while True:
            payload = await websocket.receive_json()
            if payload.get("type") == "ping":
                await websocket.send_json({"type": "pong"})
    except WebSocketDisconnect:
        await ws_manager.disconnect(websocket)
    except Exception:
        await ws_manager.disconnect(websocket)
