"""Relay Arcade FastAPI + Pooled Postgres + Multi-Channel WebSocket backend."""

import asyncio
from contextlib import asynccontextmanager
import datetime
import os
import re
from typing import Any
import uuid

from fastapi import Depends, FastAPI, File, Header, HTTPException, Query, Response, UploadFile, WebSocket, WebSocketDisconnect, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

from db import db, init_db
import s3
from security import create_token, hash_password, verify_password, verify_token
from ws_manager import ws_manager

USERNAME_RE = re.compile(r"^[a-zA-Z0-9_]{3,24}$")
STATIC_DIR = os.path.join(os.path.dirname(__file__), "static")
MAX_UPLOAD_BYTES = 4 * 1024 * 1024


def compute_level(xp: int) -> tuple[int, int]:
    level = 1 + max(0, xp) // 100
    progress = max(0, xp) % 100
    return level, progress


def _safe_media_url(url: str) -> str:
    val = (url or "").strip()
    if not val:
        return ""
    if any(ch in val for ch in ('"', "'", "<", ">", " ", "\n", "\r")):
        raise HTTPException(status_code=400, detail="Invalid media URL.")
    if val.startswith("/api/media/") or val.startswith("https://") or val.startswith("http://"):
        return val
    raise HTTPException(status_code=400, detail="Unsupported media URL scheme.")


def _serialize_user(row: dict[str, Any]) -> dict[str, Any]:
    xp = int(row.get("xp", 0))
    level, xp_progress = compute_level(xp)
    return {
        "id": int(row["id"]),
        "username": row["username"],
        "display_name": row["display_name"],
        "bio": row.get("bio", ""),
        "avatar_url": row.get("avatar_url", ""),
        "status_text": row.get("status_text", ""),
        "xp": xp,
        "level": level,
        "xp_progress": xp_progress,
        "favorite_games": row.get("favorite_games", ""),
        "created_at": str(row["created_at"]),
    }


def _award_xp(user_id: int, amount: int, conn: Any) -> None:
    if amount != 0:
        db.execute("UPDATE users SET xp = MAX(0, xp + ?) WHERE id = ?" if not db.postgres else "UPDATE users SET xp = GREATEST(0, xp + ?) WHERE id = ?", (amount, user_id), conn=conn)


def _insert_notification(user_id: int, actor_id: int, kind: str, text: str, ref_id: int, actor_username: str, conn: Any) -> dict[str, Any] | None:
    if user_id == actor_id:
        return None
    nid = db.insert_returning_id(
        "INSERT INTO notifications (user_id, actor_id, kind, text, ref_id) VALUES (?, ?, ?, ?, ?)",
        (user_id, actor_id, kind, text, ref_id),
        conn=conn,
    )
    return {
        "user_id": user_id,
        "id": nid,
        "kind": kind,
        "text": text,
        "ref_id": ref_id,
        "actor_username": actor_username,
    }


async def _push_notification(notif: dict[str, Any] | None) -> None:
    if not notif:
        return
    await ws_manager.send_to_users(
        [notif["user_id"]],
        "notification",
        {
            "id": notif["id"],
            "kind": notif["kind"],
            "text": notif["text"],
            "ref_id": notif["ref_id"],
            "actor_username": notif.get("actor_username", ""),
        },
    )


@asynccontextmanager
async def lifespan(_app: FastAPI):
    await asyncio.to_thread(init_db)
    yield
    await asyncio.to_thread(db.shutdown)


app = FastAPI(title="Relay Arcade API", version="4.0.0", lifespan=lifespan)
app.add_middleware(GZipMiddleware, minimum_size=500)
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
    status_text: str | None = Field(default=None, max_length=64)


class CreatePostRequest(BaseModel):
    content: str = Field(default="", max_length=500)
    image_url: str = Field(default="", max_length=500)
    game_tag: str = Field(default="General", max_length=32)


class UpdatePostRequest(BaseModel):
    content: str = Field(min_length=1, max_length=500)
    game_tag: str | None = Field(default=None, max_length=32)


class CreateCommentRequest(BaseModel):
    content: str = Field(min_length=1, max_length=300)


class CreateSquadRequest(BaseModel):
    name: str = Field(min_length=2, max_length=48)
    game_tag: str = Field(default="General", max_length=32)
    description: str = Field(default="", max_length=200)
    lobby_info: str = Field(default="", max_length=120)
    max_members: int = Field(default=25, ge=2, le=100)


class UpdateSquadRequest(BaseModel):
    description: str | None = Field(default=None, max_length=200)
    lobby_info: str | None = Field(default=None, max_length=120)


class CreateStreamRequest(BaseModel):
    title: str = Field(min_length=2, max_length=80)
    game_tag: str = Field(default="General", max_length=32)
    mode: str = Field(default="camera", max_length=16)
    thumbnail_url: str = Field(default="", max_length=500)


class UpdateStreamRequest(BaseModel):
    title: str | None = Field(default=None, min_length=2, max_length=80)
    thumbnail_url: str | None = Field(default=None, max_length=500)


class StartDMRequest(BaseModel):
    username: str = Field(min_length=1, max_length=24)


class CreateRoomRequest(BaseModel):
    title: str = Field(min_length=2, max_length=48)
    kind: str = Field(default="group")
    game_tag: str = Field(default="General", max_length=32)
    members: list[str] = Field(default_factory=list)


class AddMemberRequest(BaseModel):
    username: str = Field(min_length=1, max_length=24)


class SendMessageRequest(BaseModel):
    content: str = Field(default="", max_length=1000)
    image_url: str = Field(default="", max_length=500)
    reply_to_id: int | None = None
    client_nonce: str | None = Field(default=None, max_length=64)


class EditMessageRequest(BaseModel):
    content: str = Field(min_length=1, max_length=1000)


ALLOWED_REACTIONS = {"👍", "❤️", "😂", "🔥", "🎮", "😮", "😢"}


class ReactMessageRequest(BaseModel):
    emoji: str = Field(min_length=1, max_length=12)


class PinMessageRequest(BaseModel):
    message_id: int | None = None


class UpdateRoomRequest(BaseModel):
    title: str | None = Field(default=None, min_length=2, max_length=48)
    game_tag: str | None = Field(default=None, max_length=32)


class ReportRequest(BaseModel):
    target_type: str = Field(min_length=2, max_length=24)
    target_id: int = Field(ge=1)
    reason: str = Field(default="", max_length=300)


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
        "SELECT id, username, display_name, bio, avatar_url, status_text, xp, favorite_games, created_at FROM users WHERE id = ?",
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
        "edited_at": row.get("edited_at", ""),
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
        "bookmarked_by_me": bool(row.get("bookmarked_by_me", False)),
    }


_POST_SELECT = """
SELECT
    p.id, p.user_id, p.content, p.image_url, p.game_tag, p.edited_at, p.created_at,
    u.username, u.display_name, u.avatar_url, u.xp,
    (SELECT COUNT(*) FROM likes l WHERE l.post_id = p.id) AS like_count,
    (SELECT COUNT(*) FROM comments c WHERE c.post_id = p.id) AS comment_count,
    EXISTS(SELECT 1 FROM likes l WHERE l.post_id = p.id AND l.user_id = ?) AS liked_by_me,
    EXISTS(SELECT 1 FROM bookmarks b WHERE b.post_id = p.id AND b.user_id = ?) AS bookmarked_by_me
FROM posts p
JOIN users u ON u.id = p.user_id
"""


def _fetch_post_by_id(post_id: int, viewer_id: int, conn: Any = None) -> dict[str, Any] | None:
    row = db.fetchone(f"{_POST_SELECT} WHERE p.id = ?", (viewer_id, viewer_id, post_id), conn=conn)
    return _serialize_post(row) if row else None


@app.get("/healthz")
def healthz() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/static/{file_path:path}")
def serve_static_file(file_path: str) -> Response:
    base = os.path.realpath(STATIC_DIR)
    full = os.path.realpath(os.path.join(base, file_path))
    if not (full == base or full.startswith(base + os.sep)) or not os.path.isfile(full):
        raise HTTPException(status_code=404, detail="Asset not found")
    return FileResponse(full, headers={"Cache-Control": "public, max-age=300"})


# --- Media Uploads (Neon S3, streamed + magic-byte validated + off event loop) ---

@app.post("/api/uploads")
async def upload_media(
    file: UploadFile = File(...),
    _user: dict[str, Any] = Depends(get_current_user),
) -> dict[str, str]:
    if not s3.s3_configured():
        raise HTTPException(status_code=503, detail="Object storage is not configured on this server.")

    buf = bytearray()
    while True:
        chunk = await file.read(65536)
        if not chunk:
            break
        buf.extend(chunk)
        if len(buf) > MAX_UPLOAD_BYTES:
            raise HTTPException(status_code=413, detail="Image must be under 4 MB.")

    data = bytes(buf)
    if not data:
        raise HTTPException(status_code=400, detail="Uploaded file is empty.")

    detected = s3.detect_image_type(data)
    if not detected:
        raise HTTPException(status_code=400, detail="Only valid JPG, PNG, WebP, or GIF images are allowed.")

    ctype, ext = detected
    key = f"media/{uuid.uuid4().hex}.{ext}"
    try:
        await asyncio.to_thread(s3.put_object, key, data, ctype)
    except Exception:
        raise HTTPException(status_code=502, detail="Failed to store uploaded media.")
    return {"url": f"/api/media/{key}", "key": key}


@app.get("/api/media/{key:path}")
async def get_media(key: str) -> Response:
    if not s3.s3_configured() or ".." in key or not key.startswith("media/"):
        raise HTTPException(status_code=404, detail="Media not found")
    try:
        data, ctype = await asyncio.to_thread(s3.get_object, key)
    except Exception:
        raise HTTPException(status_code=404, detail="Media not found")
    return Response(
        content=data,
        media_type=ctype,
        headers={
            "Cache-Control": "public, max-age=31536000, immutable",
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "sandbox",
        },
    )


# --- Auth & Users ---

@app.post("/api/auth/register", status_code=status.HTTP_201_CREATED)
async def register(body: RegisterRequest) -> dict[str, Any]:
    username = body.username.strip().lower()
    if not USERNAME_RE.match(username):
        raise HTTPException(status_code=400, detail="Username must be 3-24 letters, numbers, or underscores.")
    display_name = body.display_name.strip() or username

    def _do() -> dict[str, Any]:
        with db.connect() as conn:
            if db.fetchone("SELECT id FROM users WHERE username = ?", (username,), conn=conn):
                raise HTTPException(status_code=409, detail="Username is already taken.")
            uid = db.insert_returning_id(
                "INSERT INTO users (username, display_name, bio, password_hash) VALUES (?, ?, ?, ?)",
                (username, display_name, body.bio.strip(), hash_password(body.password)),
                conn=conn,
            )
            row = db.fetchone(
                "SELECT id, username, display_name, bio, avatar_url, status_text, xp, favorite_games, created_at FROM users WHERE id = ?",
                (uid,),
                conn=conn,
            )
            assert row is not None
            return {"token": create_token(uid, username), "user": _serialize_user(row)}

    return await asyncio.to_thread(_do)


@app.post("/api/auth/login")
async def login(body: LoginRequest) -> dict[str, Any]:
    username = body.username.strip().lower()

    def _do() -> dict[str, Any]:
        row = db.fetchone(
            "SELECT id, username, display_name, bio, avatar_url, status_text, password_hash, xp, favorite_games, created_at FROM users WHERE username = ?",
            (username,),
        )
        if not row or not verify_password(body.password, row["password_hash"]):
            raise HTTPException(status_code=401, detail="Invalid username or password.")
        return {"token": create_token(int(row["id"]), row["username"]), "user": _serialize_user(row)}

    return await asyncio.to_thread(_do)


