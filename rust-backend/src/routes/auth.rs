//! Authentication, gamer profiles, follows, and blocks routes.

use axum::{
    extract::{Path, Query, State},
    http::StatusCode,
    Json,
};
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::Row;

use crate::error::AppError;
use crate::security::{create_token, hash_password, verify_password};
use crate::state::{
    insert_notif_tx, push_notification, safe_media_url, serialize_post_row,
    serialize_user_row, valid_username, AppState, AuthUser, OptionalUser,
};

const TTL_SECS: i64 = 7 * 86400;

#[derive(Deserialize)]
pub struct RegisterReq {
    pub username: String,
    pub password: String,
    #[serde(default)]
    pub display_name: String,
    #[serde(default)]
    pub bio: String,
}

#[derive(Deserialize)]
pub struct LoginReq {
    pub username: String,
    pub password: String,
}

#[derive(Deserialize)]
pub struct UpdateMeReq {
    pub display_name: Option<String>,
    pub bio: Option<String>,
    pub favorite_games: Option<String>,
    pub avatar_url: Option<String>,
    pub status_text: Option<String>,
}

#[derive(Deserialize)]
pub struct SearchUsersQ {
    #[serde(default)]
    pub q: String,
}

#[derive(Deserialize)]
pub struct PaginationQ {
    pub limit: Option<i64>,
    pub offset: Option<i64>,
}

pub async fn register(
    State(st): State<AppState>,
    Json(body): Json<RegisterReq>,
) -> Result<(StatusCode, Json<Value>), AppError> {
    let username = body.username.trim().to_lowercase();
    if !valid_username(&username) {
        return Err(AppError::bad_request("Username must be 3-24 letters, numbers, or underscores."));
    }
    if body.password.len() < 6 || body.password.len() > 128 {
        return Err(AppError::bad_request("Password must be 6-128 characters."));
    }
    let display_name = {
        let d = body.display_name.trim();
        if d.is_empty() { username.clone() } else { d.chars().take(48).collect() }
    };
    let bio: String = body.bio.trim().chars().take(200).collect();

    let mut tx = st.pool.begin().await?;
    let exists: Option<i32> = sqlx::query_scalar("SELECT id FROM users WHERE username = $1")
        .bind(&username)
        .fetch_optional(&mut *tx)
        .await?;
    if exists.is_some() {
        return Err(AppError::conflict("Username is already taken."));
    }

    let pw_hash = hash_password(&body.password);
    let row = sqlx::query(
        "INSERT INTO users (username, display_name, bio, password_hash) VALUES ($1, $2, $3, $4) RETURNING id, username, display_name, bio, avatar_url, status_text, xp, favorite_games, created_at",
    )
    .bind(&username)
    .bind(&display_name)
    .bind(&bio)
    .bind(&pw_hash)
    .fetch_one(&mut *tx)
    .await?;

    tx.commit().await?;
    let user = serialize_user_row(&row)?;
    let token = create_token(user.id, &user.username, &st.auth_secret, TTL_SECS);
    Ok((StatusCode::CREATED, Json(json!({ "token": token, "user": user }))))
}

pub async fn login(
    State(st): State<AppState>,
    Json(body): Json<LoginReq>,
) -> Result<Json<Value>, AppError> {
    let username = body.username.trim().to_lowercase();
    let row = sqlx::query(
        "SELECT id, username, display_name, bio, avatar_url, status_text, password_hash, xp, favorite_games, created_at FROM users WHERE username = $1",
    )
    .bind(&username)
    .fetch_optional(&st.pool)
    .await?;

    let Some(r) = row else {
        return Err(AppError::unauthorized("Invalid username or password."));
    };
    let pw_hash: String = r.try_get("password_hash")?;
    if !verify_password(&body.password, &pw_hash) {
        return Err(AppError::unauthorized("Invalid username or password."));
    }
    let user = serialize_user_row(&r)?;
    let token = create_token(user.id, &user.username, &st.auth_secret, TTL_SECS);
    Ok(Json(json!({ "token": token, "user": user })))
}

pub async fn me(AuthUser(user): AuthUser) -> Json<Value> {
    Json(json!({ "user": user }))
}

