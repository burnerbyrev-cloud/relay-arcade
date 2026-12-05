//! Shared application state, helpers, extractors, and serializable domain DTOs.

use std::path::PathBuf;
use std::sync::Arc;

use axum::{
    async_trait,
    extract::FromRequestParts,
    http::{header::AUTHORIZATION, request::Parts},
};
use chrono::{DateTime, Utc};
use serde::Serialize;
use serde_json::{json, Value};
use sqlx::{PgPool, Postgres, Row, Transaction};

use crate::error::AppError;
use crate::s3::S3Config;
use crate::security::verify_token;
use crate::ws::WsManager;

#[derive(Clone)]
pub struct AppState {
    pub pool: PgPool,
    pub ws: WsManager,
    pub s3: Option<S3Config>,
    pub auth_secret: Arc<Vec<u8>>,
    pub static_dir: PathBuf,
}

#[derive(Debug, Clone, Serialize)]
pub struct UserPublic {
    pub id: i32,
    pub username: String,
    pub display_name: String,
    pub bio: String,
    pub avatar_url: String,
    pub status_text: String,
    pub xp: i32,
    pub level: i32,
    pub xp_progress: i32,
    pub favorite_games: String,
    pub created_at: String,
}

#[derive(Debug, Clone)]
pub struct AuthUser(pub UserPublic);

#[derive(Debug, Clone)]
pub struct OptionalUser(pub Option<UserPublic>);

pub fn compute_level(xp: i32) -> (i32, i32) {
    let clamped = xp.max(0);
    (1 + clamped / 100, clamped % 100)
}