@app.get("/api/auth/me")
def me(user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
    return {"user": user}


@app.patch("/api/auth/me")
async def update_me(body: UpdateProfileRequest, user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
    display_name = (body.display_name.strip() if body.display_name is not None else user["display_name"]) or user["username"]
    bio = body.bio.strip() if body.bio is not None else user["bio"]
    favorite_games = body.favorite_games.strip() if body.favorite_games is not None else user["favorite_games"]
    avatar_url = _safe_media_url(body.avatar_url) if body.avatar_url is not None else user["avatar_url"]
    status_text = body.status_text.strip() if body.status_text is not None else user.get("status_text", "")

    def _do() -> dict[str, Any]:
        with db.connect() as conn:
            db.execute(
                "UPDATE users SET display_name = ?, bio = ?, favorite_games = ?, avatar_url = ?, status_text = ? WHERE id = ?",
                (display_name, bio, favorite_games, avatar_url, status_text, int(user["id"])),
                conn=conn,
            )
            row = db.fetchone(
                "SELECT id, username, display_name, bio, avatar_url, status_text, xp, favorite_games, created_at FROM users WHERE id = ?",
                (int(user["id"]),),
                conn=conn,
            )
            assert row is not None
            return {"user": _serialize_user(row)}

    return await asyncio.to_thread(_do)


@app.get("/api/users")
async def search_users(
    q: str = Query(default="", max_length=48),
    viewer: dict[str, Any] | None = Depends(get_optional_user),
) -> dict[str, Any]:
    viewer_id = int(viewer["id"]) if viewer else -1
    term = f"%{q.strip().lower()}%"

    def _do() -> list[dict[str, Any]]:
        params: list[Any] = [viewer_id]
        block_sql = ""
        if viewer_id > 0:
            block_sql = "AND id NOT IN (SELECT blocked_id FROM blocks WHERE blocker_id = ? UNION SELECT blocker_id FROM blocks WHERE blocked_id = ?)"
            params.extend([viewer_id, viewer_id])
        params.extend([term, term])
        rows = db.fetchall(
            f"""
            SELECT id, username, display_name, bio, avatar_url, status_text, xp, favorite_games, created_at
            FROM users
            WHERE id != ? {block_sql} AND (LOWER(username) LIKE ? OR LOWER(display_name) LIKE ?)
            ORDER BY id DESC
            LIMIT 25
            """,
            tuple(params),
        )
        return [_serialize_user(r) for r in rows]

    return {"users": await asyncio.to_thread(_do)}


@app.get("/api/users/{username}")
async def get_profile(username: str, viewer: dict[str, Any] | None = Depends(get_optional_user)) -> dict[str, Any]:
    uname = username.strip().lower()
    viewer_id = int(viewer["id"]) if viewer else -1

    def _do() -> dict[str, Any]:
        row = db.fetchone(
            """
            SELECT
                u.id, u.username, u.display_name, u.bio, u.avatar_url, u.status_text, u.xp, u.favorite_games, u.created_at,
                (SELECT COUNT(*) FROM follows f1 WHERE f1.following_id = u.id) AS followers_count,
                (SELECT COUNT(*) FROM follows f2 WHERE f2.follower_id = u.id) AS following_count,
                (SELECT COUNT(*) FROM posts p WHERE p.user_id = u.id) AS posts_count,
                EXISTS(SELECT 1 FROM follows f3 WHERE f3.follower_id = ? AND f3.following_id = u.id) AS is_following,
                EXISTS(SELECT 1 FROM blocks b WHERE b.blocker_id = ? AND b.blocked_id = u.id) AS is_blocked
            FROM users u
            WHERE u.username = ?
            """,
            (viewer_id, viewer_id, uname),
        )
        if not row:
            raise HTTPException(status_code=404, detail="User not found.")
        prof = _serialize_user(row)
        prof["followers_count"] = int(row["followers_count"])
        prof["following_count"] = int(row["following_count"])
        prof["posts_count"] = int(row["posts_count"])
        prof["is_following"] = bool(row["is_following"])
        prof["is_blocked"] = bool(row["is_blocked"])
        return {"profile": prof}

    return await asyncio.to_thread(_do)


@app.get("/api/users/{username}/posts")
async def get_user_posts(
    username: str,
    limit: int = Query(default=20, ge=1, le=50),
    offset: int = Query(default=0, ge=0),
    viewer: dict[str, Any] | None = Depends(get_optional_user),
) -> dict[str, Any]:
    uname = username.strip().lower()
    viewer_id = int(viewer["id"]) if viewer else -1

    def _do() -> list[dict[str, Any]]:
        with db.connect() as conn:
            target = db.fetchone("SELECT id FROM users WHERE username = ?", (uname,), conn=conn)
            if not target:
                raise HTTPException(status_code=404, detail="User not found.")
            tid = int(target["id"])
            if viewer_id > 0 and db.fetchone(
                "SELECT 1 AS ok FROM blocks WHERE (blocker_id = ? AND blocked_id = ?) OR (blocker_id = ? AND blocked_id = ?)",
                (viewer_id, tid, tid, viewer_id),
                conn=conn,
            ):
                return []
            rows = db.fetchall(
                f"{_POST_SELECT} WHERE p.user_id = ? ORDER BY p.id DESC LIMIT ? OFFSET ?",
                (viewer_id, viewer_id, tid, limit, offset),
                conn=conn,
            )
            return [_serialize_post(r) for r in rows]

    return {"posts": await asyncio.to_thread(_do)}


@app.get("/api/users/{username}/followers")
async def get_user_followers(username: str) -> dict[str, Any]:
    uname = username.strip().lower()

    def _do() -> list[dict[str, Any]]:
        rows = db.fetchall(
            """
            SELECT u.id, u.username, u.display_name, u.bio, u.avatar_url, u.status_text, u.xp, u.favorite_games, u.created_at
            FROM follows f
            JOIN users target ON target.id = f.following_id AND target.username = ?
            JOIN users u ON u.id = f.follower_id
            ORDER BY u.id DESC
            LIMIT 50
            """,
            (uname,),
        )
        return [_serialize_user(r) for r in rows]

    return {"users": await asyncio.to_thread(_do)}


@app.get("/api/users/{username}/following")
async def get_user_following(username: str) -> dict[str, Any]:
    uname = username.strip().lower()

    def _do() -> list[dict[str, Any]]:
        rows = db.fetchall(
            """
            SELECT u.id, u.username, u.display_name, u.bio, u.avatar_url, u.status_text, u.xp, u.favorite_games, u.created_at
            FROM follows f
            JOIN users src ON src.id = f.follower_id AND src.username = ?
            JOIN users u ON u.id = f.following_id
            ORDER BY u.id DESC
            LIMIT 50
            """,
            (uname,),
        )
        return [_serialize_user(r) for r in rows]

    return {"users": await asyncio.to_thread(_do)}


@app.post("/api/users/{username}/follow")
async def toggle_follow(username: str, user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
    uname = username.strip().lower()
    uid = int(user["id"])

    def _do() -> tuple[bool, int, dict[str, Any] | None]:
        with db.connect() as conn:
            target = db.fetchone("SELECT id FROM users WHERE username = ?", (uname,), conn=conn)
            if not target:
                raise HTTPException(status_code=404, detail="User not found.")
            tid = int(target["id"])
            if uid == tid:
                raise HTTPException(status_code=400, detail="You cannot follow yourself.")

            deleted = db.execute(
                "DELETE FROM follows WHERE follower_id = ? AND following_id = ?",
                (uid, tid),
                conn=conn,
            )
            notif = None
            if deleted:
                following = False
            else:
                db.execute("INSERT INTO follows (follower_id, following_id) VALUES (?, ?)", (uid, tid), conn=conn)
                following = True
                # Only insert follow notif if none exists yet to avoid spam
                if not db.fetchone(
                    "SELECT id FROM notifications WHERE user_id = ? AND actor_id = ? AND kind = 'follow' LIMIT 1",
                    (tid, uid),
                    conn=conn,
                ):
                    notif = _insert_notification(tid, uid, "follow", f"@{user['username']} followed you", uid, user["username"], conn)

            cnt_row = db.fetchone("SELECT COUNT(*) AS cnt FROM follows WHERE following_id = ?", (tid,), conn=conn)
            return following, (int(cnt_row["cnt"]) if cnt_row else 0), notif

    following, followers_count, notif = await asyncio.to_thread(_do)
    await _push_notification(notif)
    return {"following": following, "followers_count": followers_count}


@app.post("/api/users/{username}/block")
async def toggle_block(username: str, user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
    uname = username.strip().lower()
    uid = int(user["id"])

    def _do() -> bool:
        with db.connect() as conn:
            target = db.fetchone("SELECT id FROM users WHERE username = ?", (uname,), conn=conn)
            if not target:
                raise HTTPException(status_code=404, detail="User not found.")
            tid = int(target["id"])
            if uid == tid:
                raise HTTPException(status_code=400, detail="Cannot block yourself.")
            deleted = db.execute("DELETE FROM blocks WHERE blocker_id = ? AND blocked_id = ?", (uid, tid), conn=conn)
            if deleted:
                return False
            db.execute("INSERT INTO blocks (blocker_id, blocked_id) VALUES (?, ?)", (uid, tid), conn=conn)
            db.execute("DELETE FROM follows WHERE follower_id = ? AND following_id = ?", (uid, tid), conn=conn)
            return True

    return {"blocked": await asyncio.to_thread(_do)}


# --- Posts, Bookmarks & Comments ---

@app.get("/api/posts")
async def list_posts(
    limit: int = Query(default=25, ge=1, le=100),
    offset: int = Query(default=0, ge=0),
    feed: str = Query(default="all"),
    game: str | None = Query(default=None),
    q: str | None = Query(default=None),
    viewer: dict[str, Any] | None = Depends(get_optional_user),
) -> dict[str, Any]:
    if feed == "following" and not viewer:
        return {"posts": []}

    viewer_id = int(viewer["id"]) if viewer else -1
    wheres = ["1=1"]
    params: list[Any] = [viewer_id, viewer_id]

    if viewer:
        wheres.append("p.user_id NOT IN (SELECT blocked_id FROM blocks WHERE blocker_id = ? UNION SELECT blocker_id FROM blocks WHERE blocked_id = ?)")
        params.extend([viewer_id, viewer_id])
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

    def _do() -> list[dict[str, Any]]:
        rows = db.fetchall(
            f"{_POST_SELECT} WHERE {' AND '.join(wheres)} ORDER BY p.id DESC LIMIT ? OFFSET ?",
            tuple(params),
        )
        return [_serialize_post(r) for r in rows]

    return {"posts": await asyncio.to_thread(_do)}


@app.get("/api/posts/{post_id}")
async def get_post(post_id: int, viewer: dict[str, Any] | None = Depends(get_optional_user)) -> dict[str, Any]:
    viewer_id = int(viewer["id"]) if viewer else -1

    def _do() -> dict[str, Any]:
        with db.connect() as conn:
            post = _fetch_post_by_id(post_id, viewer_id, conn=conn)
            if not post:
                raise HTTPException(status_code=404, detail="Post not found.")
            author_id = int(post["author"]["id"])
            if viewer_id > 0 and db.fetchone(
                "SELECT 1 AS ok FROM blocks WHERE (blocker_id = ? AND blocked_id = ?) OR (blocker_id = ? AND blocked_id = ?)",
                (viewer_id, author_id, author_id, viewer_id),
                conn=conn,
            ):
                raise HTTPException(status_code=404, detail="Post not found.")
            return post

    return {"post": await asyncio.to_thread(_do)}


@app.post("/api/posts", status_code=status.HTTP_201_CREATED)
async def create_post(body: CreatePostRequest, user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
    content = body.content.strip()
    image_url = _safe_media_url(body.image_url)
    if not content and not image_url:
        raise HTTPException(status_code=400, detail="Post must include text or an image.")
    game_tag = body.game_tag.strip() or "General"
    uid = int(user["id"])

    def _do() -> dict[str, Any]:
        with db.connect() as conn:
            pid = db.insert_returning_id(
                "INSERT INTO posts (user_id, content, image_url, game_tag) VALUES (?, ?, ?, ?)",
                (uid, content, image_url, game_tag),
                conn=conn,
            )
            _award_xp(uid, 15, conn)
            post = _fetch_post_by_id(pid, uid, conn=conn)
            assert post is not None
            return post

    post = await asyncio.to_thread(_do)
    await ws_manager.broadcast("new_post", post)
    return {"post": post}


@app.patch("/api/posts/{post_id}")
async def update_post(
    post_id: int,
    body: UpdatePostRequest,
    user: dict[str, Any] = Depends(get_current_user),
) -> dict[str, Any]:
    content = body.content.strip()
    uid = int(user["id"])
    now_iso = datetime.datetime.now(datetime.timezone.utc).isoformat()

    def _do() -> dict[str, Any]:
        with db.connect() as conn:
            existing = db.fetchone("SELECT id, user_id, game_tag FROM posts WHERE id = ?", (post_id,), conn=conn)
            if not existing:
                raise HTTPException(status_code=404, detail="Post not found.")
            if int(existing["user_id"]) != uid:
                raise HTTPException(status_code=403, detail="You can only edit your own posts.")
            tag = body.game_tag.strip() if body.game_tag is not None else existing["game_tag"]
            db.execute(
                "UPDATE posts SET content = ?, game_tag = ?, edited_at = ? WHERE id = ?",
                (content, tag or "General", now_iso, post_id),
                conn=conn,
            )
            post = _fetch_post_by_id(post_id, uid, conn=conn)
            assert post is not None
            return post

    post = await asyncio.to_thread(_do)
    await ws_manager.broadcast("post_updated", post)
    return {"post": post}


@app.delete("/api/posts/{post_id}")
async def delete_post(post_id: int, user: dict[str, Any] = Depends(get_current_user)) -> dict[str, bool]:
    uid = int(user["id"])

    def _do() -> None:
        with db.connect() as conn:
            existing = db.fetchone("SELECT id, user_id FROM posts WHERE id = ?", (post_id,), conn=conn)
            if not existing:
                raise HTTPException(status_code=404, detail="Post not found.")
            if int(existing["user_id"]) != uid:
                raise HTTPException(status_code=403, detail="You can only delete your own posts.")
            db.execute("DELETE FROM posts WHERE id = ?", (post_id,), conn=conn)
            db.execute("DELETE FROM notifications WHERE kind IN ('like', 'comment') AND ref_id = ?", (post_id,), conn=conn)

    await asyncio.to_thread(_do)
    await ws_manager.broadcast("post_deleted", {"post_id": post_id})
    return {"deleted": True}


@app.post("/api/posts/{post_id}/like")
async def toggle_like(post_id: int, user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
    uid = int(user["id"])

    def _do() -> tuple[bool, int, dict[str, Any] | None]:
        with db.connect() as conn:
            target = db.fetchone("SELECT id, user_id FROM posts WHERE id = ?", (post_id,), conn=conn)
            if not target:
                raise HTTPException(status_code=404, detail="Post not found.")
            author_id = int(target["user_id"])
            deleted = db.execute("DELETE FROM likes WHERE user_id = ? AND post_id = ?", (uid, post_id), conn=conn)
            notif = None
            if deleted:
                liked = False
                _award_xp(author_id, -5, conn)
            else:
                db.execute("INSERT INTO likes (user_id, post_id) VALUES (?, ?)", (uid, post_id), conn=conn)
                liked = True
                _award_xp(author_id, 5, conn)
                if not db.fetchone(
                    "SELECT id FROM notifications WHERE user_id = ? AND actor_id = ? AND kind = 'like' AND ref_id = ? LIMIT 1",
                    (author_id, uid, post_id),
                    conn=conn,
                ):
                    notif = _insert_notification(author_id, uid, "like", f"@{user['username']} liked your post", post_id, user["username"], conn)
            row = db.fetchone("SELECT COUNT(*) AS cnt FROM likes WHERE post_id = ?", (post_id,), conn=conn)
            return liked, (int(row["cnt"]) if row else 0), notif

    liked, like_count, notif = await asyncio.to_thread(_do)
    await _push_notification(notif)
    await ws_manager.broadcast("post_liked", {"post_id": post_id, "like_count": like_count})
    return {"post_id": post_id, "liked": liked, "like_count": like_count}


@app.post("/api/posts/{post_id}/bookmark")
async def toggle_bookmark(post_id: int, user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
    uid = int(user["id"])

    def _do() -> bool:
        with db.connect() as conn:
            if not db.fetchone("SELECT id FROM posts WHERE id = ?", (post_id,), conn=conn):
                raise HTTPException(status_code=404, detail="Post not found.")
            deleted = db.execute("DELETE FROM bookmarks WHERE user_id = ? AND post_id = ?", (uid, post_id), conn=conn)
            if deleted:
                return False
            db.execute("INSERT INTO bookmarks (user_id, post_id) VALUES (?, ?)", (uid, post_id), conn=conn)
            return True

    return {"post_id": post_id, "bookmarked": await asyncio.to_thread(_do)}


@app.get("/api/bookmarks")
async def list_bookmarks(
    limit: int = Query(default=25, ge=1, le=50),
    offset: int = Query(default=0, ge=0),
    user: dict[str, Any] = Depends(get_current_user),
) -> dict[str, Any]:
    uid = int(user["id"])

    def _do() -> list[dict[str, Any]]:
        rows = db.fetchall(
            f"""
            {_POST_SELECT}
            JOIN bookmarks bm ON bm.post_id = p.id AND bm.user_id = ?
            WHERE p.user_id NOT IN (SELECT blocked_id FROM blocks WHERE blocker_id = ? UNION SELECT blocker_id FROM blocks WHERE blocked_id = ?)
            ORDER BY p.id DESC
            LIMIT ? OFFSET ?
            """,
            (uid, uid, uid, uid, uid, limit, offset),
        )
        return [_serialize_post(r) for r in rows]

    return {"posts": await asyncio.to_thread(_do)}


@app.get("/api/posts/{post_id}/comments")
async def list_comments(post_id: int) -> dict[str, Any]:
    def _do() -> list[dict[str, Any]]:
        with db.connect() as conn:
            if not db.fetchone("SELECT id FROM posts WHERE id = ?", (post_id,), conn=conn):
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
                conn=conn,
            )
            return [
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

    return {"comments": await asyncio.to_thread(_do)}


@app.post("/api/posts/{post_id}/comments", status_code=status.HTTP_201_CREATED)
async def create_comment(
    post_id: int,
    body: CreateCommentRequest,
    user: dict[str, Any] = Depends(get_current_user),
) -> dict[str, Any]:
    content = body.content.strip()
    if not content:
        raise HTTPException(status_code=400, detail="Comment cannot be empty.")
    uid = int(user["id"])

    def _do() -> tuple[dict[str, Any], int, dict[str, Any] | None]:
        with db.connect() as conn:
            post = db.fetchone("SELECT id, user_id FROM posts WHERE id = ?", (post_id,), conn=conn)
            if not post:
                raise HTTPException(status_code=404, detail="Post not found.")
            cid = db.insert_returning_id(
                "INSERT INTO comments (post_id, user_id, content) VALUES (?, ?, ?)",
                (post_id, uid, content),
                conn=conn,
            )
            _award_xp(uid, 5, conn)
            notif = _insert_notification(
                int(post["user_id"]),
                uid,
                "comment",
                f"@{user['username']} commented: {content[:50]}",
                post_id,
                user["username"],
                conn,
            )
            row = db.fetchone("SELECT created_at FROM comments WHERE id = ?", (cid,), conn=conn)
            cnt_row = db.fetchone("SELECT COUNT(*) AS cnt FROM comments WHERE post_id = ?", (post_id,), conn=conn)
            comment = {
                "id": cid,
                "post_id": post_id,
                "content": content,
                "created_at": str(row["created_at"]) if row else "",
                "author": {
                    "id": uid,
                    "username": user["username"],
                    "display_name": user["display_name"],
                    "avatar_url": user["avatar_url"],
                },
            }
            return comment, (int(cnt_row["cnt"]) if cnt_row else 0), notif

    comment, comment_count, notif = await asyncio.to_thread(_do)
    await _push_notification(notif)
    await ws_manager.broadcast("new_comment", {"post_id": post_id, "comment": comment, "comment_count": comment_count})
    return {"comment": comment}


@app.delete("/api/comments/{comment_id}")
async def delete_comment(comment_id: int, user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
    uid = int(user["id"])

    def _do() -> tuple[int, int]:
        with db.connect() as conn:
            row = db.fetchone("SELECT id, post_id, user_id FROM comments WHERE id = ?", (comment_id,), conn=conn)
            if not row:
                raise HTTPException(status_code=404, detail="Comment not found.")
            if int(row["user_id"]) != uid:
                raise HTTPException(status_code=403, detail="You can only delete your own comment.")
            pid = int(row["post_id"])
            db.execute("DELETE FROM comments WHERE id = ?", (comment_id,), conn=conn)
            cnt_row = db.fetchone("SELECT COUNT(*) AS cnt FROM comments WHERE post_id = ?", (pid,), conn=conn)
            return pid, (int(cnt_row["cnt"]) if cnt_row else 0)

    post_id, comment_count = await asyncio.to_thread(_do)
    await ws_manager.broadcast("comment_deleted", {"post_id": post_id, "comment_id": comment_id, "comment_count": comment_count})
    return {"deleted": True}


# --- Squads & Streams ---

@app.get("/api/squads")
async def list_squads(
    q: str | None = Query(default=None),
    game: str | None = Query(default=None),
    viewer: dict[str, Any] | None = Depends(get_optional_user),
) -> dict[str, Any]:
    viewer_id = int(viewer["id"]) if viewer else -1
    wheres = ["1=1"]
    params: list[Any] = [viewer_id]
    if game and game.strip().lower() != "all":
        wheres.append("LOWER(s.game_tag) = LOWER(?)")
        params.append(game.strip())
    if q and q.strip():
        like_q = f"%{q.strip().lower()}%"
        wheres.append("(LOWER(s.name) LIKE ? OR LOWER(s.description) LIKE ?)")
        params.extend([like_q, like_q])

    def _do() -> list[dict[str, Any]]:
        rows = db.fetchall(
            f"""
            SELECT
                s.id, s.name, s.game_tag, s.description, s.lobby_info, s.max_members, s.created_at,
                u.username AS owner_username, u.display_name AS owner_display_name,
                (SELECT COUNT(*) FROM squad_members sm WHERE sm.squad_id = s.id) AS member_count,
                EXISTS(SELECT 1 FROM squad_members sm WHERE sm.squad_id = s.id AND sm.user_id = ?) AS joined_by_me,
                (SELECT id FROM conversations c WHERE c.squad_id = s.id LIMIT 1) AS conversation_id
            FROM squads s
            JOIN users u ON u.id = s.owner_id
            WHERE {' AND '.join(wheres)}
            ORDER BY s.id DESC
            LIMIT 50
            """,
            tuple(params),
        )
        return [
            {
                "id": int(r["id"]),
                "name": r["name"],
                "game_tag": r["game_tag"],
                "description": r["description"],
                "lobby_info": r.get("lobby_info", ""),
                "max_members": int(r["max_members"]),
                "member_count": int(r["member_count"]),
                "joined_by_me": bool(r["joined_by_me"]),
                "conversation_id": int(r["conversation_id"]) if r.get("conversation_id") else None,
                "owner": {"username": r["owner_username"], "display_name": r["owner_display_name"]},
                "created_at": str(r["created_at"]),
            }
            for r in rows
        ]

    return {"squads": await asyncio.to_thread(_do)}


@app.get("/api/squads/{squad_id}")
async def get_squad_detail(squad_id: int, viewer: dict[str, Any] | None = Depends(get_optional_user)) -> dict[str, Any]:
    viewer_id = int(viewer["id"]) if viewer else -1

    def _do() -> dict[str, Any]:
        with db.connect() as conn:
            r = db.fetchone(
                """
                SELECT
                    s.id, s.owner_id, s.name, s.game_tag, s.description, s.lobby_info, s.max_members, s.created_at,
                    u.username AS owner_username, u.display_name AS owner_display_name,
                    (SELECT COUNT(*) FROM squad_members sm WHERE sm.squad_id = s.id) AS member_count,
                    EXISTS(SELECT 1 FROM squad_members sm WHERE sm.squad_id = s.id AND sm.user_id = ?) AS joined_by_me,
                    (SELECT id FROM conversations c WHERE c.squad_id = s.id LIMIT 1) AS conversation_id
                FROM squads s
                JOIN users u ON u.id = s.owner_id
                WHERE s.id = ?
                """,
                (viewer_id, squad_id),
                conn=conn,
            )
            if not r:
                raise HTTPException(status_code=404, detail="Squad not found.")
            members = db.fetchall(
                """
                SELECT u.id, u.username, u.display_name, u.bio, u.avatar_url, u.status_text, u.xp, u.favorite_games, u.created_at
                FROM squad_members sm
                JOIN users u ON u.id = sm.user_id
                WHERE sm.squad_id = ?
                ORDER BY sm.joined_at ASC
                """,
                (squad_id,),
                conn=conn,
            )
            return {
                "squad": {
                    "id": int(r["id"]),
                    "owner_id": int(r["owner_id"]),
                    "name": r["name"],
                    "game_tag": r["game_tag"],
                    "description": r["description"],
                    "lobby_info": r.get("lobby_info", ""),
                    "max_members": int(r["max_members"]),
                    "member_count": int(r["member_count"]),
                    "joined_by_me": bool(r["joined_by_me"]),
                    "conversation_id": int(r["conversation_id"]) if r.get("conversation_id") else None,
                    "owner": {"username": r["owner_username"], "display_name": r["owner_display_name"]},
                    "created_at": str(r["created_at"]),
                },
                "members": [_serialize_user(m) for m in members],
            }

    return await asyncio.to_thread(_do)


@app.post("/api/squads", status_code=status.HTTP_201_CREATED)
async def create_squad(body: CreateSquadRequest, user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
    uid = int(user["id"])
    name = body.name.strip()
    game_tag = body.game_tag.strip() or "General"
    desc = body.description.strip()
    lobby = body.lobby_info.strip()

    def _do() -> dict[str, Any]:
        with db.connect() as conn:
            sid = db.insert_returning_id(
                "INSERT INTO squads (owner_id, name, game_tag, description, lobby_info, max_members) VALUES (?, ?, ?, ?, ?, ?)",
                (uid, name, game_tag, desc, lobby, body.max_members),
                conn=conn,
            )
            db.execute("INSERT INTO squad_members (squad_id, user_id) VALUES (?, ?)", (sid, uid), conn=conn)
            cid = db.insert_returning_id(
                "INSERT INTO conversations (kind, title, game_tag, dm_key, squad_id, created_by) VALUES ('squad', ?, ?, ?, ?, ?)",
                (name, game_tag, f"squad:{sid}", sid, uid),
                conn=conn,
            )
            db.execute("INSERT INTO conversation_members (conversation_id, user_id) VALUES (?, ?)", (cid, uid), conn=conn)
            _award_xp(uid, 20, conn)
            return {
                "id": sid,
                "name": name,
                "game_tag": game_tag,
                "description": desc,
                "lobby_info": lobby,
                "max_members": body.max_members,
                "member_count": 1,
                "joined_by_me": True,
                "conversation_id": cid,
                "owner": {"username": user["username"], "display_name": user["display_name"]},
            }

    squad = await asyncio.to_thread(_do)
    await ws_manager.broadcast("new_squad", squad)
    return {"squad": squad}


@app.patch("/api/squads/{squad_id}")
async def update_squad(
    squad_id: int,
    body: UpdateSquadRequest,
    user: dict[str, Any] = Depends(get_current_user),
) -> dict[str, bool]:
    uid = int(user["id"])

    def _do() -> None:
        with db.connect() as conn:
            row = db.fetchone("SELECT id, owner_id, description, lobby_info FROM squads WHERE id = ?", (squad_id,), conn=conn)
            if not row:
                raise HTTPException(status_code=404, detail="Squad not found.")
            if int(row["owner_id"]) != uid:
                raise HTTPException(status_code=403, detail="Only the squad owner can update this squad.")
            desc = body.description.strip() if body.description is not None else row["description"]
            lobby = body.lobby_info.strip() if body.lobby_info is not None else row["lobby_info"]
            db.execute("UPDATE squads SET description = ?, lobby_info = ? WHERE id = ?", (desc, lobby, squad_id), conn=conn)

    await asyncio.to_thread(_do)
    return {"ok": True}


@app.delete("/api/squads/{squad_id}")
async def delete_squad(squad_id: int, user: dict[str, Any] = Depends(get_current_user)) -> dict[str, bool]:
    uid = int(user["id"])

    def _do() -> None:
        with db.connect() as conn:
            row = db.fetchone("SELECT id, owner_id FROM squads WHERE id = ?", (squad_id,), conn=conn)
            if not row:
                raise HTTPException(status_code=404, detail="Squad not found.")
            if int(row["owner_id"]) != uid:
                raise HTTPException(status_code=403, detail="Only the squad owner can delete this squad.")
            db.execute("DELETE FROM conversations WHERE squad_id = ?", (squad_id,), conn=conn)
            db.execute("DELETE FROM squads WHERE id = ?", (squad_id,), conn=conn)

    await asyncio.to_thread(_do)
    await ws_manager.broadcast("squad_deleted", {"squad_id": squad_id})
    return {"deleted": True}


@app.post("/api/squads/{squad_id}/join")
async def toggle_squad_join(squad_id: int, user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
    uid = int(user["id"])

    def _do() -> dict[str, Any]:
        with db.connect() as conn:
            squad = db.fetchone("SELECT id, owner_id, max_members FROM squads WHERE id = ?", (squad_id,), conn=conn)
            if not squad:
                raise HTTPException(status_code=404, detail="Squad not found.")
            conv = db.fetchone("SELECT id FROM conversations WHERE squad_id = ? LIMIT 1", (squad_id,), conn=conn)
            cid = int(conv["id"]) if conv else None

            is_member = db.fetchone("SELECT 1 AS ok FROM squad_members WHERE squad_id = ? AND user_id = ?", (squad_id, uid), conn=conn)
            if is_member:
                if int(squad["owner_id"]) == uid:
                    raise HTTPException(status_code=400, detail="Squad owner cannot leave. Delete the squad instead.")
                db.execute("DELETE FROM squad_members WHERE squad_id = ? AND user_id = ?", (squad_id, uid), conn=conn)
                if cid is not None:
                    db.execute("DELETE FROM conversation_members WHERE conversation_id = ? AND user_id = ?", (cid, uid), conn=conn)
                joined = False
            else:
                cnt_row = db.fetchone("SELECT COUNT(*) AS cnt FROM squad_members WHERE squad_id = ?", (squad_id,), conn=conn)
                if cnt_row and int(cnt_row["cnt"]) >= int(squad["max_members"]):
                    raise HTTPException(status_code=400, detail="Squad is full.")
                db.execute("INSERT INTO squad_members (squad_id, user_id) VALUES (?, ?)", (squad_id, uid), conn=conn)
                if cid is not None:
                    db.execute(
                        "INSERT INTO conversation_members (conversation_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING"
                        if db.postgres else
                        "INSERT OR IGNORE INTO conversation_members (conversation_id, user_id) VALUES (?, ?)",
                        (cid, uid),
                        conn=conn,
                    )
                joined = True

            cnt_row = db.fetchone("SELECT COUNT(*) AS cnt FROM squad_members WHERE squad_id = ?", (squad_id,), conn=conn)
            return {
                "squad_id": squad_id,
                "joined": joined,
                "member_count": int(cnt_row["cnt"]) if cnt_row else 0,
                "conversation_id": cid,
            }

    return await asyncio.to_thread(_do)


@app.get("/api/rtc-config")
def get_rtc_config() -> dict[str, Any]:
    servers: list[dict[str, Any]] = [
        {"urls": ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"]},
    ]
    turn_url = os.environ.get("TURN_URL", "").strip()
    if turn_url:
        entry: dict[str, Any] = {"urls": [turn_url]}
        turn_user = os.environ.get("TURN_USERNAME", "").strip()
        turn_cred = os.environ.get("TURN_CREDENTIAL", "").strip()
        if turn_user:
            entry["username"] = turn_user
        if turn_cred:
            entry["credential"] = turn_cred
        servers.append(entry)
    return {"iceServers": servers}


def _serialize_stream_row(r: dict[str, Any], viewer_count: int = 0) -> dict[str, Any]:
    lvl, _ = compute_level(int(r.get("xp", 0)))
    return {
        "id": int(r["id"]),
        "title": r["title"],
        "game_tag": r["game_tag"],
        "mode": r.get("mode") or "camera",
        "thumbnail_url": r.get("thumbnail_url") or "",
        "is_live": bool(int(r.get("is_live", 1))),
        "viewer_count": viewer_count,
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


async def _end_stream_and_notify(stream_id: int) -> None:
    def _do() -> int:
        with db.connect() as conn:
            return db.execute("UPDATE streams SET is_live = 0 WHERE id = ? AND is_live = 1", (stream_id,), conn=conn)

    changed = await asyncio.to_thread(_do)
    await ws_manager.end_stream_room(stream_id)
    if changed:
        await ws_manager.broadcast("stream_ended", {"stream_id": stream_id})


@app.get("/api/streams")
async def list_streams(
    q: str | None = Query(default=None),
    game: str | None = Query(default=None),
) -> dict[str, Any]:
    counts = ws_manager.get_all_stream_viewer_counts()

    def _do() -> list[dict[str, Any]]:
        stream_prefix_sql = "c.dm_key = 'stream:' || st.id::text" if db.postgres else "c.dm_key = 'stream:' || st.id"
        params: list[Any] = []
        extra = []
        if game and game.strip().lower() != "all":
            extra.append("AND LOWER(st.game_tag) = LOWER(?)")
            params.append(game.strip())
        if q and q.strip():
            like_q = f"%{q.strip().lower()}%"
            extra.append("AND (LOWER(st.title) LIKE ? OR LOWER(u.username) LIKE ?)")
            params.extend([like_q, like_q])
        rows = db.fetchall(
            f"""
            SELECT st.id, st.title, st.game_tag, st.mode, st.thumbnail_url, st.is_live, st.created_at,
                   u.id AS host_id, u.username, u.display_name, u.avatar_url, u.xp,
                   (SELECT id FROM conversations c WHERE {stream_prefix_sql} LIMIT 1) AS conversation_id
            FROM streams st
            JOIN users u ON u.id = st.host_id
            WHERE st.is_live = 1 {' '.join(extra)}
            ORDER BY st.id DESC
            LIMIT 25
            """,
            tuple(params),
        )
        return [_serialize_stream_row(r, counts.get(int(r["id"]), 0)) for r in rows]

    return {"streams": await asyncio.to_thread(_do)}


@app.get("/api/streams/{stream_id}")
async def get_stream_detail(stream_id: int) -> dict[str, Any]:
    vcount = ws_manager.get_stream_viewer_count(stream_id)

    def _do() -> dict[str, Any]:
        stream_prefix_sql = "c.dm_key = 'stream:' || st.id::text" if db.postgres else "c.dm_key = 'stream:' || st.id"
        r = db.fetchone(
            f"""
            SELECT st.id, st.title, st.game_tag, st.mode, st.thumbnail_url, st.is_live, st.created_at,
                   u.id AS host_id, u.username, u.display_name, u.avatar_url, u.xp,
                   (SELECT id FROM conversations c WHERE {stream_prefix_sql} LIMIT 1) AS conversation_id
            FROM streams st
            JOIN users u ON u.id = st.host_id
            WHERE st.id = ?
            """,
            (stream_id,),
        )
        if not r:
            raise HTTPException(status_code=404, detail="Stream not found.")
        return _serialize_stream_row(r, vcount)

    return {"stream": await asyncio.to_thread(_do)}


@app.post("/api/streams", status_code=status.HTTP_201_CREATED)
async def start_stream(body: CreateStreamRequest, user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
    uid = int(user["id"])
    title = body.title.strip()
    game_tag = body.game_tag.strip() or "General"
    mode = body.mode.strip().lower()
    if mode not in ("screen", "camera", "audio"):
        mode = "camera"
    thumb = _safe_media_url(body.thumbnail_url)

    def _do() -> tuple[dict[str, Any], list[int]]:
        with db.connect() as conn:
            ended_rows = db.fetchall("SELECT id FROM streams WHERE host_id = ? AND is_live = 1", (uid,), conn=conn)
            ended_ids = [int(r["id"]) for r in ended_rows]
            if ended_ids:
                db.execute("UPDATE streams SET is_live = 0 WHERE host_id = ? AND is_live = 1", (uid,), conn=conn)
            sid = db.insert_returning_id(
                "INSERT INTO streams (host_id, title, game_tag, mode, thumbnail_url, is_live) VALUES (?, ?, ?, ?, ?, 1)",
                (uid, title, game_tag, mode, thumb),
                conn=conn,
            )
            cid = db.insert_returning_id(
                "INSERT INTO conversations (kind, title, game_tag, dm_key, created_by) VALUES ('public', ?, ?, ?, ?)",
                (f"Live: {title}", game_tag, f"stream:{sid}", uid),
                conn=conn,
            )
            _award_xp(uid, 25, conn)
            stream = {
                "id": sid,
                "title": title,
                "game_tag": game_tag,
                "mode": mode,
                "thumbnail_url": thumb,
                "is_live": True,
                "viewer_count": 0,
                "conversation_id": cid,
                "host": {
                    "id": uid,
                    "username": user["username"],
                    "display_name": user["display_name"],
                    "avatar_url": user["avatar_url"],
                    "level": user["level"],
                },
            }
            return stream, ended_ids

    stream, ended_ids = await asyncio.to_thread(_do)
    for eid in ended_ids:
        await ws_manager.end_stream_room(eid)
        await ws_manager.broadcast("stream_ended", {"stream_id": eid})
    await ws_manager.broadcast("stream_started", stream)
    return {"stream": stream}


@app.patch("/api/streams/{stream_id}")
async def update_stream(
    stream_id: int,
    body: UpdateStreamRequest,
    user: dict[str, Any] = Depends(get_current_user),
) -> dict[str, bool]:
    uid = int(user["id"])
    thumb = _safe_media_url(body.thumbnail_url) if body.thumbnail_url is not None else None

    def _do() -> None:
        with db.connect() as conn:
            row = db.fetchone("SELECT id, host_id, title, thumbnail_url FROM streams WHERE id = ?", (stream_id,), conn=conn)
            if not row:
                raise HTTPException(status_code=404, detail="Stream not found.")
            if int(row["host_id"]) != uid:
                raise HTTPException(status_code=403, detail="Only the host can update this stream.")
            new_title = body.title.strip() if body.title is not None else row["title"]
            new_thumb = thumb if thumb is not None else row.get("thumbnail_url", "")
            db.execute("UPDATE streams SET title = ?, thumbnail_url = ? WHERE id = ?", (new_title, new_thumb, stream_id), conn=conn)

    await asyncio.to_thread(_do)
    return {"ok": True}


@app.post("/api/streams/{stream_id}/end")
async def end_stream(stream_id: int, user: dict[str, Any] = Depends(get_current_user)) -> dict[str, bool]:
    uid = int(user["id"])

    def _do() -> None:
        with db.connect() as conn:
            existing = db.fetchone("SELECT id, host_id FROM streams WHERE id = ?", (stream_id,), conn=conn)
            if not existing:
                raise HTTPException(status_code=404, detail="Stream not found.")
            if int(existing["host_id"]) != uid:
                raise HTTPException(status_code=403, detail="Only the host can end this stream.")

    await asyncio.to_thread(_do)
    await _end_stream_and_notify(stream_id)
    return {"ended": True}


# --- Multi-Channel Chats (Batched 1-Query Inbox + Member Management + WS Send) ---

def _row_to_conversation(r: dict[str, Any]) -> dict[str, Any]:
    partner = None
    title = r["title"]
    if r["kind"] == "dm" and r.get("partner_id"):
        lvl, _ = compute_level(int(r.get("partner_xp") or 0))
        partner = {
            "id": int(r["partner_id"]),
            "username": r["partner_username"],
            "display_name": r["partner_display_name"],
            "avatar_url": r.get("partner_avatar_url") or "",
            "level": lvl,
        }
        title = r["partner_display_name"]

    last_msg = None
    if r.get("last_msg_id"):
        last_msg = {
            "id": int(r["last_msg_id"]),
            "content": r["last_msg_content"] or ("[Image]" if r.get("last_msg_image") else ""),
            "sender_username": r.get("last_msg_sender") or "",
            "created_at": str(r["last_msg_at"]),
        }

    pinned_msg = None
    if r.get("pinned_msg_id"):
        pinned_msg = {
            "id": int(r["pinned_msg_id"]),
            "content": r.get("pinned_msg_content") or "[Image]",
            "username": r.get("pinned_msg_sender") or "",
        }

    return {
        "id": int(r["id"]),
        "kind": r["kind"],
        "title": title,
        "game_tag": r.get("game_tag", "General"),
        "squad_id": int(r["squad_id"]) if r.get("squad_id") else None,
        "created_by": int(r["created_by"]) if r.get("created_by") else None,
        "pinned_message": pinned_msg,
        "partner": partner,
        "member_count": int(r.get("member_count") or 0),
        "unread_count": int(r.get("unread_count") or 0),
        "last_message": last_msg,
    }


def _fetch_single_conversation(conv_id: int, viewer_id: int, conn: Any) -> dict[str, Any] | None:
    r = db.fetchone(
        """
        SELECT
            c.id, c.kind, c.title, c.game_tag, c.squad_id, c.created_by,
            (SELECT COUNT(*) FROM conversation_members m2 WHERE m2.conversation_id = c.id) AS member_count,
            COALESCE(
                CASE WHEN c.kind != 'public' AND ? > 0 THEN
                    (SELECT COUNT(*) FROM messages msg
                     WHERE msg.conversation_id = c.id
                       AND msg.id > COALESCE((SELECT cm.last_read_id FROM conversation_members cm WHERE cm.conversation_id = c.id AND cm.user_id = ?), 0)
                       AND msg.user_id != ?)
                ELSE 0 END, 0
            ) AS unread_count,
            lm.id AS last_msg_id, lm.content AS last_msg_content, lm.image_url AS last_msg_image, lm.created_at AS last_msg_at,
            lmu.username AS last_msg_sender,
            pm_pin.id AS pinned_msg_id, pm_pin.content AS pinned_msg_content, pmu.username AS pinned_msg_sender,
            pu.id AS partner_id, pu.username AS partner_username, pu.display_name AS partner_display_name, pu.avatar_url AS partner_avatar_url, pu.xp AS partner_xp
        FROM conversations c
        LEFT JOIN messages lm ON lm.id = (SELECT MAX(m3.id) FROM messages m3 WHERE m3.conversation_id = c.id)
        LEFT JOIN users lmu ON lmu.id = lm.user_id
        LEFT JOIN messages pm_pin ON pm_pin.id = c.pinned_message_id
        LEFT JOIN users pmu ON pmu.id = pm_pin.user_id
        LEFT JOIN conversation_members pm ON c.kind = 'dm' AND pm.conversation_id = c.id AND pm.user_id != ?
        LEFT JOIN users pu ON pu.id = pm.user_id
        WHERE c.id = ?
        """,
        (viewer_id, viewer_id, viewer_id, viewer_id, conv_id),
        conn=conn,
    )
    return _row_to_conversation(r) if r else None


@app.get("/api/chats")
async def list_chats(
    q: str | None = Query(default=None),
    viewer: dict[str, Any] | None = Depends(get_optional_user),
) -> dict[str, Any]:
    viewer_id = int(viewer["id"]) if viewer else -1
    like_q = f"%{q.strip().lower()}%" if q and q.strip() else None

    def _do() -> dict[str, Any]:
        with db.connect() as conn:
            inbox = []
            if viewer_id > 0:
                inbox_where = "c.kind != 'public'"
                inbox_params: list[Any] = [viewer_id, viewer_id, viewer_id]
                if like_q:
                    inbox_where += " AND (LOWER(c.title) LIKE ? OR LOWER(COALESCE(pu.username, '')) LIKE ? OR LOWER(COALESCE(pu.display_name, '')) LIKE ?)"
                    inbox_params.extend([like_q, like_q, like_q])
                inbox_rows = db.fetchall(
                    f"""
                    SELECT
                        c.id, c.kind, c.title, c.game_tag, c.squad_id, c.created_by,
                        (SELECT COUNT(*) FROM conversation_members m2 WHERE m2.conversation_id = c.id) AS member_count,
                        (SELECT COUNT(*) FROM messages msg WHERE msg.conversation_id = c.id AND msg.id > cm.last_read_id AND msg.user_id != ?) AS unread_count,
                        lm.id AS last_msg_id, lm.content AS last_msg_content, lm.image_url AS last_msg_image, lm.created_at AS last_msg_at,
                        lmu.username AS last_msg_sender,
                        pu.id AS partner_id, pu.username AS partner_username, pu.display_name AS partner_display_name, pu.avatar_url AS partner_avatar_url, pu.xp AS partner_xp
                    FROM conversations c
                    JOIN conversation_members cm ON cm.conversation_id = c.id AND cm.user_id = ?
                    LEFT JOIN messages lm ON lm.id = (SELECT MAX(m3.id) FROM messages m3 WHERE m3.conversation_id = c.id)
                    LEFT JOIN users lmu ON lmu.id = lm.user_id
                    LEFT JOIN conversation_members pm ON c.kind = 'dm' AND pm.conversation_id = c.id AND pm.user_id != ?
                    LEFT JOIN users pu ON pu.id = pm.user_id
                    WHERE {inbox_where}
                    ORDER BY COALESCE(lm.id, 0) DESC, c.id DESC
                    """,
                    tuple(inbox_params),
                    conn=conn,
                )
                inbox = [_row_to_conversation(r) for r in inbox_rows]

            pub_where = "c.kind = 'public' AND COALESCE(c.dm_key, '') NOT LIKE ?"
            pub_params: list[Any] = ["stream:%"]
            if like_q:
                pub_where += " AND LOWER(c.title) LIKE ?"
                pub_params.append(like_q)

            pub_rows = db.fetchall(
                f"""
                SELECT
                    c.id, c.kind, c.title, c.game_tag, c.squad_id, c.created_by,
                    (SELECT COUNT(*) FROM conversation_members m2 WHERE m2.conversation_id = c.id) AS member_count,
                    0 AS unread_count,
                    lm.id AS last_msg_id, lm.content AS last_msg_content, lm.image_url AS last_msg_image, lm.created_at AS last_msg_at,
                    lmu.username AS last_msg_sender,
                    NULL AS partner_id, NULL AS partner_username, NULL AS partner_display_name, NULL AS partner_avatar_url, 0 AS partner_xp
                FROM conversations c
                LEFT JOIN messages lm ON lm.id = (SELECT MAX(m3.id) FROM messages m3 WHERE m3.conversation_id = c.id)
                LEFT JOIN users lmu ON lmu.id = lm.user_id
                WHERE {pub_where}
                ORDER BY COALESCE(lm.id, 0) DESC, c.id DESC
                """,
                tuple(pub_params),
                conn=conn,
            )
            public_rooms = [_row_to_conversation(r) for r in pub_rows]
            return {"inbox": inbox, "public_rooms": public_rooms}

    return await asyncio.to_thread(_do)


@app.get("/api/chats/{conversation_id}")
async def get_chat_info(conversation_id: int, viewer: dict[str, Any] | None = Depends(get_optional_user)) -> dict[str, Any]:
    viewer_id = int(viewer["id"]) if viewer else -1

    def _do() -> dict[str, Any]:
        with db.connect() as conn:
            conv = db.fetchone("SELECT id, kind FROM conversations WHERE id = ?", (conversation_id,), conn=conn)
            if not conv:
                raise HTTPException(status_code=404, detail="Channel not found.")
            if conv["kind"] != "public":
                if viewer_id <= 0 or not db.fetchone(
                    "SELECT 1 AS ok FROM conversation_members WHERE conversation_id = ? AND user_id = ?",
                    (conversation_id, viewer_id),
                    conn=conn,
                ):
                    raise HTTPException(status_code=403, detail="Not a member of this channel.")
            info = _fetch_single_conversation(conversation_id, viewer_id, conn=conn)
            members = db.fetchall(
                """
                SELECT u.id, u.username, u.display_name, u.bio, u.avatar_url, u.status_text, u.xp, u.favorite_games, u.created_at
                FROM conversation_members cm
                JOIN users u ON u.id = cm.user_id
                WHERE cm.conversation_id = ?
                ORDER BY cm.joined_at ASC
                """,
                (conversation_id,),
                conn=conn,
            )
            return {"conversation": info, "members": [_serialize_user(m) for m in members]}

    return await asyncio.to_thread(_do)


@app.post("/api/chats/dm")
async def start_or_get_dm(body: StartDMRequest, user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
    uname = body.username.strip().lower()
    uid = int(user["id"])

    def _do() -> dict[str, Any]:
        with db.connect() as conn:
            target = db.fetchone("SELECT id, username, display_name FROM users WHERE username = ?", (uname,), conn=conn)
            if not target:
                raise HTTPException(status_code=404, detail="User not found.")
            tid = int(target["id"])
            if uid == tid:
                raise HTTPException(status_code=400, detail="Cannot DM yourself.")
            if db.fetchone("SELECT 1 AS ok FROM blocks WHERE (blocker_id = ? AND blocked_id = ?) OR (blocker_id = ? AND blocked_id = ?)", (uid, tid, tid, uid), conn=conn):
                raise HTTPException(status_code=403, detail="Messaging is blocked between these accounts.")

            a, b = sorted((uid, tid))
            dm_key = f"dm:{a}:{b}"
            conv = db.fetchone("SELECT id FROM conversations WHERE dm_key = ?", (dm_key,), conn=conn)
            if not conv:
                cid = db.insert_returning_id(
                    "INSERT INTO conversations (kind, title, game_tag, dm_key, created_by) VALUES ('dm', ?, 'Direct', ?, ?)",
                    (target["display_name"], dm_key, uid),
                    conn=conn,
                )
                db.execute("INSERT INTO conversation_members (conversation_id, user_id) VALUES (?, ?)", (cid, uid), conn=conn)
                db.execute("INSERT INTO conversation_members (conversation_id, user_id) VALUES (?, ?)", (cid, tid), conn=conn)
            else:
                cid = int(conv["id"])
            info = _fetch_single_conversation(cid, uid, conn=conn)
            return {"conversation": info}

    return await asyncio.to_thread(_do)


@app.post("/api/chats", status_code=status.HTTP_201_CREATED)
async def create_chat_room(body: CreateRoomRequest, user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
    kind = body.kind.strip().lower()
    if kind not in ("group", "public"):
        raise HTTPException(status_code=400, detail="Kind must be group or public.")
    uid = int(user["id"])
    title = body.title.strip()
    game_tag = body.game_tag.strip() or "General"
    member_names = [m.strip().lower() for m in body.members if m.strip()]

    def _do() -> tuple[dict[str, Any], list[int]]:
        with db.connect() as conn:
            cid = db.insert_returning_id(
                "INSERT INTO conversations (kind, title, game_tag, created_by) VALUES (?, ?, ?, ?)",
                (kind, title, game_tag, uid),
                conn=conn,
            )
            db.execute("INSERT INTO conversation_members (conversation_id, user_id) VALUES (?, ?)", (cid, uid), conn=conn)
            invited_ids: list[int] = []
            for uname in member_names:
                u = db.fetchone("SELECT id FROM users WHERE username = ?", (uname,), conn=conn)
                if u and int(u["id"]) != uid:
                    tid = int(u["id"])
                    db.execute(
                        "INSERT INTO conversation_members (conversation_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING"
                        if db.postgres else
                        "INSERT OR IGNORE INTO conversation_members (conversation_id, user_id) VALUES (?, ?)",
                        (cid, tid),
                        conn=conn,
                    )
                    invited_ids.append(tid)
            info = _fetch_single_conversation(cid, uid, conn=conn)
            assert info is not None
            return info, invited_ids

    conv_info, invited_ids = await asyncio.to_thread(_do)
    if invited_ids:
        await ws_manager.send_to_users(invited_ids, "chat_invited", {"conversation": conv_info})
    if kind == "public":
        await ws_manager.broadcast("public_room_created", {"conversation": conv_info})
    return {"conversation": conv_info}


@app.patch("/api/chats/{conversation_id}")
async def update_chat_room(
    conversation_id: int,
    body: UpdateRoomRequest,
    user: dict[str, Any] = Depends(get_current_user),
) -> dict[str, Any]:
    uid = int(user["id"])

    def _do() -> tuple[dict[str, Any], list[int]]:
        with db.connect() as conn:
            conv = db.fetchone("SELECT id, kind, title, game_tag, created_by FROM conversations WHERE id = ?", (conversation_id,), conn=conn)
            if not conv:
                raise HTTPException(status_code=404, detail="Channel not found.")
            if conv["kind"] == "dm":
                raise HTTPException(status_code=400, detail="Cannot rename a 1-on-1 DM.")
            if int(conv["created_by"] or 0) != uid:
                raise HTTPException(status_code=403, detail="Only the channel creator can rename this channel.")
            title = body.title.strip() if body.title is not None else conv["title"]
            if body.title is not None and len(title) < 2:
                raise HTTPException(status_code=400, detail="Channel name must be at least 2 characters.")
            game_tag = body.game_tag.strip() if body.game_tag is not None else conv["game_tag"]
            db.execute("UPDATE conversations SET title = ?, game_tag = ? WHERE id = ?", (title, game_tag or "General", conversation_id), conn=conn)
            info = _fetch_single_conversation(conversation_id, uid, conn=conn)
            assert info is not None
            members = [int(m["user_id"]) for m in db.fetchall("SELECT user_id FROM conversation_members WHERE conversation_id = ?", (conversation_id,), conn=conn)]
            return info, members

    info, member_ids = await asyncio.to_thread(_do)
    if info["kind"] == "public":
        await ws_manager.broadcast("channel_updated", {"conversation": info})
    else:
        await ws_manager.send_to_users(member_ids, "channel_updated", {"conversation": info})
    return {"conversation": info}


@app.post("/api/chats/{conversation_id}/members")
async def add_chat_member(
    conversation_id: int,
    body: AddMemberRequest,
    user: dict[str, Any] = Depends(get_current_user),
) -> dict[str, Any]:
    uid = int(user["id"])
    uname = body.username.strip().lower()

    def _do() -> tuple[dict[str, Any], int]:
        with db.connect() as conn:
            conv = db.fetchone("SELECT id, kind, title FROM conversations WHERE id = ?", (conversation_id,), conn=conn)
            if not conv:
                raise HTTPException(status_code=404, detail="Channel not found.")
            if conv["kind"] == "dm":
                raise HTTPException(status_code=400, detail="Cannot add members to a 1-on-1 DM.")
            if conv["kind"] != "public" and not db.fetchone(
                "SELECT 1 AS ok FROM conversation_members WHERE conversation_id = ? AND user_id = ?",
                (conversation_id, uid),
                conn=conn,
            ):
                raise HTTPException(status_code=403, detail="Only members can invite others.")
            target = db.fetchone(
                "SELECT id, username, display_name, bio, avatar_url, status_text, xp, favorite_games, created_at FROM users WHERE username = ?",
                (uname,),
                conn=conn,
            )
            if not target:
                raise HTTPException(status_code=404, detail="User not found.")
            tid = int(target["id"])
            db.execute(
                "INSERT INTO conversation_members (conversation_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING"
                if db.postgres else
                "INSERT OR IGNORE INTO conversation_members (conversation_id, user_id) VALUES (?, ?)",
                (conversation_id, tid),
                conn=conn,
            )
            return _serialize_user(target), tid

    added_user, tid = await asyncio.to_thread(_do)
    await ws_manager.send_to_users([tid], "chat_invited", {"conversation_id": conversation_id})
    return {"member": added_user}


@app.delete("/api/chats/{conversation_id}/members/{member_id}")
async def remove_chat_member(
    conversation_id: int,
    member_id: int,
    user: dict[str, Any] = Depends(get_current_user),
) -> dict[str, bool]:
    uid = int(user["id"])

    def _do() -> int | None:
        with db.connect() as conn:
            conv = db.fetchone("SELECT id, kind, squad_id, created_by FROM conversations WHERE id = ?", (conversation_id,), conn=conn)
            if not conv:
                raise HTTPException(status_code=404, detail="Channel not found.")
            if conv["kind"] == "dm":
                raise HTTPException(status_code=400, detail="Cannot remove members from a DM.")
            if int(conv["created_by"] or 0) != uid:
                raise HTTPException(status_code=403, detail="Only the channel creator can remove members.")
            if member_id == uid:
                raise HTTPException(status_code=400, detail="Cannot remove yourself.")
            db.execute("DELETE FROM conversation_members WHERE conversation_id = ? AND user_id = ?", (conversation_id, member_id), conn=conn)
            if conv.get("squad_id"):
                db.execute("DELETE FROM squad_members WHERE squad_id = ? AND user_id = ?", (int(conv["squad_id"]), member_id), conn=conn)
            return int(conv["squad_id"]) if conv.get("squad_id") else None

    await asyncio.to_thread(_do)
    await ws_manager.send_to_users([member_id], "chat_removed", {"conversation_id": conversation_id})
    return {"removed": True}


@app.post("/api/chats/{conversation_id}/leave")
async def leave_chat(conversation_id: int, user: dict[str, Any] = Depends(get_current_user)) -> dict[str, bool]:
    uid = int(user["id"])

    def _do() -> None:
        with db.connect() as conn:
            conv = db.fetchone("SELECT id, kind, squad_id FROM conversations WHERE id = ?", (conversation_id,), conn=conn)
            if not conv:
                raise HTTPException(status_code=404, detail="Channel not found.")
            if conv["kind"] == "dm":
                raise HTTPException(status_code=400, detail="Cannot leave a 1-on-1 DM.")
            if conv.get("squad_id"):
                sq = db.fetchone("SELECT owner_id FROM squads WHERE id = ?", (int(conv["squad_id"]),), conn=conn)
                if sq and int(sq["owner_id"]) == uid:
                    raise HTTPException(status_code=400, detail="Squad owner cannot leave. Delete the squad instead.")
            db.execute("DELETE FROM conversation_members WHERE conversation_id = ? AND user_id = ?", (conversation_id, uid), conn=conn)
            if conv.get("squad_id"):
                db.execute("DELETE FROM squad_members WHERE squad_id = ? AND user_id = ?", (int(conv["squad_id"]), uid), conn=conn)

    await asyncio.to_thread(_do)
    return {"left": True}


@app.post("/api/chats/{conversation_id}/pin")
async def pin_chat_message(
    conversation_id: int,
    body: PinMessageRequest,
    user: dict[str, Any] = Depends(get_current_user),
) -> dict[str, Any]:
    uid = int(user["id"])

    def _do() -> tuple[str, dict[str, Any] | None, list[int]]:
        with db.connect() as conn:
            conv = db.fetchone("SELECT id, kind, created_by FROM conversations WHERE id = ?", (conversation_id,), conn=conn)
            if not conv:
                raise HTTPException(status_code=404, detail="Channel not found.")
            if conv["kind"] != "public":
                if not db.fetchone("SELECT 1 AS ok FROM conversation_members WHERE conversation_id = ? AND user_id = ?", (conversation_id, uid), conn=conn):
                    raise HTTPException(status_code=403, detail="Not a member of this channel.")
            elif int(conv["created_by"] or 0) != uid:
                raise HTTPException(status_code=403, detail="Only the channel creator can pin in public channels.")

            pinned = None
            if body.message_id is None:
                db.execute("UPDATE conversations SET pinned_message_id = NULL WHERE id = ?", (conversation_id,), conn=conn)
            else:
                msg = db.fetchone(
                    "SELECT m.id, m.content, u.username FROM messages m JOIN users u ON u.id = m.user_id WHERE m.id = ? AND m.conversation_id = ?",
                    (body.message_id, conversation_id),
                    conn=conn,
                )
                if not msg:
                    raise HTTPException(status_code=404, detail="Message not found in this channel.")
                db.execute("UPDATE conversations SET pinned_message_id = ? WHERE id = ?", (body.message_id, conversation_id), conn=conn)
                pinned = {"id": int(msg["id"]), "content": msg["content"] or "[Image]", "username": msg["username"]}

            member_ids = []
            if conv["kind"] != "public":
                member_ids = [int(m["user_id"]) for m in db.fetchall("SELECT user_id FROM conversation_members WHERE conversation_id = ?", (conversation_id,), conn=conn)]
            return conv["kind"], pinned, member_ids

    kind, pinned, member_ids = await asyncio.to_thread(_do)
    payload = {"conversation_id": conversation_id, "pinned_message": pinned}
    if kind == "public":
        await ws_manager.broadcast("channel_pinned", payload)
    else:
        await ws_manager.send_to_users(member_ids, "channel_pinned", payload)
    return payload


@app.post("/api/chats/{conversation_id}/read")
async def mark_chat_read(conversation_id: int, user: dict[str, Any] = Depends(get_current_user)) -> dict[str, bool]:
    uid = int(user["id"])

    def _do() -> None:
        with db.connect() as conn:
            row = db.fetchone("SELECT MAX(id) AS max_id FROM messages WHERE conversation_id = ?", (conversation_id,), conn=conn)
            max_id = int(row["max_id"]) if row and row["max_id"] is not None else 0
            db.execute(
                "UPDATE conversation_members SET last_read_id = ? WHERE conversation_id = ? AND user_id = ? AND last_read_id < ?",
                (max_id, conversation_id, uid, max_id),
                conn=conn,
            )

    await asyncio.to_thread(_do)
    await ws_manager.send_to_users([uid], "read_sync", {"conversation_id": conversation_id})
    return {"ok": True}


@app.get("/api/chats/{conversation_id}/messages")
async def list_conversation_messages(
    conversation_id: int,
    limit: int = Query(default=60, ge=1, le=100),
    before_id: int | None = Query(default=None, ge=1),
    viewer: dict[str, Any] | None = Depends(get_optional_user),
) -> dict[str, Any]:
    viewer_id = int(viewer["id"]) if viewer else -1

    def _do() -> dict[str, Any]:
        with db.connect() as conn:
            conv = db.fetchone("SELECT id, kind FROM conversations WHERE id = ?", (conversation_id,), conn=conn)
            if not conv:
                raise HTTPException(status_code=404, detail="Channel not found.")
            if conv["kind"] != "public":
                if viewer_id <= 0 or not db.fetchone(
                    "SELECT 1 AS ok FROM conversation_members WHERE conversation_id = ? AND user_id = ?",
                    (conversation_id, viewer_id),
                    conn=conn,
                ):
                    raise HTTPException(status_code=403, detail="Not a member of this channel.")

            extra = "AND m.id < ?" if before_id else ""
            params: list[Any] = [conversation_id]
            if before_id:
                params.append(before_id)
            params.append(limit)

            rows = db.fetchall(
                f"""
                SELECT m.id, m.conversation_id, m.content, m.image_url, m.reply_to_id, m.edited_at, m.created_at,
                       u.id AS user_id, u.username, u.display_name, u.avatar_url,
                       rm.content AS reply_content, ru.username AS reply_username
                FROM messages m
                JOIN users u ON u.id = m.user_id
                LEFT JOIN messages rm ON rm.id = m.reply_to_id
                LEFT JOIN users ru ON ru.id = rm.user_id
                WHERE m.conversation_id = ? {extra}
                ORDER BY m.id DESC
                LIMIT ?
                """,
                tuple(params),
                conn=conn,
            )
            if viewer_id > 0 and rows and conv["kind"] != "public" and not before_id:
                max_id = max(int(r["id"]) for r in rows)
                db.execute(
                    "UPDATE conversation_members SET last_read_id = ? WHERE conversation_id = ? AND user_id = ? AND last_read_id < ?",
                    (max_id, conversation_id, viewer_id, max_id),
                    conn=conn,
                )

            reactions_by_msg: dict[int, list[dict[str, Any]]] = {}
            if rows:
                msg_ids = [int(r["id"]) for r in rows]
                placeholders = ",".join("?" for _ in msg_ids)
                react_rows = db.fetchall(
                    f"""
                    SELECT message_id, emoji, COUNT(*) AS cnt,
                           SUM(CASE WHEN user_id = ? THEN 1 ELSE 0 END) AS mine
                    FROM message_reactions
                    WHERE message_id IN ({placeholders})
                    GROUP BY message_id, emoji
                    """,
                    (viewer_id, *msg_ids),
                    conn=conn,
                )
                for rr in react_rows:
                    reactions_by_msg.setdefault(int(rr["message_id"]), []).append(
                        {"emoji": rr["emoji"], "count": int(rr["cnt"]), "reacted_by_me": int(rr.get("mine") or 0) > 0}
                    )

            messages = [
                {
                    "id": int(r["id"]),
                    "conversation_id": int(r["conversation_id"]),
                    "content": r["content"],
                    "image_url": r.get("image_url", ""),
                    "edited_at": r.get("edited_at", ""),
                    "created_at": str(r["created_at"]),
                    "reply_to": (
                        {"id": int(r["reply_to_id"]), "content": r["reply_content"] or "", "username": r["reply_username"] or ""}
                        if r.get("reply_to_id") else None
                    ),
                    "reactions": reactions_by_msg.get(int(r["id"]), []),
                    "author": {
                        "id": int(r["user_id"]),
                        "username": r["username"],
                        "display_name": r["display_name"],
                        "avatar_url": r.get("avatar_url", ""),
                    },
                }
                for r in reversed(rows)
            ]
            info = _fetch_single_conversation(conversation_id, viewer_id, conn=conn)
            return {"conversation": info, "messages": messages, "has_more": len(rows) == limit}

    return await asyncio.to_thread(_do)


async def _persist_and_dispatch_chat_message(
    conversation_id: int,
    user: dict[str, Any],
    content: str,
    image_url: str,
    reply_to_id: int | None = None,
    client_nonce: str | None = None,
) -> dict[str, Any]:
    uid = int(user["id"])
    clean_content = content.strip()
    clean_img = _safe_media_url(image_url)
    if not clean_content and not clean_img:
        raise HTTPException(status_code=400, detail="Message cannot be empty.")

    def _do() -> tuple[str, dict[str, Any], list[int], list[dict[str, Any]]]:
        with db.connect() as conn:
            conv = db.fetchone("SELECT id, kind FROM conversations WHERE id = ?", (conversation_id,), conn=conn)
            if not conv:
                raise HTTPException(status_code=404, detail="Channel not found.")
            if conv["kind"] != "public" and not db.fetchone(
                "SELECT 1 AS ok FROM conversation_members WHERE conversation_id = ? AND user_id = ?",
                (conversation_id, uid),
                conn=conn,
            ):
                raise HTTPException(status_code=403, detail="Not a member of this channel.")
            if conv["kind"] == "dm":
                other = db.fetchone("SELECT user_id FROM conversation_members WHERE conversation_id = ? AND user_id != ? LIMIT 1", (conversation_id, uid), conn=conn)
                if other and db.fetchone(
                    "SELECT 1 AS ok FROM blocks WHERE (blocker_id = ? AND blocked_id = ?) OR (blocker_id = ? AND blocked_id = ?)",
                    (uid, int(other["user_id"]), int(other["user_id"]), uid),
                    conn=conn,
                ):
                    raise HTTPException(status_code=403, detail="Messaging is blocked between these accounts.")

            reply_obj = None
            valid_reply_id = None
            if reply_to_id:
                rrow = db.fetchone(
                    "SELECT m.id, m.content, u.username FROM messages m JOIN users u ON u.id = m.user_id WHERE m.id = ? AND m.conversation_id = ?",
                    (reply_to_id, conversation_id),
                    conn=conn,
                )
                if rrow:
                    valid_reply_id = int(rrow["id"])
                    reply_obj = {"id": valid_reply_id, "content": rrow["content"], "username": rrow["username"]}

            mid = db.insert_returning_id(
                "INSERT INTO messages (conversation_id, user_id, content, image_url, reply_to_id) VALUES (?, ?, ?, ?, ?)",
                (conversation_id, uid, clean_content, clean_img, valid_reply_id),
                conn=conn,
            )
            _award_xp(uid, 2, conn)
            if conv["kind"] != "public":
                db.execute(
                    "UPDATE conversation_members SET last_read_id = ? WHERE conversation_id = ? AND user_id = ?",
                    (mid, conversation_id, uid),
                    conn=conn,
                )
            row = db.fetchone("SELECT created_at FROM messages WHERE id = ?", (mid,), conn=conn)
            msg_payload = {
                "id": mid,
                "conversation_id": conversation_id,
                "kind": conv["kind"],
                "content": clean_content,
                "image_url": clean_img,
                "edited_at": "",
                "reply_to": reply_obj,
                "reactions": [],
                "client_nonce": client_nonce,
                "created_at": str(row["created_at"]) if row else "",
                "author": {
                    "id": uid,
                    "username": user["username"],
                    "display_name": user["display_name"],
                    "avatar_url": user["avatar_url"],
                },
            }

            member_ids: list[int] = []
            notifs: list[dict[str, Any]] = []
            if conv["kind"] != "public":
                mrows = db.fetchall("SELECT user_id FROM conversation_members WHERE conversation_id = ?", (conversation_id,), conn=conn)
                member_ids = [int(m["user_id"]) for m in mrows]
                if conv["kind"] == "dm":
                    for m_id in member_ids:
                        if m_id != uid:
                            n = _insert_notification(m_id, uid, "dm", f"New message from @{user['username']}", conversation_id, user["username"], conn)
                            if n:
                                notifs.append(n)
            return conv["kind"], msg_payload, member_ids, notifs

    kind, msg_payload, member_ids, notifs = await asyncio.to_thread(_do)
    if kind == "public":
        await ws_manager.broadcast("chat_message", msg_payload)
    else:
        await ws_manager.send_to_users(member_ids, "chat_message", msg_payload)
        await asyncio.gather(*(_push_notification(n) for n in notifs))
    return msg_payload


@app.post("/api/chats/{conversation_id}/messages", status_code=status.HTTP_201_CREATED)
async def send_conversation_message(
    conversation_id: int,
    body: SendMessageRequest,
    user: dict[str, Any] = Depends(get_current_user),
) -> dict[str, Any]:
    msg_payload = await _persist_and_dispatch_chat_message(
        conversation_id, user, body.content, body.image_url, body.reply_to_id, body.client_nonce
    )
    return {"message": msg_payload}


@app.patch("/api/chats/{conversation_id}/messages/{message_id}")
async def edit_conversation_message(
    conversation_id: int,
    message_id: int,
    body: EditMessageRequest,
    user: dict[str, Any] = Depends(get_current_user),
) -> dict[str, Any]:
    uid = int(user["id"])
    content = body.content.strip()
    now_iso = datetime.datetime.now(datetime.timezone.utc).isoformat()

    def _do() -> tuple[str, list[int]]:
        with db.connect() as conn:
            msg = db.fetchone("SELECT id, user_id, conversation_id FROM messages WHERE id = ? AND conversation_id = ?", (message_id, conversation_id), conn=conn)
            if not msg:
                raise HTTPException(status_code=404, detail="Message not found.")
            if int(msg["user_id"]) != uid:
                raise HTTPException(status_code=403, detail="You can only edit your own messages.")
            conv = db.fetchone("SELECT kind FROM conversations WHERE id = ?", (conversation_id,), conn=conn)
            assert conv is not None
            db.execute("UPDATE messages SET content = ?, edited_at = ? WHERE id = ?", (content, now_iso, message_id), conn=conn)
            member_ids = []
            if conv["kind"] != "public":
                member_ids = [int(m["user_id"]) for m in db.fetchall("SELECT user_id FROM conversation_members WHERE conversation_id = ?", (conversation_id,), conn=conn)]
            return conv["kind"], member_ids

    kind, member_ids = await asyncio.to_thread(_do)
    payload = {"conversation_id": conversation_id, "message_id": message_id, "content": content, "edited_at": now_iso}
    if kind == "public":
        await ws_manager.broadcast("message_edited", payload)
    else:
        await ws_manager.send_to_users(member_ids, "message_edited", payload)
    return payload


@app.delete("/api/chats/{conversation_id}/messages/{message_id}")
async def delete_conversation_message(
    conversation_id: int,
    message_id: int,
    user: dict[str, Any] = Depends(get_current_user),
) -> dict[str, bool]:
    uid = int(user["id"])

    def _do() -> tuple[str, list[int]]:
        with db.connect() as conn:
            msg = db.fetchone("SELECT id, user_id FROM messages WHERE id = ? AND conversation_id = ?", (message_id, conversation_id), conn=conn)
            if not msg:
                raise HTTPException(status_code=404, detail="Message not found.")
            if int(msg["user_id"]) != uid:
                raise HTTPException(status_code=403, detail="You can only delete your own messages.")
            conv = db.fetchone("SELECT kind FROM conversations WHERE id = ?", (conversation_id,), conn=conn)
            assert conv is not None
            unpinned = db.execute("UPDATE conversations SET pinned_message_id = NULL WHERE id = ? AND pinned_message_id = ?", (conversation_id, message_id), conn=conn) > 0
            db.execute("DELETE FROM messages WHERE id = ?", (message_id,), conn=conn)
            member_ids = []
            if conv["kind"] != "public":
                member_ids = [int(m["user_id"]) for m in db.fetchall("SELECT user_id FROM conversation_members WHERE conversation_id = ?", (conversation_id,), conn=conn)]
            return conv["kind"], member_ids, unpinned

    kind, member_ids, unpinned = await asyncio.to_thread(_do)
    payload = {"conversation_id": conversation_id, "message_id": message_id}
    pin_payload = {"conversation_id": conversation_id, "pinned_message": None}
    if kind == "public":
        await ws_manager.broadcast("message_deleted", payload)
        if unpinned:
            await ws_manager.broadcast("channel_pinned", pin_payload)
    else:
        await ws_manager.send_to_users(member_ids, "message_deleted", payload)
        if unpinned:
            await ws_manager.send_to_users(member_ids, "channel_pinned", pin_payload)
    return {"deleted": True}


@app.post("/api/chats/{conversation_id}/messages/{message_id}/react")
async def react_conversation_message(
    conversation_id: int,
    message_id: int,
    body: ReactMessageRequest,
    user: dict[str, Any] = Depends(get_current_user),
) -> dict[str, Any]:
    uid = int(user["id"])
    emoji = body.emoji.strip()
    if emoji not in ALLOWED_REACTIONS:
        raise HTTPException(status_code=400, detail="Unsupported reaction emoji.")

    def _do() -> tuple[str, list[int], bool, list[dict[str, Any]]]:
        with db.connect() as conn:
            conv = db.fetchone("SELECT id, kind FROM conversations WHERE id = ?", (conversation_id,), conn=conn)
            if not conv:
                raise HTTPException(status_code=404, detail="Channel not found.")
            if conv["kind"] != "public" and not db.fetchone(
                "SELECT 1 AS ok FROM conversation_members WHERE conversation_id = ? AND user_id = ?",
                (conversation_id, uid),
                conn=conn,
            ):
                raise HTTPException(status_code=403, detail="Not a member of this channel.")
            if not db.fetchone("SELECT id FROM messages WHERE id = ? AND conversation_id = ?", (message_id, conversation_id), conn=conn):
                raise HTTPException(status_code=404, detail="Message not found.")

            deleted = db.execute(
                "DELETE FROM message_reactions WHERE message_id = ? AND user_id = ? AND emoji = ?",
                (message_id, uid, emoji),
                conn=conn,
            )
            reacted = False
            if not deleted:
                db.execute(
                    "INSERT INTO message_reactions (message_id, user_id, emoji) VALUES (?, ?, ?) ON CONFLICT DO NOTHING"
                    if db.postgres else
                    "INSERT OR IGNORE INTO message_reactions (message_id, user_id, emoji) VALUES (?, ?, ?)",
                    (message_id, uid, emoji),
                    conn=conn,
                )
                reacted = True

            react_rows = db.fetchall(
                "SELECT emoji, COUNT(*) AS cnt FROM message_reactions WHERE message_id = ? GROUP BY emoji",
                (message_id,),
                conn=conn,
            )
            summary = [{"emoji": r["emoji"], "count": int(r["cnt"])} for r in react_rows]
            member_ids = []
            if conv["kind"] != "public":
                member_ids = [int(m["user_id"]) for m in db.fetchall("SELECT user_id FROM conversation_members WHERE conversation_id = ?", (conversation_id,), conn=conn)]
            return conv["kind"], member_ids, reacted, summary

    kind, member_ids, reacted, summary = await asyncio.to_thread(_do)
    payload = {
        "conversation_id": conversation_id,
        "message_id": message_id,
        "actor_id": uid,
        "emoji": emoji,
        "reacted": reacted,
        "reactions": summary,
    }
    if kind == "public":
        await ws_manager.broadcast("message_reacted", payload)
    else:
        await ws_manager.send_to_users(member_ids, "message_reacted", payload)
    return payload


# --- Unified Search, Reports & Notifications ---

@app.get("/api/search")
async def unified_search(
    q: str = Query(default="", max_length=64),
    viewer: dict[str, Any] | None = Depends(get_optional_user),
) -> dict[str, Any]:
    viewer_id = int(viewer["id"]) if viewer else -1
    clean = q.strip().lower().lstrip("@")
    like_q = f"%{clean}%"

    def _do() -> dict[str, Any]:
        with db.connect() as conn:
            block_sql = (
                "id NOT IN (SELECT blocked_id FROM blocks WHERE blocker_id = ? UNION SELECT blocker_id FROM blocks WHERE blocked_id = ?)"
                if viewer_id > 0 else "1=1"
            )
            p_block_sql = (
                "p.user_id NOT IN (SELECT blocked_id FROM blocks WHERE blocker_id = ? UNION SELECT blocker_id FROM blocks WHERE blocked_id = ?)"
                if viewer_id > 0 else "1=1"
            )
            u_params: list[Any] = [viewer_id]
            if viewer_id > 0:
                u_params.extend([viewer_id, viewer_id])
            u_params.extend([like_q, like_q])
            users = db.fetchall(
                f"SELECT id, username, display_name, bio, avatar_url, status_text, xp, favorite_games, created_at FROM users WHERE id != ? AND {block_sql} AND (LOWER(username) LIKE ? OR LOWER(display_name) LIKE ?) ORDER BY id DESC LIMIT 15",
                tuple(u_params),
                conn=conn,
            )
            p_params: list[Any] = [viewer_id, viewer_id]
            if viewer_id > 0:
                p_params.extend([viewer_id, viewer_id])
            p_params.extend([like_q, like_q])
            posts = db.fetchall(
                f"{_POST_SELECT} WHERE {p_block_sql} AND (LOWER(p.content) LIKE ? OR LOWER(u.username) LIKE ?) ORDER BY p.id DESC LIMIT 20",
                tuple(p_params),
                conn=conn,
            )
            squads = db.fetchall(
                """
                SELECT s.id, s.name, s.game_tag, s.description, s.max_members,
                       (SELECT COUNT(*) FROM squad_members sm WHERE sm.squad_id = s.id) AS member_count
                FROM squads s
                WHERE LOWER(s.name) LIKE ? OR LOWER(s.description) LIKE ?
                ORDER BY s.id DESC LIMIT 15
                """,
                (like_q, like_q),
                conn=conn,
            )
            rooms = db.fetchall(
                "SELECT id, title, game_tag FROM conversations WHERE kind = 'public' AND COALESCE(dm_key, '') NOT LIKE ? AND LOWER(title) LIKE ? ORDER BY id DESC LIMIT 15",
                ("stream:%", like_q),
                conn=conn,
            )
            return {
                "users": [_serialize_user(u) for u in users],
                "posts": [_serialize_post(p) for p in posts],
                "squads": [dict(s) for s in squads],
                "rooms": [dict(r) for r in rooms],
            }

    return await asyncio.to_thread(_do)


@app.post("/api/reports", status_code=status.HTTP_201_CREATED)
async def create_report(body: ReportRequest, user: dict[str, Any] = Depends(get_current_user)) -> dict[str, bool]:
    uid = int(user["id"])
    await asyncio.to_thread(
        db.insert_returning_id,
        "INSERT INTO reports (reporter_id, target_type, target_id, reason) VALUES (?, ?, ?, ?)",
        (uid, body.target_type.strip(), body.target_id, body.reason.strip()),
    )
    return {"reported": True}


@app.get("/api/notifications")
async def list_notifications(user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
    uid = int(user["id"])

    def _do() -> dict[str, Any]:
        with db.connect() as conn:
            rows = db.fetchall(
                """
                SELECT n.id, n.kind, n.text, n.ref_id, n.is_read, n.created_at,
                       COALESCE(actor.username, '') AS actor_username
                FROM notifications n
                LEFT JOIN users actor ON actor.id = n.actor_id
                WHERE n.user_id = ?
                ORDER BY n.id DESC
                LIMIT 40
                """,
                (uid,),
                conn=conn,
            )
            unread_row = db.fetchone("SELECT COUNT(*) AS cnt FROM notifications WHERE user_id = ? AND is_read = 0", (uid,), conn=conn)
            return {
                "notifications": [
                    {
                        "id": int(r["id"]),
                        "kind": r["kind"],
                        "text": r["text"],
                        "ref_id": int(r["ref_id"]),
                        "actor_username": r.get("actor_username") or "",
                        "is_read": bool(r["is_read"]),
                        "created_at": str(r["created_at"]),
                    }
                    for r in rows
                ],
                "unread_count": int(unread_row["cnt"]) if unread_row else 0,
            }

    return await asyncio.to_thread(_do)


@app.post("/api/notifications/read")
async def mark_notifications_read(user: dict[str, Any] = Depends(get_current_user)) -> dict[str, bool]:
    await asyncio.to_thread(
        db.execute,
        "UPDATE notifications SET is_read = 1 WHERE user_id = ? AND is_read = 0",
        (int(user["id"]),),
    )
    return {"ok": True}


# --- WebSocket Endpoint (Presence + Chat + Typing + Read Sync + WebRTC Signaling) ---

def _as_pos_int(val: Any) -> int | None:
    if isinstance(val, bool) or val is None:
        return None
    try:
        n = int(val)
        return n if n > 0 else None
    except (ValueError, TypeError):
        return None


@app.websocket("/ws")
async def websocket_endpoint(websocket: WebSocket, token: str | None = Query(default=None)) -> None:
    user: dict[str, Any] | None = None
    if token:
        claims = verify_token(token)
        if claims:
            row = await asyncio.to_thread(
                db.fetchone,
                "SELECT id, username, display_name, bio, avatar_url, status_text, xp, favorite_games, created_at FROM users WHERE id = ?",
                (int(claims["uid"]),),
            )
            if row:
                user = _serialize_user(row)

    uid = int(user["id"]) if user else None
    conn_id = await ws_manager.connect(websocket, uid)
    recent_sends: list[float] = []
    loop = asyncio.get_running_loop()

    try:
        while True:
            payload = await websocket.receive_json()
            if not isinstance(payload, dict):
                continue
            msg_type = payload.get("type")
            if msg_type == "ping":
                await websocket.send_json({"type": "pong"})
                continue

            if msg_type == "stream_join":
                sid = _as_pos_int(payload.get("stream_id"))
                if not sid:
                    continue
                stream_row = await asyncio.to_thread(
                    db.fetchone,
                    "SELECT id, host_id, is_live FROM streams WHERE id = ?",
                    (sid,),
                )
                if not stream_row or int(stream_row["is_live"]) != 1:
                    await websocket.send_json({"type": "stream_ended", "data": {"stream_id": sid}})
                    continue
                req_role = str(payload.get("role", "viewer"))
                role = "host" if (req_role == "host" and uid is not None and int(stream_row["host_id"]) == uid) else "viewer"
                my_cid, vcount, host_cid, viewer_cids = await ws_manager.join_stream(websocket, sid, role)
                await websocket.send_json(
                    {
                        "type": "stream_joined",
                        "data": {"stream_id": sid, "role": role, "conn_id": my_cid, "viewer_count": vcount, "host_id": host_cid},
                    }
                )
                if role == "viewer" and host_cid:
                    await ws_manager.send_to_conn(
                        host_cid,
                        "stream_viewer_joined",
                        {"stream_id": sid, "viewer_id": my_cid, "viewer_count": vcount},
                    )
                elif role == "host":
                    for vcid in viewer_cids:
                        if vcid != my_cid:
                            await ws_manager.send_to_conn(
                                my_cid,
                                "stream_viewer_joined",
                                {"stream_id": sid, "viewer_id": vcid, "viewer_count": vcount},
                            )
                continue

            if msg_type == "stream_leave":
                sid = _as_pos_int(payload.get("stream_id"))
                if sid:
                    await ws_manager.leave_stream(websocket, sid, _end_stream_and_notify)
                continue

            if msg_type == "rtc_signal":
                sid = _as_pos_int(payload.get("stream_id"))
                target_id = str(payload.get("target_id", "")).strip()
                rtc_payload = payload.get("payload")
                if not sid or not target_id or not isinstance(rtc_payload, dict):
                    continue
                sender_cid = ws_manager.can_signal_stream(sid, websocket, target_id)
                if sender_cid:
                    await ws_manager.send_to_conn(
                        target_id,
                        "rtc_signal",
                        {"stream_id": sid, "from_id": sender_cid, "payload": rtc_payload},
                    )
                continue

            if not user:
                continue

            if msg_type == "send_message":
                now_t = loop.time()
                recent_sends = [t for t in recent_sends if now_t - t < 5.0]
                if len(recent_sends) >= 12:
                    await websocket.send_json({"type": "error", "data": {"message": "You are sending messages too quickly."}})
                    continue
                recent_sends.append(now_t)

                cid = _as_pos_int(payload.get("conversation_id"))
                if not cid:
                    await websocket.send_json({"type": "error", "data": {"message": "Invalid channel ID."}})
                    continue
                reply_id = _as_pos_int(payload.get("reply_to_id"))
                nonce_raw = payload.get("client_nonce")
                nonce = str(nonce_raw)[:64] if nonce_raw is not None else None
                try:
                    await _persist_and_dispatch_chat_message(
                        cid,
                        user,
                        str(payload.get("content", "")),
                        str(payload.get("image_url", "")),
                        reply_id,
                        nonce,
                    )
                except HTTPException as exc:
                    await websocket.send_json({"type": "error", "data": {"message": exc.detail, "client_nonce": nonce}})

            elif msg_type == "typing":
                cid = _as_pos_int(payload.get("conversation_id"))
                if cid:
                    def _typing_targets() -> tuple[str, list[int]] | None:
                        with db.connect() as conn:
                            conv = db.fetchone("SELECT id, kind FROM conversations WHERE id = ?", (cid,), conn=conn)
                            if not conv:
                                return None
                            if conv["kind"] == "public":
                                return "public", []
                            if not db.fetchone("SELECT 1 AS ok FROM conversation_members WHERE conversation_id = ? AND user_id = ?", (cid, uid), conn=conn):
                                return None
                            members = [int(m["user_id"]) for m in db.fetchall("SELECT user_id FROM conversation_members WHERE conversation_id = ?", (cid,), conn=conn)]
                            return conv["kind"], [m for m in members if m != uid]

                    res = await asyncio.to_thread(_typing_targets)
                    if res:
                        kind, targets = res
                        t_payload = {"conversation_id": cid, "username": user["username"], "display_name": user["display_name"]}
                        if kind == "public":
                            await ws_manager.broadcast("typing", t_payload)
                        else:
                            await ws_manager.send_to_users(targets, "typing", t_payload)

            elif msg_type == "mark_read":
                cid = _as_pos_int(payload.get("conversation_id"))
                if cid:
                    def _mark() -> None:
                        with db.connect() as conn:
                            row = db.fetchone("SELECT MAX(id) AS max_id FROM messages WHERE conversation_id = ?", (cid,), conn=conn)
                            max_id = int(row["max_id"]) if row and row["max_id"] is not None else 0
                            db.execute(
                                "UPDATE conversation_members SET last_read_id = ? WHERE conversation_id = ? AND user_id = ? AND last_read_id < ?",
                                (max_id, cid, uid, max_id),
                                conn=conn,
                            )
                    await asyncio.to_thread(_mark)
                    await ws_manager.send_to_users([uid], "read_sync", {"conversation_id": cid})
    except WebSocketDisconnect:
        await ws_manager.disconnect(websocket, _end_stream_and_notify)
    except Exception:
        await ws_manager.disconnect(websocket, _end_stream_and_notify)


# --- Clean Website SPA Routes (discord.com/channels/:id, /u/:username, /post/:id, /squads/:id, /live/:id, /games/:tag) ---

@app.get("/")
@app.get("/following")
@app.get("/live")
@app.get("/live/{stream_id}")
@app.get("/squads")
@app.get("/squads/{squad_id}")
@app.get("/channels")
@app.get("/channels/{conversation_id}")
@app.get("/post/{post_id}")
@app.get("/u/{username}")
@app.get("/games/{game_tag}")
@app.get("/bookmarks")
@app.get("/search")
@app.get("/notifications")
def serve_spa() -> FileResponse:
    return FileResponse(os.path.join(STATIC_DIR, "index.html"))
