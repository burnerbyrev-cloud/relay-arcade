"""Database layer with persistent Postgres connection pooling (psycopg_pool) and SQLite fallback."""

from contextlib import contextmanager
import os
import sqlite3
import threading
from typing import Any, Iterator

SQLITE_PATH = os.environ.get("DB_PATH", os.path.join(os.path.dirname(__file__), "social.db"))


def is_postgres() -> bool:
    url = os.environ.get("DATABASE_URL", "").strip()
    return url.startswith("postgres://") or url.startswith("postgresql://")


def _adapt_sql(sql: str, postgres: bool) -> str:
    return sql.replace("?", "%s") if postgres else sql


class Database:
    """Pooled PostgreSQL / thread-safe SQLite query wrapper."""

    def __init__(self) -> None:
        self.postgres = is_postgres()
        self._pg_pool: Any = None
        self._sqlite_lock = threading.RLock()
        self._sqlite_conn: sqlite3.Connection | None = None
        self._sqlite_path: str = ""

    def startup(self) -> None:
        self.postgres = is_postgres()
        if self.postgres and self._pg_pool is None:
            from psycopg.rows import dict_row
            from psycopg_pool import ConnectionPool

            url = os.environ["DATABASE_URL"].strip()
            self._pg_pool = ConnectionPool(
                conninfo=url,
                min_size=2,
                max_size=10,
                timeout=10.0,
                open=True,
                kwargs={
                    "row_factory": dict_row,
                    "prepare_threshold": None,
                    "connect_timeout": 10,
                },
            )

    def shutdown(self) -> None:
        if self._pg_pool is not None:
            self._pg_pool.close()
            self._pg_pool = None
        if self._sqlite_conn is not None:
            self._sqlite_conn.close()
            self._sqlite_conn = None

    @contextmanager
    def connect(self) -> Iterator[Any]:
        if self.postgres:
            if self._pg_pool is None:
                self.startup()
            with self._pg_pool.connection() as conn:
                with conn.transaction():
                    yield conn
        else:
            db_path = os.environ.get("DB_PATH", SQLITE_PATH)
            with self._sqlite_lock:
                if self._sqlite_conn is None or self._sqlite_path != db_path:
                    if self._sqlite_conn is not None:
                        self._sqlite_conn.close()
                    os.makedirs(os.path.dirname(os.path.abspath(db_path)), exist_ok=True)
                    conn = sqlite3.connect(db_path, check_same_thread=False)
                    conn.row_factory = sqlite3.Row
                    conn.execute("PRAGMA foreign_keys = ON")
                    conn.execute("PRAGMA journal_mode = WAL")
                    self._sqlite_conn = conn
                    self._sqlite_path = db_path
                try:
                    yield self._sqlite_conn
                    self._sqlite_conn.commit()
                except Exception:
                    self._sqlite_conn.rollback()
                    raise

    def fetchone(self, sql: str, params: tuple[Any, ...] = (), conn: Any = None) -> dict[str, Any] | None:
        q = _adapt_sql(sql, self.postgres)
        if conn is not None:
            row = conn.execute(q, params).fetchone()
            return dict(row) if row is not None else None
        with self.connect() as c:
            row = c.execute(q, params).fetchone()
            return dict(row) if row is not None else None

    def fetchall(self, sql: str, params: tuple[Any, ...] = (), conn: Any = None) -> list[dict[str, Any]]:
        q = _adapt_sql(sql, self.postgres)
        if conn is not None:
            return [dict(r) for r in conn.execute(q, params).fetchall()]
        with self.connect() as c:
            return [dict(r) for r in c.execute(q, params).fetchall()]

    def execute(self, sql: str, params: tuple[Any, ...] = (), conn: Any = None) -> int:
        q = _adapt_sql(sql, self.postgres)
        if conn is not None:
            return conn.execute(q, params).rowcount
        with self.connect() as c:
            return c.execute(q, params).rowcount

    def insert_returning_id(self, sql: str, params: tuple[Any, ...] = (), conn: Any = None) -> int:
        if self.postgres:
            q = _adapt_sql(f"{sql} RETURNING id", True)
            if conn is not None:
                row = conn.execute(q, params).fetchone()
                return int(row["id"])
            with self.connect() as c:
                row = c.execute(q, params).fetchone()
                return int(row["id"])
        if conn is not None:
            cur = conn.execute(sql, params)
            return int(cur.lastrowid)
        with self.connect() as c:
            cur = c.execute(sql, params)
            return int(cur.lastrowid)


