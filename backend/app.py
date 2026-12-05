"""Social media FastAPI + WebSocket backend."""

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


@asynccontextmanager
async def lifespan(_app: FastAPI):
    init_db()
    yield


app = FastAPI(title="Relay Arcade API", version="1.0.0", lifespan=lifespan)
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


class CreatePostRequest(BaseModel):
    content: str = Field(min_length=1, max_length=500)


class CreateCommentRequest(BaseModel):
    content: str = Field(min_length=1, max_length=300)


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
    return db.fetchone(
        "SELECT id, username, display_name, bio, created_at FROM users WHERE id = ?",
        (int(claims["uid"]),),
    )


def get_current_user(user: dict[str, Any] | None = Depends(get_optional_user)) -> dict[str, Any]:
    if not user:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Authentication required")
    return user


def _serialize_post(row: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": int(row["id"]),
        "content": row["content"],
        "created_at": str(row["created_at"]),
        "author": {
            "id": int(row["user_id"]),
            "username": row["username"],
            "display_name": row["display_name"],
        },
        "like_count": int(row["like_count"]),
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
            p.created_at,
            u.username,
            u.display_name,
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
    user = db.fetchone(
        "SELECT id, username, display_name, bio, created_at FROM users WHERE id = ?",
        (user_id,),
    )
    user["created_at"] = str(user["created_at"])
    return {"token": create_token(user_id, username), "user": user}


@app.post("/api/auth/login")
def login(body: LoginRequest) -> dict[str, Any]:
    username = body.username.strip().lower()
    user = db.fetchone(
        "SELECT id, username, display_name, bio, password_hash, created_at FROM users WHERE username = ?",
        (username,),
    )
    if not user or not verify_password(body.password, user["password_hash"]):
        raise HTTPException(status_code=401, detail="Invalid username or password.")

    safe_user = {
        "id": int(user["id"]),
        "username": user["username"],
        "display_name": user["display_name"],
        "bio": user["bio"],
        "created_at": str(user["created_at"]),
    }
    return {"token": create_token(int(user["id"]), user["username"]), "user": safe_user}


@app.get("/api/auth/me")
def me(user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
    user["created_at"] = str(user["created_at"])
    return {"user": user}


@app.get("/api/posts")
def list_posts(
    limit: int = Query(default=30, ge=1, le=100),
    offset: int = Query(default=0, ge=0),
    viewer: dict[str, Any] | None = Depends(get_optional_user),
) -> dict[str, Any]:
    viewer_id = int(viewer["id"]) if viewer else -1
    rows = db.fetchall(
        """
        SELECT
            p.id,
            p.user_id,
            p.content,
            p.created_at,
            u.username,
            u.display_name,
            (SELECT COUNT(*) FROM likes l WHERE l.post_id = p.id) AS like_count,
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

    post_id = db.insert_returning_id(
        "INSERT INTO posts (user_id, content) VALUES (?, ?)",
        (int(user["id"]), content),
    )
    post = _fetch_post_by_id(post_id, int(user["id"]))
    assert post is not None
    await ws_manager.broadcast("new_post", post)
    return {"post": post}


@app.delete("/api/posts/{post_id}")
async def delete_post(
    post_id: int,
    user: dict[str, Any] = Depends(get_current_user),
) -> dict[str, bool]:
    existing = db.fetchone("SELECT id, user_id FROM posts WHERE id = ?", (post_id,))
    if not existing:
        raise HTTPException(status_code=404, detail="Post not found.")
    if int(existing["user_id"]) != int(user["id"]):
        raise HTTPException(status_code=403, detail="You can only delete your own posts.")

    db.execute("DELETE FROM posts WHERE id = ?", (post_id,))
    await ws_manager.broadcast("post_deleted", {"post_id": post_id})
    return {"deleted": True}


@app.post("/api/posts/{post_id}/like")
async def toggle_like(
    post_id: int,
    user: dict[str, Any] = Depends(get_current_user),
) -> dict[str, Any]:
    if not db.fetchone("SELECT id FROM posts WHERE id = ?", (post_id,)):
        raise HTTPException(status_code=404, detail="Post not found.")

    uid = int(user["id"])
    existing = db.fetchone("SELECT 1 AS ok FROM likes WHERE user_id = ? AND post_id = ?", (uid, post_id))
    if existing:
        db.execute("DELETE FROM likes WHERE user_id = ? AND post_id = ?", (uid, post_id))
        liked = False
    else:
        db.execute("INSERT INTO likes (user_id, post_id) VALUES (?, ?)", (uid, post_id))
        liked = True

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
        SELECT c.id, c.post_id, c.content, c.created_at, u.id AS user_id, u.username, u.display_name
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
    if not db.fetchone("SELECT id FROM posts WHERE id = ?", (post_id,)):
        raise HTTPException(status_code=404, detail="Post not found.")

    content = body.content.strip()
    if not content:
        raise HTTPException(status_code=400, detail="Comment cannot be empty.")

    cid = db.insert_returning_id(
        "INSERT INTO comments (post_id, user_id, content) VALUES (?, ?, ?)",
        (post_id, int(user["id"]), content),
    )
    row = db.fetchone(
        """
        SELECT c.id, c.post_id, c.content, c.created_at, u.id AS user_id, u.username, u.display_name
        FROM comments c
        JOIN users u ON u.id = c.user_id
        WHERE c.id = ?
        """,
        (cid,),
    )
    comment = {
        "id": int(row["id"]),
        "post_id": int(row["post_id"]),
        "content": row["content"],
        "created_at": str(row["created_at"]),
        "author": {
            "id": int(row["user_id"]),
            "username": row["username"],
            "display_name": row["display_name"],
        },
    }
    count_row = db.fetchone("SELECT COUNT(*) AS cnt FROM comments WHERE post_id = ?", (post_id,))
    comment_count = int(count_row["cnt"]) if count_row else 0
    await ws_manager.broadcast(
        "new_comment",
        {"post_id": post_id, "comment": comment, "comment_count": comment_count},
    )
    return {"comment": comment}


@app.get("/api/users/{username}")
def get_profile(
    username: str,
    viewer: dict[str, Any] | None = Depends(get_optional_user),
) -> dict[str, Any]:
    target = db.fetchone(
        "SELECT id, username, display_name, bio, created_at FROM users WHERE username = ?",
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

    return {
        "profile": {
            "id": uid,
            "username": target["username"],
            "display_name": target["display_name"],
            "bio": target["bio"],
            "created_at": str(target["created_at"]),
            "followers_count": int(followers["cnt"]) if followers else 0,
            "following_count": int(following["cnt"]) if following else 0,
            "posts_count": int(posts_count["cnt"]) if posts_count else 0,
            "is_following": is_following,
        }
    }


@app.post("/api/users/{username}/follow")
def toggle_follow(
    username: str,
    user: dict[str, Any] = Depends(get_current_user),
) -> dict[str, Any]:
    target = db.fetchone(
        "SELECT id, username FROM users WHERE username = ?",
        (username.strip().lower(),),
    )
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
def list_chat(limit: int = Query(default=50, ge=1, le=100)) -> dict[str, Any]:
    rows = db.fetchall(
        """
        SELECT m.id, m.content, m.created_at, u.id AS user_id, u.username, u.display_name
        FROM chat_messages m
        JOIN users u ON u.id = m.user_id
        ORDER BY m.id DESC
        LIMIT ?
        """,
        (limit,),
    )
    messages = [
        {
            "id": int(r["id"]),
            "content": r["content"],
            "created_at": str(r["created_at"]),
            "author": {
                "id": int(r["user_id"]),
                "username": r["username"],
                "display_name": r["display_name"],
            },
        }
        for r in reversed(rows)
    ]
    return {"messages": messages}


@app.websocket("/ws")
async def websocket_endpoint(websocket: WebSocket, token: str | None = Query(default=None)) -> None:
    user: dict[str, Any] | None = None
    if token:
        claims = verify_token(token)
        if claims:
            user = db.fetchone(
                "SELECT id, username, display_name FROM users WHERE id = ?",
                (int(claims["uid"]),),
            )

    await ws_manager.connect(websocket, user)
    try:
        while True:
            payload = await websocket.receive_json()
            msg_type = payload.get("type")
            if msg_type == "ping":
                await websocket.send_json({"type": "pong"})
                continue

            if msg_type == "chat":
                if not user:
                    await websocket.send_json({"type": "error", "data": {"message": "Sign in to chat."}})
                    continue
                content = str(payload.get("content", "")).strip()
                if not content or len(content) > 500:
                    continue
                mid = db.insert_returning_id(
                    "INSERT INTO chat_messages (user_id, content) VALUES (?, ?)",
                    (int(user["id"]), content),
                )
                row = db.fetchone("SELECT created_at FROM chat_messages WHERE id = ?", (mid,))
                await ws_manager.broadcast(
                    "chat_message",
                    {
                        "id": mid,
                        "content": content,
                        "created_at": str(row["created_at"]) if row else "",
                        "author": {
                            "id": int(user["id"]),
                            "username": user["username"],
                            "display_name": user["display_name"],
                        },
                    },
                )
    except WebSocketDisconnect:
        await ws_manager.disconnect(websocket)
    except Exception:
        await ws_manager.disconnect(websocket)
