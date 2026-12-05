"""Minimal AWS SigV4 client and magic-byte image validation for Neon Object Storage."""

import datetime
import hashlib
import hmac
import os
import urllib.parse
import urllib.request

BUCKET = os.environ.get("S3_BUCKET", "uploads")


def s3_configured() -> bool:
    return all(
        os.environ.get(k, "").strip()
        for k in ("AWS_ENDPOINT_URL_S3", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY")
    )


def detect_image_type(data: bytes) -> tuple[str, str] | None:
    """Verify image signature from magic bytes and return (content_type, ext)."""
    if data.startswith(b"\xff\xd8\xff"):
        return ("image/jpeg", "jpg")
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return ("image/png", "png")
    if data.startswith((b"GIF87a", b"GIF89a")):
        return ("image/gif", "gif")
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return ("image/webp", "webp")
    return None


def _sign(key: bytes, msg: str) -> bytes:
    return hmac.new(key, msg.encode("utf-8"), hashlib.sha256).digest()


def _sigv4_headers(method: str, key_path: str, payload: bytes, content_type: str = "") -> tuple[str, dict[str, str]]:
    endpoint = os.environ["AWS_ENDPOINT_URL_S3"].strip().rstrip("/")
    access_key = os.environ["AWS_ACCESS_KEY_ID"].strip()
    secret_key = os.environ["AWS_SECRET_ACCESS_KEY"].strip()
    region = os.environ.get("AWS_REGION", "us-east-2").strip() or "us-east-2"

    parsed = urllib.parse.urlparse(endpoint)
    host = parsed.netloc
    encoded_key = urllib.parse.quote(key_path.lstrip("/"), safe="/-_.~")
    canonical_uri = f"/{BUCKET}/{encoded_key}"
    url = f"{endpoint}{canonical_uri}"

    now = datetime.datetime.now(datetime.timezone.utc)
    amz_date = now.strftime("%Y%m%dT%H%M%SZ")
    date_stamp = now.strftime("%Y%m%d")
    payload_hash = hashlib.sha256(payload).hexdigest()

    headers_map = {
        "host": host,
        "x-amz-content-sha256": payload_hash,
        "x-amz-date": amz_date,
    }
    if content_type:
        headers_map["content-type"] = content_type

    signed_names = sorted(headers_map.keys())
    canonical_headers = "".join(f"{k}:{headers_map[k]}\n" for k in signed_names)
    signed_headers = ";".join(signed_names)

    canonical_req = "\n".join([
        method,
        canonical_uri,
        "",
        canonical_headers,
        signed_headers,
        payload_hash,
    ])
    scope = f"{date_stamp}/{region}/s3/aws4_request"
    string_to_sign = "\n".join([
        "AWS4-HMAC-SHA256",
        amz_date,
        scope,
        hashlib.sha256(canonical_req.encode("utf-8")).hexdigest(),
    ])

    k_date = _sign(f"AWS4{secret_key}".encode("utf-8"), date_stamp)
    k_region = _sign(k_date, region)
    k_service = _sign(k_region, "s3")
    k_signing = _sign(k_service, "aws4_request")
    signature = hmac.new(k_signing, string_to_sign.encode("utf-8"), hashlib.sha256).hexdigest()

    auth = (
        f"AWS4-HMAC-SHA256 Credential={access_key}/{scope}, "
        f"SignedHeaders={signed_headers}, Signature={signature}"
    )

    out_headers = {
        "Authorization": auth,
        "x-amz-date": amz_date,
        "x-amz-content-sha256": payload_hash,
    }
    if content_type:
        out_headers["Content-Type"] = content_type
    return url, out_headers


def put_object(key_path: str, data: bytes, content_type: str) -> None:
    url, headers = _sigv4_headers("PUT", key_path, data, content_type)
    req = urllib.request.Request(url, data=data, method="PUT", headers=headers)
    with urllib.request.urlopen(req, timeout=20) as resp:
        if resp.status not in (200, 201, 204):
            raise RuntimeError(f"S3 upload failed: HTTP {resp.status}")


def get_object(key_path: str) -> tuple[bytes, str]:
    url, headers = _sigv4_headers("GET", key_path, b"")
    req = urllib.request.Request(url, method="GET", headers=headers)
    with urllib.request.urlopen(req, timeout=20) as resp:
        ctype = resp.headers.get("Content-Type", "application/octet-stream")
        return resp.read(), ctype