db = Database()


def _ensure_column(conn: Any, table: str, column: str, col_def: str) -> None:
    if db.postgres:
        conn.execute(f"ALTER TABLE {table} ADD COLUMN IF NOT EXISTS {column} {col_def}")
    else:
        existing = {row["name"] for row in conn.execute(f"PRAGMA table_info({table})").fetchall()}
        if column not in existing:
            conn.execute(f"ALTER TABLE {table} ADD COLUMN {column} {col_def}")


def init_db() -> None:
    """Create and migrate database tables and indexes for Relay Arcade."""
    db.startup()
    pk = "SERIAL PRIMARY KEY" if db.postgres else "INTEGER PRIMARY KEY AUTOINCREMENT"
    ts = "TIMESTAMPTZ NOT NULL DEFAULT NOW()" if db.postgres else "TEXT NOT NULL DEFAULT (datetime('now'))"

    statements = [
        f"""
        CREATE TABLE IF NOT EXISTS users (
            id {pk},
            username TEXT NOT NULL UNIQUE,
            display_name TEXT NOT NULL,
            bio TEXT NOT NULL DEFAULT '',
            avatar_url TEXT NOT NULL DEFAULT '',
            status_text TEXT NOT NULL DEFAULT '',
            password_hash TEXT NOT NULL,
            xp INTEGER NOT NULL DEFAULT 0,
            favorite_games TEXT NOT NULL DEFAULT '',
            created_at {ts}
        )
        """,
        f"""
        CREATE TABLE IF NOT EXISTS posts (
            id {pk},
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            content TEXT NOT NULL,
            image_url TEXT NOT NULL DEFAULT '',
            game_tag TEXT NOT NULL DEFAULT 'General',
            edited_at TEXT NOT NULL DEFAULT '',
            created_at {ts}
        )
        """,
        f"""
        CREATE TABLE IF NOT EXISTS likes (
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
            created_at {ts},
            PRIMARY KEY (user_id, post_id)
        )
        """,
        f"""
        CREATE TABLE IF NOT EXISTS bookmarks (
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
            created_at {ts},
            PRIMARY KEY (user_id, post_id)
        )
        """,
        f"""
        CREATE TABLE IF NOT EXISTS comments (
            id {pk},
            post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            content TEXT NOT NULL,
            created_at {ts}
        )
        """,
        f"""
        CREATE TABLE IF NOT EXISTS follows (
            follower_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            following_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            created_at {ts},
            PRIMARY KEY (follower_id, following_id)
        )
        """,
        f"""
        CREATE TABLE IF NOT EXISTS blocks (
            blocker_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            blocked_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            created_at {ts},
            PRIMARY KEY (blocker_id, blocked_id)
        )
        """,
        f"""
        CREATE TABLE IF NOT EXISTS reports (
            id {pk},
            reporter_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            target_type TEXT NOT NULL,
            target_id INTEGER NOT NULL,
            reason TEXT NOT NULL DEFAULT '',
            created_at {ts}
        )
        """,
        f"""
        CREATE TABLE IF NOT EXISTS squads (
            id {pk},
            owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            name TEXT NOT NULL,
            game_tag TEXT NOT NULL DEFAULT 'General',
            description TEXT NOT NULL DEFAULT '',
            lobby_info TEXT NOT NULL DEFAULT '',
            max_members INTEGER NOT NULL DEFAULT 25,
            created_at {ts}
        )
        """,
        f"""
        CREATE TABLE IF NOT EXISTS squad_members (
            squad_id INTEGER NOT NULL REFERENCES squads(id) ON DELETE CASCADE,
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            joined_at {ts},
            PRIMARY KEY (squad_id, user_id)
        )
        """,
        f"""
        CREATE TABLE IF NOT EXISTS streams (
            id {pk},
            host_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            title TEXT NOT NULL,
            game_tag TEXT NOT NULL DEFAULT 'General',
            mode TEXT NOT NULL DEFAULT 'camera',
            thumbnail_url TEXT NOT NULL DEFAULT '',
            is_live INTEGER NOT NULL DEFAULT 1,
            created_at {ts}
        )
        """,
        f"""
        CREATE TABLE IF NOT EXISTS conversations (
            id {pk},
            kind TEXT NOT NULL DEFAULT 'public',
            title TEXT NOT NULL DEFAULT '',
            game_tag TEXT NOT NULL DEFAULT 'General',
            dm_key TEXT UNIQUE,
            squad_id INTEGER REFERENCES squads(id) ON DELETE CASCADE,
            pinned_message_id INTEGER,
            created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
            created_at {ts}
        )
        """,
        f"""
        CREATE TABLE IF NOT EXISTS conversation_members (
            conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            last_read_id INTEGER NOT NULL DEFAULT 0,
            joined_at {ts},
            PRIMARY KEY (conversation_id, user_id)
        )
        """,
        f"""
        CREATE TABLE IF NOT EXISTS messages (
            id {pk},
            conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            content TEXT NOT NULL DEFAULT '',
            image_url TEXT NOT NULL DEFAULT '',
            reply_to_id INTEGER REFERENCES messages(id) ON DELETE SET NULL,
            edited_at TEXT NOT NULL DEFAULT '',
            created_at {ts}
        )
        """,
        f"""
        CREATE TABLE IF NOT EXISTS message_reactions (
            message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            emoji TEXT NOT NULL,
            created_at {ts},
            PRIMARY KEY (message_id, user_id, emoji)
        )
        """,
        f"""
        CREATE TABLE IF NOT EXISTS notifications (
            id {pk},
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            actor_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
            kind TEXT NOT NULL,
            text TEXT NOT NULL,
            ref_id INTEGER NOT NULL DEFAULT 0,
            is_read INTEGER NOT NULL DEFAULT 0,
            created_at {ts}
        )
        """,
        "CREATE INDEX IF NOT EXISTS idx_posts_user_id ON posts(user_id, id DESC)",
        "CREATE INDEX IF NOT EXISTS idx_posts_game ON posts(game_tag, id DESC)",
        "CREATE INDEX IF NOT EXISTS idx_likes_post ON likes(post_id)",
        "CREATE INDEX IF NOT EXISTS idx_bookmarks_user ON bookmarks(user_id, post_id)",
        "CREATE INDEX IF NOT EXISTS idx_comments_post ON comments(post_id, id)",
        "CREATE INDEX IF NOT EXISTS idx_follows_following ON follows(following_id)",
        "CREATE INDEX IF NOT EXISTS idx_squad_members_user ON squad_members(user_id)",
        "CREATE INDEX IF NOT EXISTS idx_conv_members_user ON conversation_members(user_id)",
        "CREATE INDEX IF NOT EXISTS idx_convs_squad ON conversations(squad_id)",
        "CREATE INDEX IF NOT EXISTS idx_streams_live ON streams(is_live, id DESC)",
        "CREATE INDEX IF NOT EXISTS idx_messages_conv_id ON messages(conversation_id, id DESC)",
        "CREATE INDEX IF NOT EXISTS idx_msg_reactions_msg ON message_reactions(message_id)",
        "CREATE INDEX IF NOT EXISTS idx_notif_user_unread ON notifications(user_id, is_read, id DESC)",
    ]

    with db.connect() as conn:
        for stmt in statements:
            conn.execute(stmt)

        _ensure_column(conn, "users", "avatar_url", "TEXT NOT NULL DEFAULT ''")
        _ensure_column(conn, "users", "status_text", "TEXT NOT NULL DEFAULT ''")
        _ensure_column(conn, "users", "xp", "INTEGER NOT NULL DEFAULT 0")
        _ensure_column(conn, "users", "favorite_games", "TEXT NOT NULL DEFAULT ''")
        _ensure_column(conn, "posts", "image_url", "TEXT NOT NULL DEFAULT ''")
        _ensure_column(conn, "posts", "game_tag", "TEXT NOT NULL DEFAULT 'General'")
        _ensure_column(conn, "posts", "edited_at", "TEXT NOT NULL DEFAULT ''")
        _ensure_column(conn, "squads", "lobby_info", "TEXT NOT NULL DEFAULT ''")
        _ensure_column(conn, "streams", "mode", "TEXT NOT NULL DEFAULT 'camera'")
        _ensure_column(conn, "streams", "thumbnail_url", "TEXT NOT NULL DEFAULT ''")
        _ensure_column(conn, "conversations", "pinned_message_id", "INTEGER")
        _ensure_column(conn, "messages", "reply_to_id", "INTEGER REFERENCES messages(id) ON DELETE SET NULL")
        _ensure_column(conn, "messages", "edited_at", "TEXT NOT NULL DEFAULT ''")

        # Purge previously seeded fake public rooms
        conn.execute(
            _adapt_sql("DELETE FROM conversations WHERE dm_key LIKE ?", db.postgres),
            ("public:%",),
        )
