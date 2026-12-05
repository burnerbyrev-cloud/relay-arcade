//! Async AWS SigV4 client and magic-byte image validation for Neon Object Storage.

use chrono::Utc;
use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256};

type HmacSha256 = Hmac<Sha256>;

#[derive(Clone)]
pub struct S3Config {
    pub endpoint: String,
    pub host: String,
    pub access_key: String,
    pub secret_key: String,
    pub region: String,
    pub bucket: String,
    pub client: reqwest::Client,
}

impl S3Config {
    pub fn from_env() -> Option<Self> {
        let endpoint = std::env::var("AWS_ENDPOINT_URL_S3").ok()?.trim().trim_end_matches('/').to_string();
        let access_key = std::env::var("AWS_ACCESS_KEY_ID").ok()?.trim().to_string();
        let secret_key = std::env::var("AWS_SECRET_ACCESS_KEY").ok()?.trim().to_string();
        if endpoint.is_empty() || access_key.is_empty() || secret_key.is_empty() {
            return None;
        }
        let region = std::env::var("AWS_REGION").unwrap_or_else(|_| "us-east-2".to_string()).trim().to_string();
        let bucket = std::env::var("S3_BUCKET").unwrap_or_else(|_| "uploads".to_string()).trim().to_string();
        let host = endpoint
            .split("://")
            .nth(1)
            .unwrap_or(&endpoint)
            .split('/')
            .next()
            .unwrap_or("")
            .to_string();
        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(20))
            .build()
            .ok()?;