pub async fn update_me(
    State(st): State<AppState>,
    AuthUser(user): AuthUser,
    Json(body): Json<UpdateMeReq>,
) -> Result<Json<Value>, AppError> {
    let display_name = match body.display_name {
        Some(v) => {
            let s = v.trim();
            if s.is_empty() { user.username.clone() } else { s.chars().take(48).collect() }
        }
        None => user.display_name.clone(),
    };
    let bio: String = body.bio.map(|v| v.trim().chars().take(200).collect()).unwrap_or(user.bio);
    let favs: String = body.favorite_games.map(|v| v.trim().chars().take(120).collect()).unwrap_or(user.favorite_games);
    let status_text: String = body.status_text.map(|v| v.trim().chars().take(64).collect()).unwrap_or(user.status_text);
    let avatar_url = match body.avatar_url {
        Some(v) => safe_media_url(&v)?,
        None => user.avatar_url,
    };

    let row = sqlx::query(
        "UPDATE users SET display_name = $1, bio = $2, favorite_games = $3, avatar_url = $4, status_text = $5 WHERE id = $6 RETURNING id, username, display_name, bio, avatar_url, status_text, xp, favorite_games, created_at",
    )
    .bind(&display_name)
    .bind(&bio)
    .bind(&favs)
    .bind(&avatar_url)
    .bind(&status_text)
    .bind(user.id)
    .fetch_one(&st.pool)
    .await?;

    Ok(Json(json!({ "user": serialize_user_row(&row)? })))
}

pub async fn search_users(
    State(st): State<AppState>,
    OptionalUser(viewer): OptionalUser,
    Query(q): Query<SearchUsersQ>,
) -> Result<Json<Value>, AppError> {
    let viewer_id = viewer.map(|u| u.id).unwrap_or(-1);
    let term = format!("%{}%", q.q.trim().chars().take(48).collect::<String>().to_lowercase());
    let rows = sqlx::query(
        "SELECT id, username, display_name, bio, avatar_url, status_text, xp, favorite_games, created_at
         FROM users WHERE id != $1
           AND ($1 <= 0 OR id NOT IN (SELECT blocked_id FROM blocks WHERE blocker_id = $1 UNION SELECT blocker_id FROM blocks WHERE blocked_id = $1))
           AND (LOWER(username) LIKE $2 OR LOWER(display_name) LIKE $3)
         ORDER BY id DESC LIMIT 25",
    )
    .bind(viewer_id)
    .bind(&term)
    .bind(&term)
    .fetch_all(&st.pool)
    .await?;

    let users = rows.iter().map(serialize_user_row).collect::<Result<Vec<_>, _>>()?;
    Ok(Json(json!({ "users": users })))
}

pub async fn get_profile(
    State(st): State<AppState>,
    OptionalUser(viewer): OptionalUser,
    Path(username): Path<String>,
) -> Result<Json<Value>, AppError> {
    let uname = username.trim().to_lowercase();
    let viewer_id = viewer.map(|u| u.id).unwrap_or(-1);

    let row = sqlx::query(
        "SELECT u.id, u.username, u.display_name, u.bio, u.avatar_url, u.status_text, u.xp, u.favorite_games, u.created_at,
                (SELECT COUNT(*) FROM follows f1 WHERE f1.following_id = u.id) AS followers_count,
                (SELECT COUNT(*) FROM follows f2 WHERE f2.follower_id = u.id) AS following_count,
                (SELECT COUNT(*) FROM posts p WHERE p.user_id = u.id) AS posts_count,
                EXISTS(SELECT 1 FROM follows f3 WHERE f3.follower_id = $1 AND f3.following_id = u.id) AS is_following,
                EXISTS(SELECT 1 FROM blocks b WHERE b.blocker_id = $2 AND b.blocked_id = u.id) AS is_blocked
         FROM users u WHERE u.username = $3",
    )
    .bind(viewer_id)
    .bind(viewer_id)
    .bind(&uname)
    .fetch_optional(&st.pool)
    .await?;

    let Some(r) = row else {
        return Err(AppError::not_found("User not found."));
    };
    let u = serialize_user_row(&r)?;
    let followers_count: i64 = r.try_get("followers_count")?;
    let following_count: i64 = r.try_get("following_count")?;
    let posts_count: i64 = r.try_get("posts_count")?;
    let is_following: bool = r.try_get("is_following")?;
    let is_blocked: bool = r.try_get("is_blocked")?;

    Ok(Json(json!({
        "profile": {
            "id": u.id,
            "username": u.username,
            "display_name": u.display_name,
            "bio": u.bio,
            "avatar_url": u.avatar_url,
            "status_text": u.status_text,
            "xp": u.xp,
            "level": u.level,
            "xp_progress": u.xp_progress,
            "favorite_games": u.favorite_games,
            "created_at": u.created_at,
            "followers_count": followers_count,
            "following_count": following_count,
            "posts_count": posts_count,
            "is_following": is_following,
            "is_blocked": is_blocked,
        }
    })))
}

