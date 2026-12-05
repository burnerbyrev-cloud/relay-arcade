//! Multi-channel messaging (DMs, private groups, public rooms, squads),
//! member management, pinned messages, message editing, and reactions.

use std::collections::HashMap;

use axum::{
    extract::{Path, Query, State},
    http::StatusCode,
    Json,
};
use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::{PgPool, Postgres, Row, Transaction};

use crate::error::AppError;
use crate::state::{
    award_xp_tx, compute_level, insert_notif_tx, push_notification, safe_media_url,
    serialize_user_row, AppState, AuthUser, OptionalUser, UserPublic,
};

const ALLOWED_REACTIONS: &[&str] = &["👍", "❤️", "😂", "🔥", "🎮", "😮", "😢"];

#[derive(Deserialize)]
pub struct ChatsQ {
    pub q: Option<String>,
}

#[derive(Deserialize)]
pub struct StartDmReq {
    pub username: String,
}

#[derive(Deserialize)]
pub struct CreateRoomReq {
    pub title: String,
    #[serde(default = "default_group")]
    pub kind: String,
    #[serde(default = "default_game")]
    pub game_tag: String,
    #[serde(default)]
    pub members: Vec<String>,
}
fn default_group() -> String { "group".to_string() }
fn default_game() -> String { "General".to_string() }

#[derive(Deserialize)]
pub struct UpdateRoomReq {
    pub title: Option<String>,
    pub game_tag: Option<String>,
}

#[derive(Deserialize)]
pub struct AddMemberReq {
    pub username: String,
}

#[derive(Deserialize)]
pub struct PinReq {
    pub message_id: Option<i32>,
}

#[derive(Deserialize)]
pub struct MessagesQ {
    pub limit: Option<i64>,
    pub before_id: Option<i32>,
}

#[derive(Deserialize)]
pub struct SendMsgReq {
    #[serde(default)]
    pub content: String,
    #[serde(default)]
    pub image_url: String,
    pub reply_to_id: Option<i32>,
    pub client_nonce: Option<String>,
}

#[derive(Deserialize)]
pub struct EditMsgReq {
    pub content: String,
}

#[derive(Deserialize)]
pub struct ReactReq {
    pub emoji: String,
}

fn row_to_conversation(r: &sqlx::postgres::PgRow) -> Result<Value, sqlx::Error> {
    let kind: String = r.try_get("kind")?;
    let mut title: String = r.try_get("title")?;
    let partner_id: Option<i32> = r.try_get("partner_id")?;
    let partner = if kind == "dm" && partner_id.is_some() {
        let xp: i32 = r.try_get::<Option<i32>, _>("partner_xp")?.unwrap_or(0);
        let (lvl, _) = compute_level(xp);
        let dname: String = r.try_get::<Option<String>, _>("partner_display_name")?.unwrap_or_default();
        title = dname.clone();
        json!({
            "id": partner_id.unwrap(),
            "username": r.try_get::<Option<String>, _>("partner_username")?.unwrap_or_default(),
            "display_name": dname,
            "avatar_url": r.try_get::<Option<String>, _>("partner_avatar_url")?.unwrap_or_default(),
            "level": lvl,
        })
    } else {
        Value::Null
    };

    let last_msg_id: Option<i32> = r.try_get("last_msg_id")?;
    let last_message = if let Some(mid) = last_msg_id {
        let content: String = r.try_get::<Option<String>, _>("last_msg_content")?.unwrap_or_default();
        let img: String = r.try_get::<Option<String>, _>("last_msg_image")?.unwrap_or_default();
        let preview = if !content.is_empty() { content } else if !img.is_empty() { "[Image]".to_string() } else { String::new() };
        let at: Option<DateTime<Utc>> = r.try_get("last_msg_at")?;
        json!({
            "id": mid,
            "content": preview,
            "sender_username": r.try_get::<Option<String>, _>("last_msg_sender")?.unwrap_or_default(),
            "created_at": at.map(|d| d.to_rfc3339()).unwrap_or_default(),
        })
    } else {
        Value::Null
    };

    let pin_id: Option<i32> = r.try_get("pinned_msg_id")?;
    let pinned_message = if let Some(pid) = pin_id {
        let pc: String = r.try_get::<Option<String>, _>("pinned_msg_content")?.unwrap_or_default();
        json!({
            "id": pid,
            "content": if pc.is_empty() { "[Image]" } else { &pc },
            "username": r.try_get::<Option<String>, _>("pinned_msg_sender")?.unwrap_or_default(),
        })
    } else {
        Value::Null
    };

    Ok(json!({
        "id": r.try_get::<i32, _>("id")?,
        "kind": kind,
        "title": title,
        "game_tag": r.try_get::<String, _>("game_tag")?,
        "squad_id": r.try_get::<Option<i32>, _>("squad_id")?,
        "created_by": r.try_get::<Option<i32>, _>("created_by")?,
        "pinned_message": pinned_message,
        "partner": partner,
        "member_count": r.try_get::<Option<i64>, _>("member_count")?.unwrap_or(0),
        "unread_count": r.try_get::<Option<i64>, _>("unread_count")?.unwrap_or(0),
        "last_message": last_message,
    }))
}

