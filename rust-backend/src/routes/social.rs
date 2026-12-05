//! Squads, WebRTC streams/RTC-config, unified search, reports, notifications, and Neon S3 media routes.

use axum::{
    extract::{Multipart, Path, Query, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::{PgPool, Row};
use uuid::Uuid;

use crate::error::AppError;
use crate::s3::detect_image_type;
use crate::state::{safe_media_url, serialize_post_row, serialize_user_row, award_xp_tx, AppState, AuthUser, OptionalUser};
use crate::ws::WsManager;

const MAX_UPLOAD_BYTES: usize = 4 * 1024 * 1024;

#[derive(Deserialize)]
pub struct SquadListQ {
    pub q: Option<String>,
    pub game: Option<String>,
}

#[derive(Deserialize)]
pub struct CreateSquadReq {
    pub name: String,
    #[serde(default = "default_game")]
    pub game_tag: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub lobby_info: String,
    pub max_members: Option<i32>,
}

#[derive(Deserialize)]
pub struct UpdateSquadReq {
    pub description: Option<String>,
    pub lobby_info: Option<String>,
}

#[derive(Deserialize)]
pub struct StreamListQ {
    pub q: Option<String>,
    pub game: Option<String>,
}

#[derive(Deserialize)]
pub struct CreateStreamReq {
    pub title: String,
    #[serde(default = "default_game")]
    pub game_tag: String,
    #[serde(default = "default_camera")]
    pub mode: String,
    #[serde(default)]
    pub thumbnail_url: String,
}

#[derive(Deserialize)]
pub struct UpdateStreamReq {
    pub title: Option<String>,
    pub thumbnail_url: Option<String>,
}

#[derive(Deserialize)]
pub struct SearchQ {
    #[serde(default)]
    pub q: String,
}

#[derive(Deserialize)]
pub struct ReportReq {
    pub target_type: String,
    pub target_id: i32,
    #[serde(default)]
    pub reason: String,
}

fn default_game() -> String { "General".to_string() }
fn default_camera() -> String { "camera".to_string() }

pub async fn list_squads(
    State(st): State<AppState>,
    OptionalUser(viewer): OptionalUser,
    Query(q): Query<SquadListQ>,
) -> Result<Json<Value>, AppError> {
    let viewer_id = viewer.map(|u| u.id).unwrap_or(-1);
    let game_f = q.game.as_deref().map(str::trim).filter(|g| !g.is_empty() && !g.eq_ignore_ascii_case("all"));
    let like_f = q.q.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(|s| format!("%{}%", s.to_lowercase()));

    let rows = sqlx::query(
        "SELECT s.id, s.name, s.game_tag, s.description, s.lobby_info, s.max_members, s.created_at,
                u.username AS owner_username, u.display_name AS owner_display_name,
                (SELECT COUNT(*) FROM squad_members sm WHERE sm.squad_id = s.id) AS member_count,
                EXISTS(SELECT 1 FROM squad_members sm WHERE sm.squad_id = s.id AND sm.user_id = $1) AS joined_by_me,
                (SELECT id FROM conversations c WHERE c.squad_id = s.id LIMIT 1) AS conversation_id
         FROM squads s JOIN users u ON u.id = s.owner_id
         WHERE ($2::text IS NULL OR LOWER(s.game_tag) = LOWER($2))
           AND ($3::text IS NULL OR LOWER(s.name) LIKE $3 OR LOWER(s.description) LIKE $3)
         ORDER BY s.id DESC LIMIT 50",
    )
    .bind(viewer_id)
    .bind(game_f)
    .bind(like_f)
    .fetch_all(&st.pool)
    .await?;

    let mut squads = Vec::with_capacity(rows.len());
    for r in rows {
        let created: DateTime<Utc> = r.try_get("created_at")?;
        squads.push(json!({
            "id": r.try_get::<i32, _>("id")?,
            "name": r.try_get::<String, _>("name")?,
            "game_tag": r.try_get::<String, _>("game_tag")?,
            "description": r.try_get::<String, _>("description")?,
            "lobby_info": r.try_get::<String, _>("lobby_info")?,
            "max_members": r.try_get::<i32, _>("max_members")?,
            "member_count": r.try_get::<i64, _>("member_count")?,
            "joined_by_me": r.try_get::<bool, _>("joined_by_me")?,
            "conversation_id": r.try_get::<Option<i32>, _>("conversation_id")?,
            "owner": {
                "username": r.try_get::<String, _>("owner_username")?,
                "display_name": r.try_get::<String, _>("owner_display_name")?,
            },
            "created_at": created.to_rfc3339(),
        }));
    }
    Ok(Json(json!({ "squads": squads })))
}

pub async fn get_squad_detail(
    State(st): State<AppState>,
    OptionalUser(viewer): OptionalUser,
    Path(squad_id): Path<i32>,
) -> Result<Json<Value>, AppError> {
    let viewer_id = viewer.map(|u| u.id).unwrap_or(-1);
    let r = sqlx::query(
        "SELECT s.id, s.owner_id, s.name, s.game_tag, s.description, s.lobby_info, s.max_members, s.created_at,
                u.username AS owner_username, u.display_name AS owner_display_name,
                (SELECT COUNT(*) FROM squad_members sm WHERE sm.squad_id = s.id) AS member_count,
                EXISTS(SELECT 1 FROM squad_members sm WHERE sm.squad_id = s.id AND sm.user_id = $1) AS joined_by_me,
                (SELECT id FROM conversations c WHERE c.squad_id = s.id LIMIT 1) AS conversation_id
         FROM squads s JOIN users u ON u.id = s.owner_id WHERE s.id = $2",
    )
    .bind(viewer_id)
    .bind(squad_id)
    .fetch_optional(&st.pool)
    .await?;

    let Some(r) = r else {
        return Err(AppError::not_found("Squad not found."));
    };
    let member_rows = sqlx::query(
        "SELECT u.id, u.username, u.display_name, u.bio, u.avatar_url, u.status_text, u.xp, u.favorite_games, u.created_at
         FROM squad_members sm JOIN users u ON u.id = sm.user_id WHERE sm.squad_id = $1 ORDER BY sm.joined_at ASC",
    )
    .bind(squad_id)
    .fetch_all(&st.pool)
    .await?;

    let members = member_rows.iter().map(serialize_user_row).collect::<Result<Vec<_>, _>>()?;
    let created: DateTime<Utc> = r.try_get("created_at")?;
    Ok(Json(json!({
        "squad": {
            "id": r.try_get::<i32, _>("id")?,
            "owner_id": r.try_get::<i32, _>("owner_id")?,
            "name": r.try_get::<String, _>("name")?,
            "game_tag": r.try_get::<String, _>("game_tag")?,
            "description": r.try_get::<String, _>("description")?,
            "lobby_info": r.try_get::<String, _>("lobby_info")?,
            "max_members": r.try_get::<i32, _>("max_members")?,
            "member_count": r.try_get::<i64, _>("member_count")?,
            "joined_by_me": r.try_get::<bool, _>("joined_by_me")?,
            "conversation_id": r.try_get::<Option<i32>, _>("conversation_id")?,
            "owner": {
                "username": r.try_get::<String, _>("owner_username")?,
                "display_name": r.try_get::<String, _>("owner_display_name")?,
            },
            "created_at": created.to_rfc3339(),
        },
        "members": members,
    })))
}

pub async fn create_squad(
    State(st): State<AppState>,
    AuthUser(user): AuthUser,
    Json(body): Json<CreateSquadReq>,
) -> Result<(StatusCode, Json<Value>), AppError> {
    let name: String = body.name.trim().chars().take(48).collect();
    if name.len() < 2 {
        return Err(AppError::bad_request("Squad name must be at least 2 characters."));
    }
    let game_tag: String = {
        let g = body.game_tag.trim();
        if g.is_empty() { "General".to_string() } else { g.chars().take(32).collect() }
    };
    let desc: String = body.description.trim().chars().take(200).collect();
    let lobby: String = body.lobby_info.trim().chars().take(120).collect();
    let max_m = body.max_members.unwrap_or(25).clamp(2, 100);

    let mut tx = st.pool.begin().await?;
    let sid: i32 = sqlx::query_scalar(
        "INSERT INTO squads (owner_id, name, game_tag, description, lobby_info, max_members) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id",
    )
    .bind(user.id)
    .bind(&name)
    .bind(&game_tag)
    .bind(&desc)
    .bind(&lobby)
    .bind(max_m)
    .fetch_one(&mut *tx)
    .await?;

    sqlx::query("INSERT INTO squad_members (squad_id, user_id) VALUES ($1, $2)")
        .bind(sid)
        .bind(user.id)
        .execute(&mut *tx)
        .await?;

    let dm_key = format!("squad:{sid}");
    let cid: i32 = sqlx::query_scalar(
        "INSERT INTO conversations (kind, title, game_tag, dm_key, squad_id, created_by) VALUES ('squad', $1, $2, $3, $4, $5) RETURNING id",
    )
    .bind(&name)
    .bind(&game_tag)
    .bind(&dm_key)
    .bind(sid)
    .bind(user.id)
    .fetch_one(&mut *tx)
    .await?;

    sqlx::query("INSERT INTO conversation_members (conversation_id, user_id) VALUES ($1, $2)")
        .bind(cid)
        .bind(user.id)
        .execute(&mut *tx)
        .await?;
    award_xp_tx(&mut tx, user.id, 20).await?;
    tx.commit().await?;

    let squad = json!({
        "id": sid,
        "owner_id": user.id,
        "name": name,
        "game_tag": game_tag,
        "description": desc,
        "lobby_info": lobby,
        "max_members": max_m,
        "member_count": 1,
        "joined_by_me": true,
        "conversation_id": cid,
        "owner": { "username": user.username, "display_name": user.display_name },
        "created_at": Utc::now().to_rfc3339(),
    });
    st.ws.broadcast("new_squad", squad.clone()).await;
    Ok((StatusCode::CREATED, Json(json!({ "squad": squad }))))
}

pub async fn update_squad(
    State(st): State<AppState>,
    AuthUser(user): AuthUser,
    Path(squad_id): Path<i32>,
    Json(body): Json<UpdateSquadReq>,
) -> Result<Json<Value>, AppError> {
    let mut tx = st.pool.begin().await?;
    let row = sqlx::query("SELECT owner_id, description, lobby_info FROM squads WHERE id = $1")
        .bind(squad_id)
        .fetch_optional(&mut *tx)
        .await?;
    let Some(r) = row else {
        return Err(AppError::not_found("Squad not found."));
    };
    if r.try_get::<i32, _>("owner_id")? != user.id {
        return Err(AppError::forbidden("Only the squad owner can update this squad."));
    }
    let desc: String = body.description.map(|s| s.trim().chars().take(200).collect()).unwrap_or(r.try_get("description")?);
    let lobby: String = body.lobby_info.map(|s| s.trim().chars().take(120).collect()).unwrap_or(r.try_get("lobby_info")?);
    sqlx::query("UPDATE squads SET description = $1, lobby_info = $2 WHERE id = $3")
        .bind(&desc)
        .bind(&lobby)
        .bind(squad_id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(Json(json!({ "ok": true })))
}

pub async fn delete_squad(
    State(st): State<AppState>,
    AuthUser(user): AuthUser,
    Path(squad_id): Path<i32>,
) -> Result<Json<Value>, AppError> {
    let mut tx = st.pool.begin().await?;
    let oid: Option<i32> = sqlx::query_scalar("SELECT owner_id FROM squads WHERE id = $1")
        .bind(squad_id)
        .fetch_optional(&mut *tx)
        .await?;
    let Some(oid) = oid else {
        return Err(AppError::not_found("Squad not found."));
    };
    if oid != user.id {
        return Err(AppError::forbidden("Only the squad owner can delete this squad."));
    }
    sqlx::query("DELETE FROM conversations WHERE squad_id = $1").bind(squad_id).execute(&mut *tx).await?;
    sqlx::query("DELETE FROM squads WHERE id = $1").bind(squad_id).execute(&mut *tx).await?;
    tx.commit().await?;
    st.ws.broadcast("squad_deleted", json!({ "squad_id": squad_id })).await;
    Ok(Json(json!({ "deleted": true })))
}

pub async fn toggle_squad_join(
    State(st): State<AppState>,
    AuthUser(user): AuthUser,
    Path(squad_id): Path<i32>,
) -> Result<Json<Value>, AppError> {
    let mut tx = st.pool.begin().await?;
    let row = sqlx::query("SELECT id, owner_id, max_members FROM squads WHERE id = $1")
        .bind(squad_id)
        .fetch_optional(&mut *tx)
        .await?;
    let Some(sq) = row else {
        return Err(AppError::not_found("Squad not found."));
    };
    let oid: i32 = sq.try_get("owner_id")?;
    let max_m: i32 = sq.try_get("max_members")?;
    let cid: Option<i32> = sqlx::query_scalar("SELECT id FROM conversations WHERE squad_id = $1 LIMIT 1")
        .bind(squad_id)
        .fetch_optional(&mut *tx)
        .await?;

    let is_member: Option<i32> = sqlx::query_scalar("SELECT 1 FROM squad_members WHERE squad_id = $1 AND user_id = $2")
        .bind(squad_id)
        .bind(user.id)
        .fetch_optional(&mut *tx)
        .await?;

    let joined = if is_member.is_some() {
        if oid == user.id {
            return Err(AppError::bad_request("Squad owner cannot leave. Delete the squad instead."));
        }
        sqlx::query("DELETE FROM squad_members WHERE squad_id = $1 AND user_id = $2")
            .bind(squad_id)
            .bind(user.id)
            .execute(&mut *tx)
            .await?;
        if let Some(conv_id) = cid {
            sqlx::query("DELETE FROM conversation_members WHERE conversation_id = $1 AND user_id = $2")
                .bind(conv_id)
                .bind(user.id)
                .execute(&mut *tx)
                .await?;
        }
        false
    } else {
        let cnt: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM squad_members WHERE squad_id = $1")
            .bind(squad_id)
            .fetch_one(&mut *tx)
            .await?;
        if cnt >= i64::from(max_m) {
            return Err(AppError::bad_request("Squad is full."));
        }
        sqlx::query("INSERT INTO squad_members (squad_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING")
            .bind(squad_id)
            .bind(user.id)
            .execute(&mut *tx)
            .await?;
        if let Some(conv_id) = cid {
            sqlx::query("INSERT INTO conversation_members (conversation_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING")
                .bind(conv_id)
                .bind(user.id)
                .execute(&mut *tx)
                .await?;
        }
        true
    };

    let member_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM squad_members WHERE squad_id = $1")
        .bind(squad_id)
        .fetch_one(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(Json(json!({
        "squad_id": squad_id,
        "joined": joined,
        "member_count": member_count,
        "conversation_id": cid,
    })))
}

pub async fn get_rtc_config() -> Json<Value> {
    let mut servers = vec![json!({ "urls": ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] })];
    let turn_url = std::env::var("TURN_URL").unwrap_or_default();
    if !turn_url.trim().is_empty() {
        let mut obj = serde_json::Map::new();
        obj.insert("urls".to_string(), json!([turn_url.trim()]));
        let tu = std::env::var("TURN_USERNAME").unwrap_or_default();
        let tc = std::env::var("TURN_CREDENTIAL").unwrap_or_default();
        if !tu.trim().is_empty() {
            obj.insert("username".to_string(), json!(tu.trim()));
        }
        if !tc.trim().is_empty() {
            obj.insert("credential".to_string(), json!(tc.trim()));
        }
        servers.push(Value::Object(obj));
    }
    Json(json!({ "iceServers": servers }))
}

fn serialize_stream_row(r: &sqlx::postgres::PgRow, viewer_count: usize) -> Result<Value, sqlx::Error> {
    let xp: i32 = r.try_get("xp")?;
    let (level, _) = crate::state::compute_level(xp);
    let created: DateTime<Utc> = r.try_get("created_at")?;
    let is_live: i32 = r.try_get("is_live")?;
    Ok(json!({
        "id": r.try_get::<i32, _>("id")?,
        "title": r.try_get::<String, _>("title")?,
        "game_tag": r.try_get::<String, _>("game_tag")?,
        "mode": r.try_get::<String, _>("mode")?,
        "thumbnail_url": r.try_get::<String, _>("thumbnail_url")?,
        "is_live": is_live == 1,
        "viewer_count": viewer_count,
        "conversation_id": r.try_get::<Option<i32>, _>("conversation_id")?,
        "created_at": created.to_rfc3339(),
        "host": {
            "id": r.try_get::<i32, _>("host_id")?,
            "username": r.try_get::<String, _>("username")?,
            "display_name": r.try_get::<String, _>("display_name")?,
            "avatar_url": r.try_get::<String, _>("avatar_url")?,
            "level": level,
        }
    }))
}

pub async fn end_stream_and_notify(pool: PgPool, ws: WsManager, stream_id: i32) {
    let affected = sqlx::query("UPDATE streams SET is_live = 0 WHERE id = $1 AND is_live = 1")
        .bind(stream_id)
        .execute(&pool)
        .await
        .map(|r| r.rows_affected())
        .unwrap_or(0);
    ws.end_stream_room(stream_id).await;
    if affected > 0 {
        ws.broadcast("stream_ended", json!({ "stream_id": stream_id })).await;
    }
}

pub async fn list_streams(
    State(st): State<AppState>,
    Query(q): Query<StreamListQ>,
) -> Result<Json<Value>, AppError> {
    let counts = st.ws.get_all_stream_viewer_counts().await;
    let game_f = q.game.as_deref().map(str::trim).filter(|g| !g.is_empty() && !g.eq_ignore_ascii_case("all"));
    let like_f = q.q.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(|s| format!("%{}%", s.to_lowercase()));

    let rows = sqlx::query(
        "SELECT st.id, st.title, st.game_tag, st.mode, st.thumbnail_url, st.is_live, st.created_at,
                u.id AS host_id, u.username, u.display_name, u.avatar_url, u.xp,
                (SELECT id FROM conversations c WHERE c.dm_key = 'stream:' || st.id::text LIMIT 1) AS conversation_id
         FROM streams st JOIN users u ON u.id = st.host_id
         WHERE st.is_live = 1
           AND ($1::text IS NULL OR LOWER(st.game_tag) = LOWER($1))
           AND ($2::text IS NULL OR LOWER(st.title) LIKE $2 OR LOWER(u.username) LIKE $2)
         ORDER BY st.id DESC LIMIT 25",
    )
    .bind(game_f)
    .bind(like_f)
    .fetch_all(&st.pool)
    .await?;

    let mut streams = Vec::with_capacity(rows.len());
    for r in rows {
        let sid: i32 = r.try_get("id")?;
        streams.push(serialize_stream_row(&r, counts.get(&sid).copied().unwrap_or(0))?);
    }
    Ok(Json(json!({ "streams": streams })))
}

pub async fn get_stream_detail(
    State(st): State<AppState>,
    Path(stream_id): Path<i32>,
) -> Result<Json<Value>, AppError> {
    let vcount = st.ws.get_stream_viewer_count(stream_id).await;
    let row = sqlx::query(
        "SELECT st.id, st.title, st.game_tag, st.mode, st.thumbnail_url, st.is_live, st.created_at,
                u.id AS host_id, u.username, u.display_name, u.avatar_url, u.xp,
                (SELECT id FROM conversations c WHERE c.dm_key = 'stream:' || st.id::text LIMIT 1) AS conversation_id
         FROM streams st JOIN users u ON u.id = st.host_id WHERE st.id = $1",
    )
    .bind(stream_id)
    .fetch_optional(&st.pool)
    .await?;
    let Some(r) = row else {
        return Err(AppError::not_found("Stream not found."));
    };
    Ok(Json(json!({ "stream": serialize_stream_row(&r, vcount)? })))
}

pub async fn start_stream(
    State(st): State<AppState>,
    AuthUser(user): AuthUser,
    Json(body): Json<CreateStreamReq>,
) -> Result<(StatusCode, Json<Value>), AppError> {
    let title: String = body.title.trim().chars().take(80).collect();
    if title.len() < 2 {
        return Err(AppError::bad_request("Stream title must be at least 2 characters."));
    }
    let game_tag: String = {
        let g = body.game_tag.trim();
        if g.is_empty() { "General".to_string() } else { g.chars().take(32).collect() }
    };
    let mode = match body.mode.trim().to_lowercase().as_str() {
        "screen" => "screen",
        "audio" => "audio",
        _ => "camera",
    };
    let thumb = safe_media_url(&body.thumbnail_url)?;

    let mut tx = st.pool.begin().await?;
    let ended_ids: Vec<i32> = sqlx::query_scalar("SELECT id FROM streams WHERE host_id = $1 AND is_live = 1")
        .bind(user.id)
        .fetch_all(&mut *tx)
        .await?;
    if !ended_ids.is_empty() {
        sqlx::query("UPDATE streams SET is_live = 0 WHERE host_id = $1 AND is_live = 1")
            .bind(user.id)
            .execute(&mut *tx)
            .await?;
    }
    let sid: i32 = sqlx::query_scalar(
        "INSERT INTO streams (host_id, title, game_tag, mode, thumbnail_url, is_live) VALUES ($1, $2, $3, $4, $5, 1) RETURNING id",
    )
    .bind(user.id)
    .bind(&title)
    .bind(&game_tag)
    .bind(mode)
    .bind(&thumb)
    .fetch_one(&mut *tx)
    .await?;

    let conv_title = format!("Live: {title}");
    let dm_key = format!("stream:{sid}");
    let cid: i32 = sqlx::query_scalar(
        "INSERT INTO conversations (kind, title, game_tag, dm_key, created_by) VALUES ('public', $1, $2, $3, $4) RETURNING id",
    )
    .bind(&conv_title)
    .bind(&game_tag)
    .bind(&dm_key)
    .bind(user.id)
    .fetch_one(&mut *tx)
    .await?;

    award_xp_tx(&mut tx, user.id, 25).await?;
    tx.commit().await?;

    let stream = json!({
        "id": sid,
        "title": title,
        "game_tag": game_tag,
        "mode": mode,
        "thumbnail_url": thumb,
        "is_live": true,
        "viewer_count": 0,
        "conversation_id": cid,
        "host": {
            "id": user.id,
            "username": user.username,
            "display_name": user.display_name,
            "avatar_url": user.avatar_url,
            "level": user.level,
        }
    });

    for eid in ended_ids {
        st.ws.end_stream_room(eid).await;
        st.ws.broadcast("stream_ended", json!({ "stream_id": eid })).await;
    }
    st.ws.broadcast("stream_started", stream.clone()).await;
    Ok((StatusCode::CREATED, Json(json!({ "stream": stream }))))
}

pub async fn update_stream(
    State(st): State<AppState>,
    AuthUser(user): AuthUser,
    Path(stream_id): Path<i32>,
    Json(body): Json<UpdateStreamReq>,
) -> Result<Json<Value>, AppError> {
    let thumb = body.thumbnail_url.as_deref().map(safe_media_url).transpose()?;
    let mut tx = st.pool.begin().await?;
    let row = sqlx::query("SELECT host_id, title, thumbnail_url FROM streams WHERE id = $1")
        .bind(stream_id)
        .fetch_optional(&mut *tx)
        .await?;
    let Some(r) = row else {
        return Err(AppError::not_found("Stream not found."));
    };
    if r.try_get::<i32, _>("host_id")? != user.id {
        return Err(AppError::forbidden("Only the host can update this stream."));
    }
    let old_title: String = r.try_get("title")?;
    let old_thumb: String = r.try_get("thumbnail_url")?;
    let new_title = match body.title {
        Some(t) => {
            let trimmed: String = t.trim().chars().take(80).collect();
            if trimmed.len() < 2 {
                return Err(AppError::bad_request("Stream title must be at least 2 characters."));
            }
            trimmed
        }
        None => old_title,
    };
    let new_thumb = thumb.unwrap_or(old_thumb);
    sqlx::query("UPDATE streams SET title = $1, thumbnail_url = $2 WHERE id = $3")
        .bind(&new_title)
        .bind(&new_thumb)
        .bind(stream_id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(Json(json!({ "ok": true })))
}

pub async fn end_stream(
    State(st): State<AppState>,
    AuthUser(user): AuthUser,
    Path(stream_id): Path<i32>,
) -> Result<Json<Value>, AppError> {
    let host_id: Option<i32> = sqlx::query_scalar("SELECT host_id FROM streams WHERE id = $1")
        .bind(stream_id)
        .fetch_optional(&st.pool)
        .await?;
    let Some(hid) = host_id else {
        return Err(AppError::not_found("Stream not found."));
    };
    if hid != user.id {
        return Err(AppError::forbidden("Only the host can end this stream."));
    }
    end_stream_and_notify(st.pool, st.ws, stream_id).await;
    Ok(Json(json!({ "ended": true })))
}

pub async fn unified_search(
    State(st): State<AppState>,
    OptionalUser(viewer): OptionalUser,
    Query(q): Query<SearchQ>,
) -> Result<Json<Value>, AppError> {
    let viewer_id = viewer.map(|u| u.id).unwrap_or(-1);
    let clean = q.q.trim().to_lowercase().trim_start_matches('@').chars().take(64).collect::<String>();
    let like_q = format!("%{clean}%");

    let user_rows = sqlx::query(
        "SELECT id, username, display_name, bio, avatar_url, status_text, xp, favorite_games, created_at
         FROM users WHERE id != $1
           AND ($1 <= 0 OR id NOT IN (SELECT blocked_id FROM blocks WHERE blocker_id = $1 UNION SELECT blocker_id FROM blocks WHERE blocked_id = $1))
           AND (LOWER(username) LIKE $2 OR LOWER(display_name) LIKE $2)
         ORDER BY id DESC LIMIT 15",
    )
    .bind(viewer_id)
    .bind(&like_q)
    .fetch_all(&st.pool)
    .await?;
    let users = user_rows.iter().map(serialize_user_row).collect::<Result<Vec<_>, _>>()?;

    let post_rows = sqlx::query(
        "SELECT p.id, p.user_id, p.content, p.image_url, p.game_tag, p.edited_at, p.created_at,
                u.username, u.display_name, u.avatar_url, u.xp,
                (SELECT COUNT(*) FROM likes l WHERE l.post_id = p.id) AS like_count,
                (SELECT COUNT(*) FROM comments c WHERE c.post_id = p.id) AS comment_count,
                EXISTS(SELECT 1 FROM likes l WHERE l.post_id = p.id AND l.user_id = $1) AS liked_by_me,
                EXISTS(SELECT 1 FROM bookmarks b WHERE b.post_id = p.id AND b.user_id = $1) AS bookmarked_by_me
         FROM posts p JOIN users u ON u.id = p.user_id
         WHERE ($1 <= 0 OR p.user_id NOT IN (SELECT blocked_id FROM blocks WHERE blocker_id = $1 UNION SELECT blocker_id FROM blocks WHERE blocked_id = $1))
           AND (LOWER(p.content) LIKE $2 OR LOWER(u.username) LIKE $2)
         ORDER BY p.id DESC LIMIT 20",
    )
    .bind(viewer_id)
    .bind(&like_q)
    .fetch_all(&st.pool)
    .await?;
    let posts = post_rows.iter().map(serialize_post_row).collect::<Result<Vec<_>, _>>()?;

    let squad_rows = sqlx::query(
        "SELECT s.id, s.name, s.game_tag, s.description, s.max_members,
                (SELECT COUNT(*) FROM squad_members sm WHERE sm.squad_id = s.id) AS member_count
         FROM squads s WHERE LOWER(s.name) LIKE $1 OR LOWER(s.description) LIKE $1 ORDER BY s.id DESC LIMIT 15",
    )
    .bind(&like_q)
    .fetch_all(&st.pool)
    .await?;
    let squads: Vec<Value> = squad_rows
        .iter()
        .map(|s| {
            Ok(json!({
                "id": s.try_get::<i32, _>("id")?,
                "name": s.try_get::<String, _>("name")?,
                "game_tag": s.try_get::<String, _>("game_tag")?,
                "description": s.try_get::<String, _>("description")?,
                "max_members": s.try_get::<i32, _>("max_members")?,
                "member_count": s.try_get::<i64, _>("member_count")?,
            }))
        })
        .collect::<Result<Vec<_>, sqlx::Error>>()?;

    let room_rows = sqlx::query(
        "SELECT id, title, game_tag FROM conversations WHERE kind = 'public' AND COALESCE(dm_key, '') NOT LIKE $1 AND LOWER(title) LIKE $2 ORDER BY id DESC LIMIT 15",
    )
    .bind("stream:%")
    .bind(&like_q)
    .fetch_all(&st.pool)
    .await?;
    let rooms: Vec<Value> = room_rows
        .iter()
        .map(|r| {
            Ok(json!({
                "id": r.try_get::<i32, _>("id")?,
                "title": r.try_get::<String, _>("title")?,
                "game_tag": r.try_get::<String, _>("game_tag")?,
            }))
        })
        .collect::<Result<Vec<_>, sqlx::Error>>()?;

    Ok(Json(json!({ "users": users, "posts": posts, "squads": squads, "rooms": rooms })))
}

pub async fn create_report(
    State(st): State<AppState>,
    AuthUser(user): AuthUser,
    Json(body): Json<ReportReq>,
) -> Result<(StatusCode, Json<Value>), AppError> {
    let ttype: String = body.target_type.trim().chars().take(24).collect();
    if ttype.len() < 2 || body.target_id < 1 {
        return Err(AppError::bad_request("Invalid report target."));
    }
    let reason: String = body.reason.trim().chars().take(300).collect();
    sqlx::query("INSERT INTO reports (reporter_id, target_type, target_id, reason) VALUES ($1, $2, $3, $4)")
        .bind(user.id)
        .bind(&ttype)
        .bind(body.target_id)
        .bind(&reason)
        .execute(&st.pool)
        .await?;
    Ok((StatusCode::CREATED, Json(json!({ "reported": true }))))
}

pub async fn list_notifications(
    State(st): State<AppState>,
    AuthUser(user): AuthUser,
) -> Result<Json<Value>, AppError> {
    let rows = sqlx::query(
        "SELECT n.id, n.kind, n.text, n.ref_id, n.is_read, n.created_at, COALESCE(actor.username, '') AS actor_username
         FROM notifications n LEFT JOIN users actor ON actor.id = n.actor_id
         WHERE n.user_id = $1 ORDER BY n.id DESC LIMIT 40",
    )
    .bind(user.id)
    .fetch_all(&st.pool)
    .await?;
    let unread: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM notifications WHERE user_id = $1 AND is_read = 0")
        .bind(user.id)
        .fetch_one(&st.pool)
        .await?;

    let mut notifs = Vec::with_capacity(rows.len());
    for r in rows {
        let created: DateTime<Utc> = r.try_get("created_at")?;
        let is_read: i32 = r.try_get("is_read")?;
        notifs.push(json!({
            "id": r.try_get::<i32, _>("id")?,
            "kind": r.try_get::<String, _>("kind")?,
            "text": r.try_get::<String, _>("text")?,
            "ref_id": r.try_get::<i32, _>("ref_id")?,
            "actor_username": r.try_get::<String, _>("actor_username")?,
            "is_read": is_read != 0,
            "created_at": created.to_rfc3339(),
        }));
    }
    Ok(Json(json!({ "notifications": notifs, "unread_count": unread })))
}

pub async fn mark_notifications_read(
    State(st): State<AppState>,
    AuthUser(user): AuthUser,
) -> Result<Json<Value>, AppError> {
    sqlx::query("UPDATE notifications SET is_read = 1 WHERE user_id = $1 AND is_read = 0")
        .bind(user.id)
        .execute(&st.pool)
        .await?;
    Ok(Json(json!({ "ok": true })))
}

pub async fn upload_media(
    State(st): State<AppState>,
    AuthUser(_user): AuthUser,
    mut multipart: Multipart,
) -> Result<Json<Value>, AppError> {
    let Some(s3) = st.s3 else {
        return Err(AppError::service_unavailable("Object storage is not configured on this server."));
    };
    let mut data: Vec<u8> = Vec::new();
    let mut fallback: Vec<u8> = Vec::new();
    while let Some(mut field) = multipart.next_field().await.map_err(|_| AppError::bad_request("Invalid multipart upload."))? {
        let is_file = field.name() == Some("file");
        if is_file || (data.is_empty() && fallback.is_empty() && field.file_name().is_some()) {
            let target = if is_file { &mut data } else { &mut fallback };
            while let Some(chunk) = field.chunk().await.map_err(|_| AppError::bad_request("Failed to read upload stream."))? {
                if target.len() + chunk.len() > MAX_UPLOAD_BYTES {
                    return Err(AppError { status: StatusCode::PAYLOAD_TOO_LARGE, detail: "Image must be under 4 MB.".to_string() });
                }
                target.extend_from_slice(&chunk);
            }
            if !data.is_empty() {
                break;
            }
        }
    }
    if data.is_empty() {
        data = fallback;
    }
    if data.is_empty() {
        return Err(AppError::bad_request("Uploaded file is empty."));
    }
    let Some((ctype, ext)) = detect_image_type(&data) else {
        return Err(AppError::bad_request("Only valid JPG, PNG, WebP, or GIF images are allowed."));
    };
    let key = format!("media/{}.{ext}", Uuid::new_v4().simple());
    s3.put_object(&key, data, ctype)
        .await
        .map_err(|_| AppError { status: StatusCode::BAD_GATEWAY, detail: "Failed to store uploaded media.".to_string() })?;
    Ok(Json(json!({ "url": format!("/api/media/{key}"), "key": key })))
}

pub async fn get_media(
    State(st): State<AppState>,
    Path(key): Path<String>,
) -> Result<Response, AppError> {
    let Some(s3) = st.s3 else {
        return Err(AppError::not_found("Media not found"));
    };
    if key.contains("..") || !key.starts_with("media/") {
        return Err(AppError::not_found("Media not found"));
    }
    let (data, ctype) = s3.get_object(&key).await.map_err(|_| AppError::not_found("Media not found"))?;
    let mut hdrs = HeaderMap::new();
    if let Ok(v) = ctype.parse() {
        hdrs.insert(header::CONTENT_TYPE, v);
    }
    hdrs.insert(header::CACHE_CONTROL, "public, max-age=31536000, immutable".parse().unwrap());
    hdrs.insert("x-content-type-options", "nosniff".parse().unwrap());
    hdrs.insert(header::CONTENT_SECURITY_POLICY, "sandbox".parse().unwrap());
    Ok((StatusCode::OK, hdrs, data).into_response())
}
