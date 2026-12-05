"""Password hashing and HMAC-SHA256 bearer token utilities."""

import base64
import hashlib
import hmac
import json
import os
import secrets
import time
from typing import Any

_EPHEMERAL_SECRET = secrets.token_hex(32)


def _get_secret() -> bytes:
    secret = os.environ.get("AUTH_SECRET", "").strip()
    if not secret:
        # Development fallback only; Render sets AUTH_SECRET via render.yaml.
        secret = _EPHEMERAL_SECRET
    return secret.encode("utf-8")


def hash_password(password: str) -> str:
    """Hash a plaintext password using PBKDF2-HMAC-SHA256 with a random salt."""
    salt = secrets.token_hex(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt.encode("utf-8"), 200_000)
    return f"pbkdf2_sha256$200000${salt}${dk.hex()}"


def verify_password(password: str, stored_hash: str) -> bool:
    """Verify a plaintext password against a stored PBKDF2 hash in constant time."""
    try:
        scheme, iters_s, salt, expected_hex = stored_hash.split("$", 3)
        if scheme != "pbkdf2_sha256":
            return False
        dk = hashlib.pbkdf2_hmac(
            "sha256",
            password.encode("utf-8"),
            salt.encode("utf-8"),
            int(iters_s),
        )
        return hmac.compare_digest(dk.hex(), expected_hex)
    except (ValueError, TypeError):
        return False


def _b64u_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64u_decode(text: str) -> bytes:
    padding = "=" * (-len(text) % 4)
    return base64.urlsafe_b64decode(text + padding)


def create_token(user_id: int, username: str, ttl_seconds: int = 7 * 86400) -> str:
    """Create a signed HMAC-SHA256 bearer token."""
    payload = {
        "uid": user_id,
        "sub": username,
        "exp": int(time.time()) + ttl_seconds,
    }
    body = _b64u_encode(json.dumps(payload, separators=(",", ":")).encode("utf-8"))
    sig = hmac.new(_get_secret(), body.encode("ascii"), hashlib.sha256).digest()
    return f"{body}.{_b64u_encode(sig)}"


def verify_token(token: str) -> dict[str, Any] | None:
    """Validate signature and expiration of a bearer token."""
    if not token or "." not in token:
        return None
    try:
        body, sig_b64 = token.split(".", 1)
        expected_sig = hmac.new(_get_secret(), body.encode("ascii"), hashlib.sha256).digest()
        provided_sig = _b64u_decode(sig_b64)
        if not hmac.compare_digest(expected_sig, provided_sig):
            return None
        payload = json.loads(_b64u_decode(body).decode("utf-8"))
        if int(payload.get("exp", 0)) < int(time.time()):
            return None
        return payload
    except Exception:
        return None
