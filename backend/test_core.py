"""Unit tests for security, S3 SigV4 signing, and Relay Arcade database layers."""

import os
import tempfile
import unittest

from db import Database, init_db
import db as db_mod
import s3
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
        self.assertIsNone(verify_token(tok + "x"))
        self.assertIsNone(verify_token(create_token(42, "alice", ttl_seconds=-10)))


class S3SigV4Tests(unittest.TestCase):
    def test_sigv4_headers_format(self) -> None:
        os.environ["AWS_ENDPOINT_URL_S3"] = "https://example.storage.neon.tech"
        os.environ["AWS_ACCESS_KEY_ID"] = "nak_test"
        os.environ["AWS_SECRET_ACCESS_KEY"] = "nsk_test"
        os.environ["AWS_REGION"] = "us-east-2"
        url, headers = s3._sigv4_headers("PUT", "media/abc.png", b"123", "image/png")
        self.assertEqual(url, "https://example.storage.neon.tech/uploads/media/abc.png")
        self.assertTrue(headers["Authorization"].startswith("AWS4-HMAC-SHA256 "))
        self.assertIn("x-amz-date", headers)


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

    def test_dm_rooms_notifications_and_public_seed(self) -> None:
        public_rooms = db_mod.db.fetchall("SELECT id, title FROM conversations WHERE kind = 'public'")
        self.assertGreaterEqual(len(public_rooms), 5)

        u1 = db_mod.db.insert_returning_id(
            "INSERT INTO users (username, display_name, bio, password_hash) VALUES (?, ?, ?, ?)",
            ("alice", "Alice", "", hash_password("password123")),
        )
        u2 = db_mod.db.insert_returning_id(
            "INSERT INTO users (username, display_name, bio, password_hash) VALUES (?, ?, ?, ?)",
            ("bob", "Bob", "", hash_password("password123")),
        )
        cid = db_mod.db.insert_returning_id(
            "INSERT INTO conversations (kind, title, game_tag, dm_key, created_by) VALUES ('dm', ?, 'Direct', ?, ?)",
            ("Bob", f"dm:{u1}:{u2}", u1),
        )
        db_mod.db.execute("INSERT INTO conversation_members (conversation_id, user_id) VALUES (?, ?)", (cid, u1))
        db_mod.db.execute("INSERT INTO conversation_members (conversation_id, user_id) VALUES (?, ?)", (cid, u2))
        mid = db_mod.db.insert_returning_id(
            "INSERT INTO messages (conversation_id, user_id, content) VALUES (?, ?, ?)",
            (cid, u1, "Hey Bob!"),
        )
        nid = db_mod.db.insert_returning_id(
            "INSERT INTO notifications (user_id, actor_id, kind, text, ref_id) VALUES (?, ?, 'dm', 'New DM', ?)",
            (u2, u1, cid),
        )
        self.assertGreater(mid, 0)
        self.assertGreater(nid, 0)


if __name__ == "__main__":
    unittest.main()