pub async fn get_user_posts(
    State(st): State<AppState>,
    OptionalUser(viewer): OptionalUser,
    Path(username): Path<String>,
    Query(pg): Query<PaginationQ>,
) -> Result<Json<Value>, AppError> {
    let uname = username.trim().to_lowercase();
    let viewer_id = viewer.map(|u| u.id).unwrap_or(-1);
    let limit = pg.limit.unwrap_or(20).clamp(1, 50);
    let offset = pg.offset.unwrap_or(0).max(0);

    let target_id: Option<i32> = sqlx::query_scalar("SELECT id FROM users WHERE username = $1")
        .bind(&uname)
        .fetch_optional(&st.pool)
        .await?;
    let Some(tid) = target_id else {
        return Err(AppError::not_found("User not found."));
    };
    if viewer_id > 0 {
        let blocked: Option<i32> = sqlx::query_scalar(
            "SELECT 1 FROM blocks WHERE (blocker_id = $1 AND blocked_id = $2) OR (blocker_id = $2 AND blocked_id = $1)",
        )
        .bind(viewer_id)
        .bind(tid)
        .fetch_optional(&st.pool)
        .await?;
        if blocked.is_some() {
            return Ok(Json(json!({ "posts": [] })));
        }
    }

    let rows = sqlx::query(
        "SELECT p.id, p.user_id, p.content, p.image_url, p.game_tag, p.edited_at, p.created_at,
                u.username, u.display_name, u.avatar_url, u.xp,
                (SELECT COUNT(*) FROM likes l WHERE l.post_id = p.id) AS like_count,
                (SELECT COUNT(*) FROM comments c WHERE c.post_id = p.id) AS comment_count,
                EXISTS(SELECT 1 FROM likes l WHERE l.post_id = p.id AND l.user_id = $1) AS liked_by_me,
                EXISTS(SELECT 1 FROM bookmarks b WHERE b.post_id = p.id AND b.user_id = $2) AS bookmarked_by_me
         FROM posts p JOIN users u ON u.id = p.user_id
         WHERE p.user_id = $3 ORDER BY p.id DESC LIMIT $4 OFFSET $5",
    )
    .bind(viewer_id)
    .bind(viewer_id)
    .bind(tid)
    .bind(limit)
    .bind(offset)
    .fetch_all(&st.pool)
    .await?;

    let posts = rows.iter().map(serialize_post_row).collect::<Result<Vec<_>, _>>()?;
    Ok(Json(json!({ "posts": posts })))
}

pub async fn get_user_followers(
    State(st): State<AppState>,
    Path(username): Path<String>,
) -> Result<Json<Value>, AppError> {
    let uname = username.trim().to_lowercase();
    let rows = sqlx::query(
        "SELECT u.id, u.username, u.display_name, u.bio, u.avatar_url, u.status_text, u.xp, u.favorite_games, u.created_at
         FROM follows f JOIN users target ON target.id = f.following_id AND target.username = $1
         JOIN users u ON u.id = f.follower_id ORDER BY u.id DESC LIMIT 50",
    )
    .bind(&uname)
    .fetch_all(&st.pool)
    .await?;
    let users = rows.iter().map(serialize_user_row).collect::<Result<Vec<_>, _>>()?;
    Ok(Json(json!({ "users": users })))
}