async fn fetch_single_conversation<'e, E: sqlx::PgExecutor<'e>>(
    exec: E,
    conv_id: i32,
    viewer_id: i32,
) -> Result<Option<Value>, sqlx::Error> {
    let row = sqlx::query(
        "SELECT c.id, c.kind, c.title, c.game_tag, c.squad_id, c.created_by,
                (SELECT COUNT(*) FROM conversation_members m2 WHERE m2.conversation_id = c.id) AS member_count,
                COALESCE(CASE WHEN c.kind != 'public' AND $1 > 0 THEN
                    (SELECT COUNT(*) FROM messages msg WHERE msg.conversation_id = c.id
                      AND msg.id > COALESCE((SELECT cm.last_read_id FROM conversation_members cm WHERE cm.conversation_id = c.id AND cm.user_id = $1), 0)
                      AND msg.user_id != $1)
                ELSE 0 END, 0) AS unread_count,
                lm.id AS last_msg_id, lm.content AS last_msg_content, lm.image_url AS last_msg_image, lm.created_at AS last_msg_at,
                lmu.username AS last_msg_sender,
                pm_pin.id AS pinned_msg_id, pm_pin.content AS pinned_msg_content, pmu.username AS pinned_msg_sender,
                pu.id AS partner_id, pu.username AS partner_username, pu.display_name AS partner_display_name, pu.avatar_url AS partner_avatar_url, pu.xp AS partner_xp
         FROM conversations c
         LEFT JOIN messages lm ON lm.id = (SELECT MAX(m3.id) FROM messages m3 WHERE m3.conversation_id = c.id)
         LEFT JOIN users lmu ON lmu.id = lm.user_id
         LEFT JOIN messages pm_pin ON pm_pin.id = c.pinned_message_id
         LEFT JOIN users pmu ON pmu.id = pm_pin.user_id
         LEFT JOIN conversation_members pm ON c.kind = 'dm' AND pm.conversation_id = c.id AND pm.user_id != $1
         LEFT JOIN users pu ON pu.id = pm.user_id
         WHERE c.id = $2",
    )
    .bind(viewer_id)
    .bind(conv_id)
    .fetch_optional(exec)
    .await?;
    row.as_ref().map(row_to_conversation).transpose()
}

pub async fn list_chats(
    State(st): State<AppState>,
    OptionalUser(viewer): OptionalUser,
    Query(q): Query<ChatsQ>,
) -> Result<Json<Value>, AppError> {
    let viewer_id = viewer.map(|u| u.id).unwrap_or(-1);
    let like_q = q.q.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(|s| format!("%{}%", s.to_lowercase()));

    let mut inbox = Vec::new();
    if viewer_id > 0 {
        let rows = sqlx::query(
            "SELECT c.id, c.kind, c.title, c.game_tag, c.squad_id, c.created_by,
                    (SELECT COUNT(*) FROM conversation_members m2 WHERE m2.conversation_id = c.id) AS member_count,
                    (SELECT COUNT(*) FROM messages msg WHERE msg.conversation_id = c.id AND msg.id > cm.last_read_id AND msg.user_id != $1) AS unread_count,
                    lm.id AS last_msg_id, lm.content AS last_msg_content, lm.image_url AS last_msg_image, lm.created_at AS last_msg_at,
                    lmu.username AS last_msg_sender,
                    pm_pin.id AS pinned_msg_id, pm_pin.content AS pinned_msg_content, pmu.username AS pinned_msg_sender,
                    pu.id AS partner_id, pu.username AS partner_username, pu.display_name AS partner_display_name, pu.avatar_url AS partner_avatar_url, pu.xp AS partner_xp
             FROM conversations c
             JOIN conversation_members cm ON cm.conversation_id = c.id AND cm.user_id = $1
             LEFT JOIN messages lm ON lm.id = (SELECT MAX(m3.id) FROM messages m3 WHERE m3.conversation_id = c.id)
             LEFT JOIN users lmu ON lmu.id = lm.user_id
             LEFT JOIN messages pm_pin ON pm_pin.id = c.pinned_message_id
             LEFT JOIN users pmu ON pmu.id = pm_pin.user_id
             LEFT JOIN conversation_members pm ON c.kind = 'dm' AND pm.conversation_id = c.id AND pm.user_id != $1
             LEFT JOIN users pu ON pu.id = pm.user_id
             WHERE c.kind != 'public'
               AND ($2::text IS NULL OR LOWER(c.title) LIKE $2 OR LOWER(COALESCE(pu.username, '')) LIKE $2 OR LOWER(COALESCE(pu.display_name, '')) LIKE $2)
             ORDER BY COALESCE(lm.id, 0) DESC, c.id DESC",
        )
        .bind(viewer_id)
        .bind(&like_q)
        .fetch_all(&st.pool)
        .await?;
        for r in &rows {
            inbox.push(row_to_conversation(r)?);
        }
    }

    let pub_rows = sqlx::query(
        "SELECT c.id, c.kind, c.title, c.game_tag, c.squad_id, c.created_by,
                (SELECT COUNT(*) FROM conversation_members m2 WHERE m2.conversation_id = c.id) AS member_count,
                0::BIGINT AS unread_count,
                lm.id AS last_msg_id, lm.content AS last_msg_content, lm.image_url AS last_msg_image, lm.created_at AS last_msg_at,
                lmu.username AS last_msg_sender,
                pm_pin.id AS pinned_msg_id, pm_pin.content AS pinned_msg_content, pmu.username AS pinned_msg_sender,
                NULL::INT AS partner_id, NULL::TEXT AS partner_username, NULL::TEXT AS partner_display_name, NULL::TEXT AS partner_avatar_url, 0::INT AS partner_xp
         FROM conversations c
         LEFT JOIN messages lm ON lm.id = (SELECT MAX(m3.id) FROM messages m3 WHERE m3.conversation_id = c.id)
         LEFT JOIN users lmu ON lmu.id = lm.user_id
         LEFT JOIN messages pm_pin ON pm_pin.id = c.pinned_message_id
         LEFT JOIN users pmu ON pmu.id = pm_pin.user_id
         WHERE c.kind = 'public' AND COALESCE(c.dm_key, '') NOT LIKE $1
           AND ($2::text IS NULL OR LOWER(c.title) LIKE $2)
         ORDER BY COALESCE(lm.id, 0) DESC, c.id DESC",
    )
    .bind("stream:%")
    .bind(&like_q)
    .fetch_all(&st.pool)
    .await?;
    let public_rooms = pub_rows.iter().map(row_to_conversation).collect::<Result<Vec<_>, _>>()?;

    Ok(Json(json!({ "inbox": inbox, "public_rooms": public_rooms })))
}

