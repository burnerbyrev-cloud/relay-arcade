"""Database layer supporting SQLite (default) and PostgreSQL (via DATABASE_URL)."""

from contextlib import contextmanager
import os
import sqlite3
from typing import Any, Iterator

DATABASE_URL = os.environ.get("DATABASE_URL", "").strip()
SQLITE_PATH = os.environ.get("DB_PATH", os.path.join(os.path.dirname(__file__), "social.db"))


def is_postgres() -> bool:
    url = os.environ.get("DATABASE_URL", "").strip()
    return url.startswith("postgres://") or url.startswith("postgresql://")


def _adapt_sql(sql: str, postgres: bool) -> str:
    if not postgres:
        return sql
    # Translate positional '?' placeholders to psycopg '%s'.
    return sql.replace("?", "%s")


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
            cur = conn.execute(q, params)
            row = cur.fetchone()
            return dict(row) if row is not None else None

    def fetchall(self, sql: str, params: tuple[Any, ...] = ()) -> list[dict[str, Any]]:
        q = _adapt_sql(sql, self.postgres)
        with self.connect() as conn:
            cur = conn.execute(q, params)
            return [dict(r) for r in cur.fetchall()]

    def execute(self, sql: str, params: tuple[Any, ...] = ()) -> int:
        q = _adapt_sql(sql, self.postgres)
        with self.connect() as conn:
            cur = conn.execute(q, params)
            return cur.rowcount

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


def init_db() -> None:
    """Create database tables if they do not already exist."""
    pk = "SERIAL PRIMARY KEY" if db.postgres else "INTEGER PRIMARY KEY AUTOINCREMENT"
    ts = "TIMESTAMPTZ NOT NULL DEFAULT NOW()" if db.postgres else "TEXT NOT NULL DEFAULT (datetime('now'))"

    statements = [
        f"""
        CREATE TABLE IF NOT EXISTS users (
            id {pk},
            username TEXT NOT NULL UNIQUE,
            display_name TEXT NOT NULL,
            bio TEXT NOT NULL DEFAULT '',
            password_hash TEXT NOT NULL,
            created_at {ts}
        )
        """,
        f"""
        CREATE TABLE IF NOT EXISTS posts (
            id {pk},
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            content TEXT NOT NULL,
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
        CREATE TABLE IF NOT EXISTS chat_messages (
            id {pk},
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            content TEXT NOT NULL,
            created_at {ts}
        )
        """,
    ]

    with db.connect() as conn:
        for stmt in statements:
            conn.execute(stmt)
