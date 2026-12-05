"""Unit tests for security, S3 magic-byte/SigV4 validation, and Relay Arcade database layers."""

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


class S3Tests(unittest.TestCase):
    def test_detect_image_type_magic_bytes(self) -> None:
        self.assertEqual(s3.detect_image_type(b"\xff\xd8\xff\xe0abc"), ("image/jpeg", "jpg"))
        self.assertEqual(s3.detect_image_type(b"\x89PNG\r\n\x1a\nabc"), ("image/png", "png"))
        self.assertEqual(s3.detect_image_type(b"GIF89a..."), ("image/gif", "gif"))
        self.assertEqual(s3.detect_image_type(b"RIFF1234WEBP..."), ("image/webp", "webp"))
        self.assertIsNone(s3.detect_image_type(b"<script>alert(1)</script>"))

    def test_sigv4_headers_format(self) -> None:
        os.environ["AWS_ENDPOINT_URL_S3"] = "https://example.storage.neon.tech"
        os.environ["AWS_ACCESS_KEY_ID"] = "nak_test"
        os.environ["AWS_SECRET_ACCESS_KEY"] = "nsk_test"
        os.environ["AWS_REGION"] = "us-east-2"
        url, headers = s3._sigv4_headers("PUT", "media/abc 1.png", b"123", "image/png")
        self.assertEqual(url, "https://example.storage.neon.tech/uploads/media/abc%201.png")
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
        db_mod.db.shutdown()
        self.tmpdir.cleanup()

    def test_no_fake_seeded_rooms_and_batch_ops(self) -> None:
        public_rooms = db_mod.db.fetchall("SELECT id FROM conversations WHERE kind = 'public'")
        self.assertEqual(len(public_rooms), 0)

        with db_mod.db.connect() as conn:
            u1 = db_mod.db.insert_returning_id(
                "INSERT INTO users (username, display_name, bio, password_hash) VALUES (?, ?, ?, ?)",
                ("alice", "Alice", "", hash_password("password123")),
                conn=conn,
            )
            u2 = db_mod.db.insert_returning_id(
                "INSERT INTO users (username, display_name, bio, password_hash) VALUES (?, ?, ?, ?)",
                ("bob", "Bob", "", hash_password("password123")),
                conn=conn,
            )
            pid = db_mod.db.insert_returning_id(
                "INSERT INTO posts (user_id, content, game_tag) VALUES (?, ?, ?)",
                (u1, "Hello world", "General"),
                conn=conn,
            )
            db_mod.db.execute("INSERT INTO bookmarks (user_id, post_id) VALUES (?, ?)", (u2, pid), conn=conn)
            db_mod.db.execute("INSERT INTO blocks (blocker_id, blocked_id) VALUES (?, ?)", (u2, u1), conn=conn)
            cid = db_mod.db.insert_returning_id(
                "INSERT INTO conversations (kind, title, game_tag, dm_key, created_by) VALUES ('dm', ?, 'Direct', ?, ?)",
                ("Bob", f"dm:{u1}:{u2}", u1),
                conn=conn,
            )
            m1 = db_mod.db.insert_returning_id(
                "INSERT INTO messages (conversation_id, user_id, content) VALUES (?, ?, ?)",
                (cid, u1, "First"),
                conn=conn,
            )
            m2 = db_mod.db.insert_returning_id(
                "INSERT INTO messages (conversation_id, user_id, content, reply_to_id) VALUES (?, ?, ?, ?)",
                (cid, u2, "Reply", m1),
                conn=conn,
            )
            self.assertGreater(m2, m1)


if __name__ == "__main__":
    unittest.main()