pub async fn get_user_following(
    State(st): State<AppState>,
    Path(username): Path<String>,
) -> Result<Json<Value>, AppError> {
    let uname = username.trim().to_lowercase();
    let rows = sqlx::query(
        "SELECT u.id, u.username, u.display_name, u.bio, u.avatar_url, u.status_text, u.xp, u.favorite_games, u.created_at
         FROM follows f JOIN users src ON src.id = f.follower_id AND src.username = $1
         JOIN users u ON u.id = f.following_id ORDER BY u.id DESC LIMIT 50",
    )
    .bind(&uname)
    .fetch_all(&st.pool)
    .await?;
    let users = rows.iter().map(serialize_user_row).collect::<Result<Vec<_>, _>>()?;
    Ok(Json(json!({ "users": users })))
}

pub async fn toggle_follow(
    State(st): State<AppState>,
    AuthUser(user): AuthUser,
    Path(username): Path<String>,
) -> Result<Json<Value>, AppError> {
    let uname = username.trim().to_lowercase();
    let mut tx = st.pool.begin().await?;
    let tid: Option<i32> = sqlx::query_scalar("SELECT id FROM users WHERE username = $1")
        .bind(&uname)
        .fetch_optional(&mut *tx)
        .await?;
    let Some(tid) = tid else {
        return Err(AppError::not_found("User not found."));
    };
    if tid == user.id {
        return Err(AppError::bad_request("You cannot follow yourself."));
    }

    let deleted = sqlx::query("DELETE FROM follows WHERE follower_id = $1 AND following_id = $2")
        .bind(user.id)
        .bind(tid)
        .execute(&mut *tx)
        .await?
        .rows_affected();

    let (following, notif) = if deleted > 0 {
        (false, None)
    } else {
        let ins = sqlx::query("INSERT INTO follows (follower_id, following_id) VALUES ($1, $2) ON CONFLICT DO NOTHING")
            .bind(user.id)
            .bind(tid)
            .execute(&mut *tx)
            .await?;
        let n = if ins.rows_affected() > 0 {
            let exists: Option<i32> = sqlx::query_scalar(
                "SELECT id FROM notifications WHERE user_id = $1 AND actor_id = $2 AND kind = 'follow' LIMIT 1",
            )
            .bind(tid)
            .bind(user.id)
            .fetch_optional(&mut *tx)
            .await?;
            if exists.is_none() {
                let txt = format!("@{} followed you", user.username);
                insert_notif_tx(&mut tx, tid, user.id, "follow", &txt, user.id, &user.username).await?
            } else {
                None
            }
        } else {
            None
        };
        (true, n)
    };

    let followers_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM follows WHERE following_id = $1")
        .bind(tid)
        .fetch_one(&mut *tx)
        .await?;
    tx.commit().await?;
    push_notification(&st.ws, notif).await;
    Ok(Json(json!({ "following": following, "followers_count": followers_count })))
}

pub async fn toggle_block(
    State(st): State<AppState>,
    AuthUser(user): AuthUser,
    Path(username): Path<String>,
) -> Result<Json<Value>, AppError> {
    let uname = username.trim().to_lowercase();
    let mut tx = st.pool.begin().await?;
    let tid: Option<i32> = sqlx::query_scalar("SELECT id FROM users WHERE username = $1")
        .bind(&uname)
        .fetch_optional(&mut *tx)
        .await?;
    let Some(tid) = tid else {
        return Err(AppError::not_found("User not found."));
    };
    if tid == user.id {
        return Err(AppError::bad_request("Cannot block yourself."));
    }

    let deleted = sqlx::query("DELETE FROM blocks WHERE blocker_id = $1 AND blocked_id = $2")
        .bind(user.id)
        .bind(tid)
        .execute(&mut *tx)
        .await?
        .rows_affected();

    let blocked = if deleted > 0 {
        false
    } else {
        sqlx::query("INSERT INTO blocks (blocker_id, blocked_id) VALUES ($1, $2) ON CONFLICT DO NOTHING")
            .bind(user.id)
            .bind(tid)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM follows WHERE follower_id = $1 AND following_id = $2")
            .bind(user.id)
            .bind(tid)
            .execute(&mut *tx)
            .await?;
        true
    };
    tx.commit().await?;
    Ok(Json(json!({ "blocked": blocked })))
}