pub async fn get_chat_info(
    State(st): State<AppState>,
    OptionalUser(viewer): OptionalUser,
    Path(conversation_id): Path<i32>,
) -> Result<Json<Value>, AppError> {
    let viewer_id = viewer.map(|u| u.id).unwrap_or(-1);
    let kind: Option<String> = sqlx::query_scalar("SELECT kind FROM conversations WHERE id = $1")
        .bind(conversation_id)
        .fetch_optional(&st.pool)
        .await?;
    let Some(kind) = kind else {
        return Err(AppError::not_found("Channel not found."));
    };
    if kind != "public" {
        if viewer_id <= 0 {
            return Err(AppError::forbidden("Not a member of this channel."));
        }
        let ok: Option<i32> = sqlx::query_scalar("SELECT 1 FROM conversation_members WHERE conversation_id = $1 AND user_id = $2")
            .bind(conversation_id)
            .bind(viewer_id)
            .fetch_optional(&st.pool)
            .await?;
        if ok.is_none() {
            return Err(AppError::forbidden("Not a member of this channel."));
        }
    }

    let conv = fetch_single_conversation(&st.pool, conversation_id, viewer_id).await?;
    let mrows = sqlx::query(
        "SELECT u.id, u.username, u.display_name, u.bio, u.avatar_url, u.status_text, u.xp, u.favorite_games, u.created_at
         FROM conversation_members cm JOIN users u ON u.id = cm.user_id
         WHERE cm.conversation_id = $1 ORDER BY cm.joined_at ASC",
    )
    .bind(conversation_id)
    .fetch_all(&st.pool)
    .await?;
    let members = mrows.iter().map(serialize_user_row).collect::<Result<Vec<_>, _>>()?;
    Ok(Json(json!({ "conversation": conv, "members": members })))
}

pub async fn start_or_get_dm(
    State(st): State<AppState>,
    AuthUser(user): AuthUser,
    Json(body): Json<StartDmReq>,
) -> Result<Json<Value>, AppError> {
    let uname = body.username.trim().to_lowercase();
    let mut tx = st.pool.begin().await?;
    let target = sqlx::query("SELECT id, display_name FROM users WHERE username = $1")
        .bind(&uname)
        .fetch_optional(&mut *tx)
        .await?;
    let Some(target) = target else {
        return Err(AppError::not_found("User not found."));
    };
    let tid: i32 = target.try_get("id")?;
    if tid == user.id {
        return Err(AppError::bad_request("Cannot DM yourself."));
    }
    let blocked: Option<i32> = sqlx::query_scalar(
        "SELECT 1 FROM blocks WHERE (blocker_id = $1 AND blocked_id = $2) OR (blocker_id = $2 AND blocked_id = $1)",
    )
    .bind(user.id)
    .bind(tid)
    .fetch_optional(&mut *tx)
    .await?;
    if blocked.is_some() {
        return Err(AppError::forbidden("Messaging is blocked between these accounts."));
    }

    let (a, b) = if user.id < tid { (user.id, tid) } else { (tid, user.id) };
    let dm_key = format!("dm:{a}:{b}");
    let existing: Option<i32> = sqlx::query_scalar("SELECT id FROM conversations WHERE dm_key = $1")
        .bind(&dm_key)
        .fetch_optional(&mut *tx)
        .await?;
    let cid = if let Some(id) = existing {
        id
    } else {
        let dname: String = target.try_get("display_name")?;
        let new_id: i32 = sqlx::query_scalar(
            "INSERT INTO conversations (kind, title, game_tag, dm_key, created_by) VALUES ('dm', $1, 'Direct', $2, $3) RETURNING id",
        )
        .bind(&dname)
        .bind(&dm_key)
        .bind(user.id)
        .fetch_one(&mut *tx)
        .await?;
        sqlx::query("INSERT INTO conversation_members (conversation_id, user_id) VALUES ($1, $2), ($1, $3)")
            .bind(new_id)
            .bind(user.id)
            .bind(tid)
            .execute(&mut *tx)
            .await?;
        new_id
    };

    let info = fetch_single_conversation(&mut *tx, cid, user.id).await?;
    tx.commit().await?;
    Ok(Json(json!({ "conversation": info })))
}

pub async fn create_chat_room(
    State(st): State<AppState>,
    AuthUser(user): AuthUser,
    Json(body): Json<CreateRoomReq>,
) -> Result<(StatusCode, Json<Value>), AppError> {
    let kind = body.kind.trim().to_lowercase();
    if kind != "group" && kind != "public" {
        return Err(AppError::bad_request("Kind must be group or public."));
    }
    let title: String = body.title.trim().chars().take(48).collect();
    if title.len() < 2 {
        return Err(AppError::bad_request("Channel name must be at least 2 characters."));
    }
    let game_tag: String = {
        let g = body.game_tag.trim();
        if g.is_empty() { "General".to_string() } else { g.chars().take(32).collect() }
    };

    let mut tx = st.pool.begin().await?;
    let cid: i32 = sqlx::query_scalar(
        "INSERT INTO conversations (kind, title, game_tag, created_by) VALUES ($1, $2, $3, $4) RETURNING id",
    )
    .bind(&kind)
    .bind(&title)
    .bind(&game_tag)
    .bind(user.id)
    .fetch_one(&mut *tx)
    .await?;
    sqlx::query("INSERT INTO conversation_members (conversation_id, user_id) VALUES ($1, $2)")
        .bind(cid)
        .bind(user.id)
        .execute(&mut *tx)
        .await?;

    let mut invited_ids = Vec::new();
    for m in body.members {
        let uname = m.trim().to_lowercase();
        if uname.is_empty() {
            continue;
        }
        if let Some(tid) = sqlx::query_scalar::<_, i32>("SELECT id FROM users WHERE username = $1").bind(&uname).fetch_optional(&mut *tx).await? {
            if tid != user.id {
                sqlx::query("INSERT INTO conversation_members (conversation_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING")
                    .bind(cid)
                    .bind(tid)
                    .execute(&mut *tx)
                    .await?;
                invited_ids.push(tid);
            }
        }
    }
    let info = fetch_single_conversation(&mut *tx, cid, user.id).await?.expect("created conv");
    tx.commit().await?;

    if !invited_ids.is_empty() {
        st.ws.send_to_users(&invited_ids, "chat_invited", json!({ "conversation": info })).await;
    }
    if kind == "public" {
        st.ws.broadcast("public_room_created", json!({ "conversation": info })).await;
    }
    Ok((StatusCode::CREATED, Json(json!({ "conversation": info }))))
}

