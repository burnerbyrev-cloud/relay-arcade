"""Unit tests for security and SQLite database layers."""

import os
import tempfile
import unittest

from db import Database, init_db
import db as db_mod
from security import create_token, hash_password, verify_password, verify_token


class SecurityTests(unittest.TestCase):
    def test_password_hash_and_verify(self) -> None:
        hashed = hash_password("s3cr3tPass!")
        self.assertTrue(verify_password("s3cr3tPass!", hashed))
        self.assertFalse(verify_password("wrong", hashed))
        self.assertFalse(verify_password("s3cr3tPass!", "malformed"))

    def test_token_roundtrip_and_expiry(self) -> None:
        tok = create_token(42, "alice", ttl_seconds=60)
        claims = verify_token(tok)
        self.assertIsNotNone(claims)
        assert claims is not None
        self.assertEqual(claims["uid"], 42)
        self.assertEqual(claims["sub"], "alice")

        # Tampered token must fail
        self.assertIsNone(verify_token(tok + "x"))
        # Expired token must fail
        expired = create_token(42, "alice", ttl_seconds=-10)
        self.assertIsNone(verify_token(expired))


class DatabaseTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmpdir = tempfile.TemporaryDirectory()
        self.db_file = os.path.join(self.tmpdir.name, "test.db")
        os.environ["DB_PATH"] = self.db_file
        os.environ.pop("DATABASE_URL", None)
        db_mod.db = Database()
        init_db()

    def tearDown(self) -> None:
        self.tmpdir.cleanup()

    def test_users_posts_likes_comments_chat(self) -> None:
        uid = db_mod.db.insert_returning_id(
            "INSERT INTO users (username, display_name, bio, password_hash) VALUES (?, ?, ?, ?)",
            ("alice", "Alice", "hello", hash_password("password123")),
        )
        pid = db_mod.db.insert_returning_id(
            "INSERT INTO posts (user_id, content) VALUES (?, ?)",
            (uid, "First post!"),
        )
        db_mod.db.execute("INSERT INTO likes (user_id, post_id) VALUES (?, ?)", (uid, pid))
        cid = db_mod.db.insert_returning_id(
            "INSERT INTO comments (post_id, user_id, content) VALUES (?, ?, ?)",
            (pid, uid, "Nice post"),
        )
        mid = db_mod.db.insert_returning_id(
            "INSERT INTO chat_messages (user_id, content) VALUES (?, ?)",
            (uid, "Hi chat"),
        )
        self.assertGreater(cid, 0)
        self.assertGreater(mid, 0)
        post = db_mod.db.fetchone("SELECT content FROM posts WHERE id = ?", (pid,))
        self.assertEqual(post["content"], "First post!")


if __name__ == "__main__":
    unittest.main()