        Some(Self {
            endpoint,
            host,
            access_key,
            secret_key,
            region: if region.is_empty() { "us-east-2".to_string() } else { region },
            bucket: if bucket.is_empty() { "uploads".to_string() } else { bucket },
            client,
        })
    }

    pub fn signed_request(&self, method: &str, key_path: &str, payload: &[u8], content_type: Option<&str>) -> (String, Vec<(&'static str, String)>) {
        let encoded_key = percent_encode_key(key_path.trim_start_matches('/'));
        let canonical_uri = format!("/{}/{}", self.bucket, encoded_key);
        let url = format!("{}{}", self.endpoint, canonical_uri);

        let now = Utc::now();
        let amz_date = now.format("%Y%m%dT%H%M%SZ").to_string();
        let date_stamp = now.format("%Y%m%d").to_string();
        let payload_hash = hex::encode(Sha256::digest(payload));

        let mut canonical_headers = String::new();
        let mut signed_headers = String::new();
        if let Some(ct) = content_type {
            canonical_headers.push_str(&format!("content-type:{ct}\n"));
            signed_headers.push_str("content-type;");
        }
        canonical_headers.push_str(&format!("host:{}\nx-amz-content-sha256:{payload_hash}\nx-amz-date:{amz_date}\n", self.host));
        signed_headers.push_str("host;x-amz-content-sha256;x-amz-date");

        let canonical_req = format!("{method}\n{canonical_uri}\n\n{canonical_headers}\n{signed_headers}\n{payload_hash}");
        let req_hash = hex::encode(Sha256::digest(canonical_req.as_bytes()));
        let scope = format!("{date_stamp}/{}/s3/aws4_request", self.region);
        let string_to_sign = format!("AWS4-HMAC-SHA256\n{amz_date}\n{scope}\n{req_hash}");

        let k_date = hmac_sha256(format!("AWS4{}", self.secret_key).as_bytes(), date_stamp.as_bytes());
        let k_region = hmac_sha256(&k_date, self.region.as_bytes());
        let k_service = hmac_sha256(&k_region, b"s3");
        let k_signing = hmac_sha256(&k_service, b"aws4_request");
        let signature = hex::encode(hmac_sha256(&k_signing, string_to_sign.as_bytes()));

        let auth = format!(
            "AWS4-HMAC-SHA256 Credential={}/{scope}, SignedHeaders={signed_headers}, Signature={signature}",
            self.access_key
        );

        let mut headers = vec![
            ("Authorization", auth),
            ("x-amz-date", amz_date),
            ("x-amz-content-sha256", payload_hash),
        ];
        if let Some(ct) = content_type {
            headers.push(("Content-Type", ct.to_string()));
        }
        (url, headers)
    }

    pub async fn put_object(&self, key_path: &str, data: Vec<u8>, content_type: &str) -> Result<(), String> {
        let (url, hdrs) = self.signed_request("PUT", key_path, &data, Some(content_type));
        let mut req = self.client.put(&url).body(data);
        for (k, v) in hdrs {
            req = req.header(k, v);
        }
        let resp = req.send().await.map_err(|e| format!("S3 put error: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!("S3 upload failed: HTTP {}", resp.status()));
        }
        Ok(())
    }

    pub async fn get_object(&self, key_path: &str) -> Result<(Vec<u8>, String), String> {
        let (url, hdrs) = self.signed_request("GET", key_path, b"", None);
        let mut req = self.client.get(&url);
        for (k, v) in hdrs {
            req = req.header(k, v);
        }
        let resp = req.send().await.map_err(|e| format!("S3 get error: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!("Media not found: HTTP {}", resp.status()));
        }
        let ctype = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("application/octet-stream")
            .to_string();
        let bytes = resp.bytes().await.map_err(|e| format!("S3 read error: {e}"))?.to_vec();
        Ok((bytes, ctype))
    }
}

pub fn detect_image_type(data: &[u8]) -> Option<(&'static str, &'static str)> {
    if data.starts_with(&[0xff, 0xd8, 0xff]) {
        return Some(("image/jpeg", "jpg"));
    }
    if data.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Some(("image/png", "png"));
    }
    if data.starts_with(b"GIF87a") || data.starts_with(b"GIF89a") {
        return Some(("image/gif", "gif"));
    }
    if data.len() >= 12 && &data[..4] == b"RIFF" && &data[8..12] == b"WEBP" {
        return Some(("image/webp", "webp"));
    }
    None
}

fn hmac_sha256(key: &[u8], msg: &[u8]) -> Vec<u8> {
    let mut mac = HmacSha256::new_from_slice(key).expect("HMAC key valid");
    mac.update(msg);
    mac.finalize().into_bytes().to_vec()
}

fn percent_encode_key(key: &str) -> String {
    let mut out = String::with_capacity(key.len());
    for &b in key.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'/' | b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{:02X}", b));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn magic_byte_detection() {
        assert_eq!(detect_image_type(b"\xff\xd8\xff\xe0abc"), Some(("image/jpeg", "jpg")));
        assert_eq!(detect_image_type(b"\x89PNG\r\n\x1a\nxxxx"), Some(("image/png", "png")));
        assert_eq!(detect_image_type(b"GIF89adata"), Some(("image/gif", "gif")));
        assert_eq!(detect_image_type(b"RIFF1234WEBPVP8 "), Some(("image/webp", "webp")));
        assert_eq!(detect_image_type(b"<svg></svg>"), None);
    }

    #[test]
    fn sigv4_signs_path_style_url() {
        let cfg = S3Config {
            endpoint: "https://storage.example.com".to_string(),
            host: "storage.example.com".to_string(),
            access_key: "AKIA_TEST".to_string(),
            secret_key: "SECRET_TEST".to_string(),
            region: "us-east-2".to_string(),
            bucket: "uploads".to_string(),
            client: reqwest::Client::new(),
        };
        let (url, hdrs) = cfg.signed_request("PUT", "media/test pic.jpg", b"abc", Some("image/jpeg"));
        assert_eq!(url, "https://storage.example.com/uploads/media/test%20pic.jpg");
        let auth = &hdrs.iter().find(|(k, _)| *k == "Authorization").unwrap().1;
        assert!(auth.contains("SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date"));
    }
}