pub async fn update_chat_room(
    State(st): State<AppState>,
    AuthUser(user): AuthUser,
    Path(conversation_id): Path<i32>,
    Json(body): Json<UpdateRoomReq>,
) -> Result<Json<Value>, AppError> {
    let mut tx = st.pool.begin().await?;
    let row = sqlx::query("SELECT kind, title, game_tag, created_by FROM conversations WHERE id = $1")
        .bind(conversation_id)
        .fetch_optional(&mut *tx)
        .await?;
    let Some(r) = row else {
        return Err(AppError::not_found("Channel not found."));
    };
    let kind: String = r.try_get("kind")?;
    if kind == "dm" {
        return Err(AppError::bad_request("Cannot rename a 1-on-1 DM."));
    }
    if r.try_get::<Option<i32>, _>("created_by")?.unwrap_or(0) != user.id {
        return Err(AppError::forbidden("Only the channel creator can rename this channel."));
    }
    let title: String = match body.title {
        Some(t) => {
            let trimmed: String = t.trim().chars().take(48).collect();
            if trimmed.len() < 2 {
                return Err(AppError::bad_request("Channel name must be at least 2 characters."));
            }
            trimmed
        }
        None => r.try_get("title")?,
    };
    let game_tag: String = body.game_tag.map(|g| g.trim().chars().take(32).collect()).unwrap_or(r.try_get("game_tag")?);
    sqlx::query("UPDATE conversations SET title = $1, game_tag = $2 WHERE id = $3")
        .bind(&title)
        .bind(if game_tag.is_empty() { "General" } else { &game_tag })
        .bind(conversation_id)
        .execute(&mut *tx)
        .await?;
    let info = fetch_single_conversation(&mut *tx, conversation_id, user.id).await?.expect("conv exists");
    let member_ids: Vec<i32> = sqlx::query_scalar("SELECT user_id FROM conversation_members WHERE conversation_id = $1")
        .bind(conversation_id)
        .fetch_all(&mut *tx)
        .await?;
    tx.commit().await?;

    if kind == "public" {
        st.ws.broadcast("channel_updated", json!({ "conversation": info })).await;
    } else {
        st.ws.send_to_users(&member_ids, "channel_updated", json!({ "conversation": info })).await;
    }
    Ok(Json(json!({ "conversation": info })))
}

