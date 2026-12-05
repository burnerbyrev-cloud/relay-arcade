"""Database layer supporting SQLite (default) and PostgreSQL (via DATABASE_URL)."""

from contextlib import contextmanager
import os
import sqlite3
from typing import Any, Iterator

SQLITE_PATH = os.environ.get("DB_PATH", os.path.join(os.path.dirname(__file__), "social.db"))


def is_postgres() -> bool:
    url = os.environ.get("DATABASE_URL", "").strip()
    return url.startswith("postgres://") or url.startswith("postgresql://")


def _adapt_sql(sql: str, postgres: bool) -> str:
    return sql.replace("?", "%s") if postgres else sql


class Database:
    """Uniform SQLite / PostgreSQL query wrapper."""

    def __init__(self) -> None:
        self.postgres = is_postgres()

    @contextmanager
    def connect(self) -> Iterator[Any]:
        if self.postgres:
            import psycopg
            from psycopg.rows import dict_row

            url = os.environ["DATABASE_URL"].strip()
            with psycopg.connect(url, row_factory=dict_row) as conn:
                yield conn
        else:
            db_path = os.environ.get("DB_PATH", SQLITE_PATH)
            os.makedirs(os.path.dirname(os.path.abspath(db_path)), exist_ok=True)
            conn = sqlite3.connect(db_path, check_same_thread=False)
            conn.row_factory = sqlite3.Row
            conn.execute("PRAGMA foreign_keys = ON")
            conn.execute("PRAGMA journal_mode = WAL")
            try:
                yield conn
                conn.commit()
            except Exception:
                conn.rollback()
                raise
            finally:
                conn.close()

    def fetchone(self, sql: str, params: tuple[Any, ...] = ()) -> dict[str, Any] | None:
        q = _adapt_sql(sql, self.postgres)
        with self.connect() as conn:
            row = conn.execute(q, params).fetchone()
            return dict(row) if row is not None else None

    def fetchall(self, sql: str, params: tuple[Any, ...] = ()) -> list[dict[str, Any]]:
        q = _adapt_sql(sql, self.postgres)
        with self.connect() as conn:
            return [dict(r) for r in conn.execute(q, params).fetchall()]

    def execute(self, sql: str, params: tuple[Any, ...] = ()) -> int:
        q = _adapt_sql(sql, self.postgres)
        with self.connect() as conn:
            return conn.execute(q, params).rowcount

    def insert_returning_id(self, sql: str, params: tuple[Any, ...] = ()) -> int:
        if self.postgres:
            q = _adapt_sql(f"{sql} RETURNING id", True)
            with self.connect() as conn:
                row = conn.execute(q, params).fetchone()
                return int(row["id"])
        with self.connect() as conn:
            cur = conn.execute(sql, params)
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
    """Create and migrate database tables for Relay Arcade."""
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
            password_hash TEXT NOT NULL,
            xp INTEGER NOT NULL DEFAULT 0,
            favorite_games TEXT NOT NULL DEFAULT 'Minecraft,Roblox,Valorant',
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
        CREATE TABLE IF NOT EXISTS squads (
            id {pk},
            owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            name TEXT NOT NULL,
            game_tag TEXT NOT NULL DEFAULT 'Minecraft',
            description TEXT NOT NULL DEFAULT '',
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
            game_tag TEXT NOT NULL DEFAULT 'Minecraft',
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
            created_at {ts}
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
    ]

    with db.connect() as conn:
        for stmt in statements:
            conn.execute(stmt)

        _ensure_column(conn, "users", "avatar_url", "TEXT NOT NULL DEFAULT ''")
        _ensure_column(conn, "users", "xp", "INTEGER NOT NULL DEFAULT 0")
        _ensure_column(conn, "users", "favorite_games", "TEXT NOT NULL DEFAULT 'Minecraft,Roblox,Valorant'")
        _ensure_column(conn, "posts", "image_url", "TEXT NOT NULL DEFAULT ''")
        _ensure_column(conn, "posts", "game_tag", "TEXT NOT NULL DEFAULT 'General'")

    # Seed default public game chat rooms if none exist
    existing_public = db.fetchone("SELECT id FROM conversations WHERE kind = 'public' LIMIT 1")
    if not existing_public:
        defaults = [
            ("General Hangout", "General", "public:general"),
            ("Minecraft Multiplayer", "Minecraft", "public:minecraft"),
            ("Roblox Squads", "Roblox", "public:roblox"),
            ("Valorant LFG", "Valorant", "public:valorant"),
            ("Mobile Gaming", "Mobile", "public:mobile"),
        ]
        for title, tag, dm_key in defaults:
            db.execute(
                "INSERT INTO conversations (kind, title, game_tag, dm_key) VALUES ('public', ?, ?, ?)",
                (title, tag, dm_key),
            )
