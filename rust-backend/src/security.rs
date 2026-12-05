//! Password hashing (PBKDF2-HMAC-SHA256) and HMAC-SHA256 bearer tokens
//! byte-for-byte compatible with the existing Python `security.py` format.

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use hmac::{Hmac, Mac};
use pbkdf2::pbkdf2_hmac;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::Sha256;

type HmacSha256 = Hmac<Sha256>;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TokenClaims {
    pub uid: i32,
    pub sub: String,
    pub exp: i64,
}

pub fn load_auth_secret() -> Vec<u8> {
    let raw = std::env::var("AUTH_SECRET").unwrap_or_default();
    let trimmed = raw.trim();
    if !trimmed.is_empty() {
        return trimmed.as_bytes().to_vec();
    }
    let mut ephemeral = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut ephemeral);
    hex::encode(ephemeral).into_bytes()
}

pub fn hash_password(password: &str) -> String {
    let mut salt_raw = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut salt_raw);
    let salt = hex::encode(salt_raw);
    let mut dk = [0u8; 32];
    pbkdf2_hmac::<Sha256>(password.as_bytes(), salt.as_bytes(), 200_000, &mut dk);
    format!("pbkdf2_sha256$200000${salt}${}", hex::encode(dk))
}

pub fn verify_password(password: &str, stored_hash: &str) -> bool {
    let parts: Vec<&str> = stored_hash.splitn(4, '$').collect();
    if parts.len() != 4 || parts[0] != "pbkdf2_sha256" {
        return false;
    }
    let Ok(iters) = parts[1].parse::<u32>() else { return false };
    if iters == 0 || iters > 2_000_000 {
        return false;
    }
    let salt = parts[2];
    let Ok(expected) = hex::decode(parts[3]) else { return false };
    if expected.len() != 32 {
        return false;
    }
    let mut dk = [0u8; 32];
    pbkdf2_hmac::<Sha256>(password.as_bytes(), salt.as_bytes(), iters, &mut dk);
    constant_time_eq(&dk, &expected)
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub fn create_token(uid: i32, username: &str, secret: &[u8], ttl_secs: i64) -> String {
    let now = chrono::Utc::now().timestamp();
    let claims = TokenClaims {
        uid,
        sub: username.to_string(),
        exp: now + ttl_secs,
    };
    let payload_json = serde_json::to_string(&claims).unwrap_or_default();
    let body = URL_SAFE_NO_PAD.encode(payload_json.as_bytes());
    let mut mac = HmacSha256::new_from_slice(secret).expect("HMAC accepts any key size");
    mac.update(body.as_bytes());
    let sig = URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes());
    format!("{body}.{sig}")
}

pub fn verify_token(token: &str, secret: &[u8]) -> Option<TokenClaims> {
    let (body, sig_b64) = token.split_once('.')?;
    let sig = URL_SAFE_NO_PAD.decode(sig_b64).ok()?;
    let mut mac = HmacSha256::new_from_slice(secret).ok()?;
    mac.update(body.as_bytes());
    mac.verify_slice(&sig).ok()?;
    let raw = URL_SAFE_NO_PAD.decode(body).ok()?;
    let claims: TokenClaims = serde_json::from_slice(&raw).ok()?;
    if claims.exp < chrono::Utc::now().timestamp() {
        return None;
    }
    Some(claims)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn password_hash_and_verify_roundtrip() {
        let h = hash_password("ArcadePass!23");
        assert!(h.starts_with("pbkdf2_sha256$200000$"));
        assert!(verify_password("ArcadePass!23", &h));
        assert!(!verify_password("WrongPass", &h));
        assert!(!verify_password("x", "invalid$hash"));
    }

    #[test]
    fn token_roundtrip_and_expiry() {
        let secret = b"unit-test-secret";
        let tok = create_token(42, "trex", secret, 3600);
        let claims = verify_token(&tok, secret).expect("valid token");
        assert_eq!(claims.uid, 42);
        assert_eq!(claims.sub, "trex");
        assert!(verify_token(&tok, b"wrong").is_none());

        let expired = create_token(42, "trex", secret, -10);
        assert!(verify_token(&expired, secret).is_none());
    }

    #[test]
    fn python_backend_fixture_compatibility() {
        let py_hash = "pbkdf2_sha256$200000$8e5081d5283515320b44f23e6aa1e82f$c37afede1ba0fca469a0df214aa8c6227341770de73510ecc13d2c2092ad8123";
        assert!(verify_password("MyGamePass99", py_hash));
        assert!(!verify_password("WrongPass", py_hash));

        let py_tok = "eyJ1aWQiOjcsInN1YiI6ImFyY2FkZXBsYXllciIsImV4cCI6MTg5NjQ4MzcxMX0.mIXqLnCRGasPxIkrTPKZtmkjQSqSZ0-hVYEm5U1__Nc";
        let claims = verify_token(py_tok, b"compat-secret-123").expect("Python token must verify in Rust");
        assert_eq!(claims.uid, 7);
        assert_eq!(claims.sub, "arcadeplayer");
    }
}