pub async fn add_chat_member(
    State(st): State<AppState>,
    AuthUser(user): AuthUser,
    Path(conversation_id): Path<i32>,
    Json(body): Json<AddMemberReq>,
) -> Result<Json<Value>, AppError> {
    let uname = body.username.trim().to_lowercase();
    let mut tx = st.pool.begin().await?;
    let kind: Option<String> = sqlx::query_scalar("SELECT kind FROM conversations WHERE id = $1")
        .bind(conversation_id)
        .fetch_optional(&mut *tx)
        .await?;
    let Some(kind) = kind else {
        return Err(AppError::not_found("Channel not found."));
    };
    if kind == "dm" {
        return Err(AppError::bad_request("Cannot add members to a 1-on-1 DM."));
    }
    if kind != "public" {
        let is_mem: Option<i32> = sqlx::query_scalar("SELECT 1 FROM conversation_members WHERE conversation_id = $1 AND user_id = $2")
            .bind(conversation_id)
            .bind(user.id)
            .fetch_optional(&mut *tx)
            .await?;
        if is_mem.is_none() {
            return Err(AppError::forbidden("Only members can invite others."));
        }
    }
    let target = sqlx::query(
        "SELECT id, username, display_name, bio, avatar_url, status_text, xp, favorite_games, created_at FROM users WHERE username = $1",
    )
    .bind(&uname)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(target) = target else {
        return Err(AppError::not_found("User not found."));
    };
    let member = serialize_user_row(&target)?;
    sqlx::query("INSERT INTO conversation_members (conversation_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING")
        .bind(conversation_id)
        .bind(member.id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;

    st.ws.send_to_users(&[member.id], "chat_invited", json!({ "conversation_id": conversation_id })).await;
    Ok(Json(json!({ "member": member })))
}

pub async fn remove_chat_member(
    State(st): State<AppState>,
    AuthUser(user): AuthUser,
    Path((conversation_id, member_id)): Path<(i32, i32)>,
) -> Result<Json<Value>, AppError> {
    let mut tx = st.pool.begin().await?;
    let row = sqlx::query("SELECT kind, squad_id, created_by FROM conversations WHERE id = $1")
        .bind(conversation_id)
        .fetch_optional(&mut *tx)
        .await?;
    let Some(r) = row else {
        return Err(AppError::not_found("Channel not found."));
    };
    if r.try_get::<String, _>("kind")? == "dm" {
        return Err(AppError::bad_request("Cannot remove members from a DM."));
    }
    if r.try_get::<Option<i32>, _>("created_by")?.unwrap_or(0) != user.id {
        return Err(AppError::forbidden("Only the channel creator can remove members."));
    }
    if member_id == user.id {
        return Err(AppError::bad_request("Cannot remove yourself."));
    }
    sqlx::query("DELETE FROM conversation_members WHERE conversation_id = $1 AND user_id = $2")
        .bind(conversation_id)
        .bind(member_id)
        .execute(&mut *tx)
        .await?;
    if let Some(sq_id) = r.try_get::<Option<i32>, _>("squad_id")? {
        sqlx::query("DELETE FROM squad_members WHERE squad_id = $1 AND user_id = $2")
            .bind(sq_id)
            .bind(member_id)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    st.ws.send_to_users(&[member_id], "chat_removed", json!({ "conversation_id": conversation_id })).await;
    Ok(Json(json!({ "removed": true })))
}

pub async fn leave_chat(
    State(st): State<AppState>,
    AuthUser(user): AuthUser,
    Path(conversation_id): Path<i32>,
) -> Result<Json<Value>, AppError> {
    let mut tx = st.pool.begin().await?;
    let row = sqlx::query("SELECT kind, squad_id FROM conversations WHERE id = $1")
        .bind(conversation_id)
        .fetch_optional(&mut *tx)
        .await?;
    let Some(r) = row else {
        return Err(AppError::not_found("Channel not found."));
    };
    if r.try_get::<String, _>("kind")? == "dm" {
        return Err(AppError::bad_request("Cannot leave a 1-on-1 DM."));
    }
    let sq_id: Option<i32> = r.try_get("squad_id")?;
    if let Some(sid) = sq_id {
        let oid: Option<i32> = sqlx::query_scalar("SELECT owner_id FROM squads WHERE id = $1")
            .bind(sid)
            .fetch_optional(&mut *tx)
            .await?;
        if oid == Some(user.id) {
            return Err(AppError::bad_request("Squad owner cannot leave. Delete the squad instead."));
        }
    }
    sqlx::query("DELETE FROM conversation_members WHERE conversation_id = $1 AND user_id = $2")
        .bind(conversation_id)
        .bind(user.id)
        .execute(&mut *tx)
        .await?;
    if let Some(sid) = sq_id {
        sqlx::query("DELETE FROM squad_members WHERE squad_id = $1 AND user_id = $2")
            .bind(sid)
            .bind(user.id)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    Ok(Json(json!({ "left": true })))
}

pub async fn pin_chat_message(
    State(st): State<AppState>,
    AuthUser(user): AuthUser,
    Path(conversation_id): Path<i32>,
    Json(body): Json<PinReq>,
) -> Result<Json<Value>, AppError> {
    let mut tx = st.pool.begin().await?;
    let row = sqlx::query("SELECT kind, created_by FROM conversations WHERE id = $1")
        .bind(conversation_id)
        .fetch_optional(&mut *tx)
        .await?;
    let Some(r) = row else {
        return Err(AppError::not_found("Channel not found."));
    };
    let kind: String = r.try_get("kind")?;
    if kind != "public" {
        let is_mem: Option<i32> = sqlx::query_scalar("SELECT 1 FROM conversation_members WHERE conversation_id = $1 AND user_id = $2")
            .bind(conversation_id)
            .bind(user.id)
            .fetch_optional(&mut *tx)
            .await?;
        if is_mem.is_none() {
            return Err(AppError::forbidden("Not a member of this channel."));
        }
    } else if r.try_get::<Option<i32>, _>("created_by")?.unwrap_or(0) != user.id {
        return Err(AppError::forbidden("Only the channel creator can pin in public channels."));
    }

    let pinned = if let Some(mid) = body.message_id {
        let mrow = sqlx::query(
            "SELECT m.id, m.content, u.username FROM messages m JOIN users u ON u.id = m.user_id WHERE m.id = $1 AND m.conversation_id = $2",
        )
        .bind(mid)
        .bind(conversation_id)
        .fetch_optional(&mut *tx)
        .await?;
        let Some(mr) = mrow else {
            return Err(AppError::not_found("Message not found in this channel."));
        };
        sqlx::query("UPDATE conversations SET pinned_message_id = $1 WHERE id = $2")
            .bind(mid)
            .bind(conversation_id)
            .execute(&mut *tx)
            .await?;
        let c: String = mr.try_get("content")?;
        json!({
            "id": mr.try_get::<i32, _>("id")?,
            "content": if c.is_empty() { "[Image]" } else { &c },
            "username": mr.try_get::<String, _>("username")?,
        })
    } else {
        sqlx::query("UPDATE conversations SET pinned_message_id = NULL WHERE id = $1")
            .bind(conversation_id)
            .execute(&mut *tx)
            .await?;
        Value::Null
    };

    let member_ids: Vec<i32> = if kind != "public" {
        sqlx::query_scalar("SELECT user_id FROM conversation_members WHERE conversation_id = $1")
            .bind(conversation_id)
            .fetch_all(&mut *tx)
            .await?
    } else {
        Vec::new()
    };
    tx.commit().await?;

    let payload = json!({ "conversation_id": conversation_id, "pinned_message": pinned });
    if kind == "public" {
        st.ws.broadcast("channel_pinned", payload.clone()).await;
    } else {
        st.ws.send_to_users(&member_ids, "channel_pinned", payload.clone()).await;
    }
    Ok(Json(payload))
}

pub async fn mark_chat_read(
    State(st): State<AppState>,
    AuthUser(user): AuthUser,
    Path(conversation_id): Path<i32>,
) -> Result<Json<Value>, AppError> {
    let mut tx = st.pool.begin().await?;
    let max_id: Option<i32> = sqlx::query_scalar("SELECT MAX(id) FROM messages WHERE conversation_id = $1")
        .bind(conversation_id)
        .fetch_one(&mut *tx)
        .await?;
    let max_val = max_id.unwrap_or(0);
    sqlx::query("UPDATE conversation_members SET last_read_id = $1 WHERE conversation_id = $2 AND user_id = $3 AND last_read_id < $1")
        .bind(max_val)
        .bind(conversation_id)
        .bind(user.id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    st.ws.send_to_users(&[user.id], "read_sync", json!({ "conversation_id": conversation_id })).await;
    Ok(Json(json!({ "ok": true })))
}

pub async fn list_conversation_messages(
    State(st): State<AppState>,
    OptionalUser(viewer): OptionalUser,
    Path(conversation_id): Path<i32>,
    Query(q): Query<MessagesQ>,
) -> Result<Json<Value>, AppError> {
    let viewer_id = viewer.map(|u| u.id).unwrap_or(-1);
    let limit = q.limit.unwrap_or(60).clamp(1, 100);

    let mut tx = st.pool.begin().await?;
    let kind: Option<String> = sqlx::query_scalar("SELECT kind FROM conversations WHERE id = $1")
        .bind(conversation_id)
        .fetch_optional(&mut *tx)
        .await?;
    let Some(kind) = kind else {
        return Err(AppError::not_found("Channel not found."));
    };
    if kind != "public" {
        if viewer_id <= 0 {
            return Err(AppError::forbidden("Not a member of this channel."));
        }
        let ok: Option<i32> = sqlx::query_scalar("SELECT 1 FROM conversation_members WHERE conversation_id = $1 AND user_id = $2")
            .bind(conversation_id)
            .bind(viewer_id)
            .fetch_optional(&mut *tx)
            .await?;
        if ok.is_none() {
            return Err(AppError::forbidden("Not a member of this channel."));
        }
    }

    let rows = sqlx::query(
        "SELECT m.id, m.conversation_id, m.content, m.image_url, m.reply_to_id, m.edited_at, m.created_at,
                u.id AS user_id, u.username, u.display_name, u.avatar_url,
                rm.content AS reply_content, ru.username AS reply_username
         FROM messages m
         JOIN users u ON u.id = m.user_id
         LEFT JOIN messages rm ON rm.id = m.reply_to_id
         LEFT JOIN users ru ON ru.id = rm.user_id
         WHERE m.conversation_id = $1 AND ($2::INT IS NULL OR m.id < $2)
         ORDER BY m.id DESC LIMIT $3",
    )
    .bind(conversation_id)
    .bind(q.before_id)
    .bind(limit)
    .fetch_all(&mut *tx)
    .await?;

    if viewer_id > 0 && !rows.is_empty() && kind != "public" && q.before_id.is_none() {
        let max_id = rows.iter().filter_map(|r| r.try_get::<i32, _>("id").ok()).max().unwrap_or(0);
        sqlx::query("UPDATE conversation_members SET last_read_id = $1 WHERE conversation_id = $2 AND user_id = $3 AND last_read_id < $1")
            .bind(max_id)
            .bind(conversation_id)
            .bind(viewer_id)
            .execute(&mut *tx)
            .await?;
    }

    let mut reactions_by_msg: HashMap<i32, Vec<Value>> = HashMap::new();
    if !rows.is_empty() {
        let msg_ids: Vec<i32> = rows.iter().filter_map(|r| r.try_get::<i32, _>("id").ok()).collect();
        let rrows = sqlx::query(
            "SELECT message_id, emoji, COUNT(*) AS cnt, SUM(CASE WHEN user_id = $1 THEN 1 ELSE 0 END)::BIGINT AS mine
             FROM message_reactions WHERE message_id = ANY($2) GROUP BY message_id, emoji",
        )
        .bind(viewer_id)
        .bind(&msg_ids)
        .fetch_all(&mut *tx)
        .await?;
        for rr in rrows {
            let mid: i32 = rr.try_get("message_id")?;
            let mine: Option<i64> = rr.try_get("mine")?;
            reactions_by_msg.entry(mid).or_default().push(json!({
                "emoji": rr.try_get::<String, _>("emoji")?,
                "count": rr.try_get::<i64, _>("cnt")?,
                "reacted_by_me": mine.unwrap_or(0) > 0,
            }));
        }
    }

    let mut messages = Vec::with_capacity(rows.len());
    for r in rows.iter().rev() {
        let mid: i32 = r.try_get("id")?;
        let reply_id: Option<i32> = r.try_get("reply_to_id")?;
        let reply_to = if let Some(rid) = reply_id {
            json!({
                "id": rid,
                "content": r.try_get::<Option<String>, _>("reply_content")?.unwrap_or_default(),
                "username": r.try_get::<Option<String>, _>("reply_username")?.unwrap_or_default(),
            })
        } else {
            Value::Null
        };
        let created: DateTime<Utc> = r.try_get("created_at")?;
        messages.push(json!({
            "id": mid,
            "conversation_id": r.try_get::<i32, _>("conversation_id")?,
            "content": r.try_get::<String, _>("content")?,
            "image_url": r.try_get::<String, _>("image_url")?,
            "edited_at": r.try_get::<String, _>("edited_at")?,
            "created_at": created.to_rfc3339(),
            "reply_to": reply_to,
            "reactions": reactions_by_msg.get(&mid).cloned().unwrap_or_default(),
            "author": {
                "id": r.try_get::<i32, _>("user_id")?,
                "username": r.try_get::<String, _>("username")?,
                "display_name": r.try_get::<String, _>("display_name")?,
                "avatar_url": r.try_get::<String, _>("avatar_url")?,
            }
        }));
    }

    let conv_info = fetch_single_conversation(&mut *tx, conversation_id, viewer_id).await?;
    let has_more = rows.len() as i64 == limit;
    tx.commit().await?;
    Ok(Json(json!({ "conversation": conv_info, "messages": messages, "has_more": has_more })))
}

pub async fn persist_and_dispatch_chat_message(
    pool: &PgPool,
    ws: &crate::ws::WsManager,
    conversation_id: i32,
    user: &UserPublic,
    content: &str,
    image_url: &str,
    reply_to_id: Option<i32>,
    client_nonce: Option<String>,
) -> Result<Value, AppError> {
    let clean_content: String = content.trim().chars().take(1000).collect();
    let clean_img = safe_media_url(image_url)?;
    if clean_content.is_empty() && clean_img.is_empty() {
        return Err(AppError::bad_request("Message cannot be empty."));
    }

    let mut tx: Transaction<'_, Postgres> = pool.begin().await?;
    let kind: Option<String> = sqlx::query_scalar("SELECT kind FROM conversations WHERE id = $1")
        .bind(conversation_id)
        .fetch_optional(&mut *tx)
        .await?;
    let Some(kind) = kind else {
        return Err(AppError::not_found("Channel not found."));
    };
    if kind != "public" {
        let is_mem: Option<i32> = sqlx::query_scalar("SELECT 1 FROM conversation_members WHERE conversation_id = $1 AND user_id = $2")
            .bind(conversation_id)
            .bind(user.id)
            .fetch_optional(&mut *tx)
            .await?;
        if is_mem.is_none() {
            return Err(AppError::forbidden("Not a member of this channel."));
        }
        if kind == "dm" {
            let other: Option<i32> = sqlx::query_scalar(
                "SELECT user_id FROM conversation_members WHERE conversation_id = $1 AND user_id != $2 LIMIT 1",
            )
            .bind(conversation_id)
            .bind(user.id)
            .fetch_optional(&mut *tx)
            .await?;
            if let Some(oid) = other {
                let blk: Option<i32> = sqlx::query_scalar(
                    "SELECT 1 FROM blocks WHERE (blocker_id = $1 AND blocked_id = $2) OR (blocker_id = $2 AND blocked_id = $1)",
                )
                .bind(user.id)
                .bind(oid)
                .fetch_optional(&mut *tx)
                .await?;
                if blk.is_some() {
                    return Err(AppError::forbidden("Messaging is blocked between these accounts."));
                }
            }
        }
    }

    let (valid_reply_id, reply_obj) = if let Some(rid) = reply_to_id {
        let rr = sqlx::query(
            "SELECT m.id, m.content, u.username FROM messages m JOIN users u ON u.id = m.user_id WHERE m.id = $1 AND m.conversation_id = $2",
        )
        .bind(rid)
        .bind(conversation_id)
        .fetch_optional(&mut *tx)
        .await?;
        if let Some(r) = rr {
            let id_val: i32 = r.try_get("id")?;
            (
                Some(id_val),
                json!({
                    "id": id_val,
                    "content": r.try_get::<String, _>("content")?,
                    "username": r.try_get::<String, _>("username")?,
                }),
            )
        } else {
            (None, Value::Null)
        }
    } else {
        (None, Value::Null)
    };

    let inserted = sqlx::query(
        "INSERT INTO messages (conversation_id, user_id, content, image_url, reply_to_id) VALUES ($1, $2, $3, $4, $5) RETURNING id, created_at",
    )
    .bind(conversation_id)
    .bind(user.id)
    .bind(&clean_content)
    .bind(&clean_img)
    .bind(valid_reply_id)
    .fetch_one(&mut *tx)
    .await?;
    let mid: i32 = inserted.try_get("id")?;
    let created: DateTime<Utc> = inserted.try_get("created_at")?;

    award_xp_tx(&mut tx, user.id, 2).await?;
    if kind != "public" {
        sqlx::query("UPDATE conversation_members SET last_read_id = $1 WHERE conversation_id = $2 AND user_id = $3")
            .bind(mid)
            .bind(conversation_id)
            .bind(user.id)
            .execute(&mut *tx)
            .await?;
    }

    let mut member_ids = Vec::new();
    let mut notifs = Vec::new();
    if kind != "public" {
        member_ids = sqlx::query_scalar("SELECT user_id FROM conversation_members WHERE conversation_id = $1")
            .bind(conversation_id)
            .fetch_all(&mut *tx)
            .await?;
        if kind == "dm" {
            let ntxt = format!("New message from @{}", user.username);
            for &m_id in &member_ids {
                if let Some(n) = insert_notif_tx(&mut tx, m_id, user.id, "dm", &ntxt, conversation_id, &user.username).await? {
                    notifs.push(n);
                }
            }
        }
    }
    tx.commit().await?;

    let msg_payload = json!({
        "id": mid,
        "conversation_id": conversation_id,
        "kind": kind,
        "content": clean_content,
        "image_url": clean_img,
        "edited_at": "",
        "reply_to": reply_obj,
        "reactions": [],
        "client_nonce": client_nonce,
        "created_at": created.to_rfc3339(),
        "author": {
            "id": user.id,
            "username": user.username,
            "display_name": user.display_name,
            "avatar_url": user.avatar_url,
        }
    });

    if kind == "public" {
        ws.broadcast("chat_message", msg_payload.clone()).await;
    } else {
        ws.send_to_users(&member_ids, "chat_message", msg_payload.clone()).await;
        for n in notifs {
            push_notification(ws, Some(n)).await;
        }
    }
    Ok(msg_payload)
}

pub async fn send_conversation_message(
    State(st): State<AppState>,
    AuthUser(user): AuthUser,
    Path(conversation_id): Path<i32>,
    Json(body): Json<SendMsgReq>,
) -> Result<(StatusCode, Json<Value>), AppError> {
    let msg = persist_and_dispatch_chat_message(
        &st.pool,
        &st.ws,
        conversation_id,
        &user,
        &body.content,
        &body.image_url,
        body.reply_to_id,
        body.client_nonce,
    )
    .await?;
    Ok((StatusCode::CREATED, Json(json!({ "message": msg }))))
}

pub async fn edit_conversation_message(
    State(st): State<AppState>,
    AuthUser(user): AuthUser,
    Path((conversation_id, message_id)): Path<(i32, i32)>,
    Json(body): Json<EditMsgReq>,
) -> Result<Json<Value>, AppError> {
    let content: String = body.content.trim().chars().take(1000).collect();
    if content.is_empty() {
        return Err(AppError::bad_request("Message content cannot be empty."));
    }
    let now_iso = Utc::now().to_rfc3339();
    let mut tx = st.pool.begin().await?;
    let row = sqlx::query("SELECT user_id FROM messages WHERE id = $1 AND conversation_id = $2")
        .bind(message_id)
        .bind(conversation_id)
        .fetch_optional(&mut *tx)
        .await?;
    let Some(r) = row else {
        return Err(AppError::not_found("Message not found."));
    };
    if r.try_get::<i32, _>("user_id")? != user.id {
        return Err(AppError::forbidden("You can only edit your own messages."));
    }
    let kind: String = sqlx::query_scalar("SELECT kind FROM conversations WHERE id = $1")
        .bind(conversation_id)
        .fetch_one(&mut *tx)
        .await?;
    sqlx::query("UPDATE messages SET content = $1, edited_at = $2 WHERE id = $3")
        .bind(&content)
        .bind(&now_iso)
        .bind(message_id)
        .execute(&mut *tx)
        .await?;
    let member_ids: Vec<i32> = if kind != "public" {
        sqlx::query_scalar("SELECT user_id FROM conversation_members WHERE conversation_id = $1")
            .bind(conversation_id)
            .fetch_all(&mut *tx)
            .await?
    } else {
        Vec::new()
    };
    tx.commit().await?;

    let payload = json!({
        "conversation_id": conversation_id,
        "message_id": message_id,
        "content": content,
        "edited_at": now_iso,
    });
    if kind == "public" {
        st.ws.broadcast("message_edited", payload.clone()).await;
    } else {
        st.ws.send_to_users(&member_ids, "message_edited", payload.clone()).await;
    }
    Ok(Json(payload))
}

pub async fn delete_conversation_message(
    State(st): State<AppState>,
    AuthUser(user): AuthUser,
    Path((conversation_id, message_id)): Path<(i32, i32)>,
) -> Result<Json<Value>, AppError> {
    let mut tx = st.pool.begin().await?;
    let owner_id: Option<i32> = sqlx::query_scalar("SELECT user_id FROM messages WHERE id = $1 AND conversation_id = $2")
        .bind(message_id)
        .bind(conversation_id)
        .fetch_optional(&mut *tx)
        .await?;
    let Some(oid) = owner_id else {
        return Err(AppError::not_found("Message not found."));
    };
    if oid != user.id {
        return Err(AppError::forbidden("You can only delete your own messages."));
    }
    let kind: String = sqlx::query_scalar("SELECT kind FROM conversations WHERE id = $1")
        .bind(conversation_id)
        .fetch_one(&mut *tx)
        .await?;
    let unpinned = sqlx::query("UPDATE conversations SET pinned_message_id = NULL WHERE id = $1 AND pinned_message_id = $2")
        .bind(conversation_id)
        .bind(message_id)
        .execute(&mut *tx)
        .await?
        .rows_affected() > 0;
    sqlx::query("DELETE FROM messages WHERE id = $1")
        .bind(message_id)
        .execute(&mut *tx)
        .await?;
    let member_ids: Vec<i32> = if kind != "public" {
        sqlx::query_scalar("SELECT user_id FROM conversation_members WHERE conversation_id = $1")
            .bind(conversation_id)
            .fetch_all(&mut *tx)
            .await?
    } else {
        Vec::new()
    };
    tx.commit().await?;

    let payload = json!({ "conversation_id": conversation_id, "message_id": message_id });
    let pin_payload = json!({ "conversation_id": conversation_id, "pinned_message": Value::Null });
    if kind == "public" {
        st.ws.broadcast("message_deleted", payload).await;
        if unpinned {
            st.ws.broadcast("channel_pinned", pin_payload).await;
        }
    } else {
        st.ws.send_to_users(&member_ids, "message_deleted", payload).await;
        if unpinned {
            st.ws.send_to_users(&member_ids, "channel_pinned", pin_payload).await;
        }
    }
    Ok(Json(json!({ "deleted": true })))
}

pub async fn react_conversation_message(
    State(st): State<AppState>,
    AuthUser(user): AuthUser,
    Path((conversation_id, message_id)): Path<(i32, i32)>,
    Json(body): Json<ReactReq>,
) -> Result<Json<Value>, AppError> {
    let emoji = body.emoji.trim().to_string();
    if !ALLOWED_REACTIONS.contains(&emoji.as_str()) {
        return Err(AppError::bad_request("Unsupported reaction emoji."));
    }

    let mut tx = st.pool.begin().await?;
    let kind: Option<String> = sqlx::query_scalar("SELECT kind FROM conversations WHERE id = $1")
        .bind(conversation_id)
        .fetch_optional(&mut *tx)
        .await?;
    let Some(kind) = kind else {
        return Err(AppError::not_found("Channel not found."));
    };
    if kind != "public" {
        let ok: Option<i32> = sqlx::query_scalar("SELECT 1 FROM conversation_members WHERE conversation_id = $1 AND user_id = $2")
            .bind(conversation_id)
            .bind(user.id)
            .fetch_optional(&mut *tx)
            .await?;
        if ok.is_none() {
            return Err(AppError::forbidden("Not a member of this channel."));
        }
        if kind == "dm" {
            let other: Option<i32> = sqlx::query_scalar(
                "SELECT user_id FROM conversation_members WHERE conversation_id = $1 AND user_id != $2 LIMIT 1",
            )
            .bind(conversation_id)
            .bind(user.id)
            .fetch_optional(&mut *tx)
            .await?;
            if let Some(oid) = other {
                let blk: Option<i32> = sqlx::query_scalar(
                    "SELECT 1 FROM blocks WHERE (blocker_id = $1 AND blocked_id = $2) OR (blocker_id = $2 AND blocked_id = $1)",
                )
                .bind(user.id)
                .bind(oid)
                .fetch_optional(&mut *tx)
                .await?;
                if blk.is_some() {
                    return Err(AppError::forbidden("Messaging is blocked between these accounts."));
                }
            }
        }
    }
    let exists: Option<i32> = sqlx::query_scalar("SELECT id FROM messages WHERE id = $1 AND conversation_id = $2")
        .bind(message_id)
        .bind(conversation_id)
        .fetch_optional(&mut *tx)
        .await?;
    if exists.is_none() {
        return Err(AppError::not_found("Message not found."));
    }

    let deleted = sqlx::query("DELETE FROM message_reactions WHERE message_id = $1 AND user_id = $2 AND emoji = $3")
        .bind(message_id)
        .bind(user.id)
        .bind(&emoji)
        .execute(&mut *tx)
        .await?
        .rows_affected();
    let reacted = if deleted > 0 {
        false
    } else {
        sqlx::query("INSERT INTO message_reactions (message_id, user_id, emoji) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING")
            .bind(message_id)
            .bind(user.id)
            .bind(&emoji)
            .execute(&mut *tx)
            .await?;
        true
    };

    let sum_rows = sqlx::query("SELECT emoji, COUNT(*) AS cnt FROM message_reactions WHERE message_id = $1 GROUP BY emoji")
        .bind(message_id)
        .fetch_all(&mut *tx)
        .await?;
    let summary: Vec<Value> = sum_rows
        .iter()
        .map(|r| Ok(json!({ "emoji": r.try_get::<String, _>("emoji")?, "count": r.try_get::<i64, _>("cnt")? })))
        .collect::<Result<Vec<_>, sqlx::Error>>()?;

    let member_ids: Vec<i32> = if kind != "public" {
        sqlx::query_scalar("SELECT user_id FROM conversation_members WHERE conversation_id = $1")
            .bind(conversation_id)
            .fetch_all(&mut *tx)
            .await?
    } else {
        Vec::new()
    };
    tx.commit().await?;

    let payload = json!({
        "conversation_id": conversation_id,
        "message_id": message_id,
        "actor_id": user.id,
        "emoji": emoji,
        "reacted": reacted,
        "reactions": summary,
    });
    if kind == "public" {
        st.ws.broadcast("message_reacted", payload.clone()).await;
    } else {
        st.ws.send_to_users(&member_ids, "message_reacted", payload.clone()).await;
    }
    Ok(Json(payload))
}