pub fn valid_username(u: &str) -> bool {
    let len = u.len();
    (3..=24).contains(&len) && u.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

pub fn safe_media_url(url: &str) -> Result<String, AppError> {
    let val = url.trim();
    if val.is_empty() {
        return Ok(String::new());
    }
    if val.chars().any(|c| matches!(c, '"' | '\'' | '<' | '>' | ' ' | '\n' | '\r')) {
        return Err(AppError::bad_request("Invalid media URL."));
    }
    if val.starts_with("/api/media/") || val.starts_with("https://") || val.starts_with("http://") {
        return Ok(val.to_string());
    }
    Err(AppError::bad_request("Unsupported media URL scheme."))
}

pub fn serialize_user_row(row: &sqlx::postgres::PgRow) -> Result<UserPublic, sqlx::Error> {
    let xp: i32 = row.try_get("xp")?;
    let (level, xp_progress) = compute_level(xp);
    let created: DateTime<Utc> = row.try_get("created_at")?;
    Ok(UserPublic {
        id: row.try_get("id")?,
        username: row.try_get("username")?,
        display_name: row.try_get("display_name")?,
        bio: row.try_get("bio")?,
        avatar_url: row.try_get("avatar_url")?,
        status_text: row.try_get("status_text")?,
        xp,
        level,
        xp_progress,
        favorite_games: row.try_get("favorite_games")?,
        created_at: created.to_rfc3339(),
    })
}

pub fn serialize_post_row(row: &sqlx::postgres::PgRow) -> Result<Value, sqlx::Error> {
    let xp: i32 = row.try_get("xp")?;
    let (level, _) = compute_level(xp);
    let created: DateTime<Utc> = row.try_get("created_at")?;
    let like_count: i64 = row.try_get("like_count")?;
    let comment_count: i64 = row.try_get("comment_count")?;
    let liked_by_me: bool = row.try_get("liked_by_me")?;
    let bookmarked_by_me: bool = row.try_get("bookmarked_by_me")?;
    Ok(json!({
        "id": row.try_get::<i32, _>("id")?,
        "content": row.try_get::<String, _>("content")?,
        "image_url": row.try_get::<String, _>("image_url")?,
        "game_tag": row.try_get::<String, _>("game_tag")?,
        "edited_at": row.try_get::<String, _>("edited_at")?,
        "created_at": created.to_rfc3339(),
        "author": {
            "id": row.try_get::<i32, _>("user_id")?,
            "username": row.try_get::<String, _>("username")?,
            "display_name": row.try_get::<String, _>("display_name")?,
            "avatar_url": row.try_get::<String, _>("avatar_url")?,
            "level": level,
        },
        "like_count": like_count,
        "comment_count": comment_count,
        "liked_by_me": liked_by_me,
        "bookmarked_by_me": bookmarked_by_me,
    }))
}

pub async fn award_xp_tx(tx: &mut Transaction<'_, Postgres>, user_id: i32, delta: i32) -> Result<(), sqlx::Error> {
    if delta != 0 {
        sqlx::query("UPDATE users SET xp = GREATEST(0, xp + $1) WHERE id = $2")
            .bind(delta)
            .bind(user_id)
            .execute(&mut **tx)
            .await?;
    }
    Ok(())
}

#[derive(Debug, Clone)]
pub struct PendingNotif {
    pub user_id: i32,
    pub id: i32,
    pub kind: String,
    pub text: String,
    pub ref_id: i32,
    pub actor_username: String,
}

pub async fn insert_notif_tx(
    tx: &mut Transaction<'_, Postgres>,
    user_id: i32,
    actor_id: i32,
    kind: &str,
    text: &str,
    ref_id: i32,
    actor_username: &str,
) -> Result<Option<PendingNotif>, sqlx::Error> {
    if user_id == actor_id {
        return Ok(None);
    }
    let nid: i32 = sqlx::query_scalar(
        "INSERT INTO notifications (user_id, actor_id, kind, text, ref_id) VALUES ($1, $2, $3, $4, $5) RETURNING id",
    )
    .bind(user_id)
    .bind(actor_id)
    .bind(kind)
    .bind(text)
    .bind(ref_id)
    .fetch_one(&mut **tx)
    .await?;

    Ok(Some(PendingNotif {
        user_id,
        id: nid,
        kind: kind.to_string(),
        text: text.to_string(),
        ref_id,
        actor_username: actor_username.to_string(),
    }))
}

pub async fn push_notification(ws: &WsManager, notif: Option<PendingNotif>) {
    if let Some(n) = notif {
        ws.send_to_users(
            &[n.user_id],
            "notification",
            json!({
                "id": n.id,
                "kind": n.kind,
                "text": n.text,
                "ref_id": n.ref_id,
                "actor_username": n.actor_username,
            }),
        )
        .await;
    }
}

pub async fn fetch_user_by_id(pool: &PgPool, uid: i32) -> Option<UserPublic> {
    let row = sqlx::query(
        "SELECT id, username, display_name, bio, avatar_url, status_text, xp, favorite_games, created_at FROM users WHERE id = $1",
    )
    .bind(uid)
    .fetch_optional(pool)
    .await
    .ok()??;
    serialize_user_row(&row).ok()
}

fn extract_bearer(parts: &Parts) -> Option<&str> {
    let hdr = parts.headers.get(AUTHORIZATION)?.to_str().ok()?;
    let (scheme, tok) = hdr.split_once(' ')?;
    if scheme.eq_ignore_ascii_case("bearer") {
        let t = tok.trim();
        if !t.is_empty() {
            return Some(t);
        }
    }
    None
}

#[async_trait]
impl FromRequestParts<AppState> for OptionalUser {
    type Rejection = AppError;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, Self::Rejection> {
        let Some(tok) = extract_bearer(parts) else {
            return Ok(OptionalUser(None));
        };
        let Some(claims) = verify_token(tok, &state.auth_secret) else {
            return Ok(OptionalUser(None));
        };
        Ok(OptionalUser(fetch_user_by_id(&state.pool, claims.uid).await))
    }
}

#[async_trait]
impl FromRequestParts<AppState> for AuthUser {
    type Rejection = AppError;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, Self::Rejection> {
        let OptionalUser(maybe) = OptionalUser::from_request_parts(parts, state).await?;
        match maybe {
            Some(u) => Ok(AuthUser(u)),
            None => Err(AppError::unauthorized("Sign in required")),
        }
    }
}
