//! Feed posts, post editing/deletion, likes, bookmarks, and comments routes.

use axum::{
    extract::{Path, Query, State},
    http::StatusCode,
    Json,
};
use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::Row;

use crate::error::AppError;
use crate::state::{
    award_xp_tx, insert_notif_tx, push_notification, safe_media_url, serialize_post_row, AppState,
    AuthUser, OptionalUser,
};

const POST_SELECT: &str = "
SELECT p.id, p.user_id, p.content, p.image_url, p.game_tag, p.edited_at, p.created_at,
       u.username, u.display_name, u.avatar_url, u.xp,
       (SELECT COUNT(*) FROM likes l WHERE l.post_id = p.id) AS like_count,
       (SELECT COUNT(*) FROM comments c WHERE c.post_id = p.id) AS comment_count,
       EXISTS(SELECT 1 FROM likes l WHERE l.post_id = p.id AND l.user_id = $1) AS liked_by_me,
       EXISTS(SELECT 1 FROM bookmarks b WHERE b.post_id = p.id AND b.user_id = $2) AS bookmarked_by_me
FROM posts p
JOIN users u ON u.id = p.user_id";

#[derive(Deserialize)]
pub struct ListPostsQ {
    pub limit: Option<i64>,
    pub offset: Option<i64>,
    #[serde(default = "default_feed")]
    pub feed: String,
    pub game: Option<String>,
    pub q: Option<String>,
}
fn default_feed() -> String { "all".to_string() }

#[derive(Deserialize)]
pub struct CreatePostReq {
    #[serde(default)]
    pub content: String,
    #[serde(default)]
    pub image_url: String,
    #[serde(default = "default_game")]
    pub game_tag: String,
}
fn default_game() -> String { "General".to_string() }

#[derive(Deserialize)]
pub struct UpdatePostReq {
    pub content: String,
    pub game_tag: Option<String>,
}

#[derive(Deserialize)]
pub struct CommentReq {
    pub content: String,
}

#[derive(Deserialize)]
pub struct BookmarkQ {
    pub limit: Option<i64>,
    pub offset: Option<i64>,
}

async fn fetch_post_by_id<'e, E: sqlx::PgExecutor<'e>>(
    exec: E,
    post_id: i32,
    viewer_id: i32,
) -> Result<Option<Value>, sqlx::Error> {
    let sql = format!("{POST_SELECT} WHERE p.id = $3");
    let row = sqlx::query(&sql)
        .bind(viewer_id)
        .bind(viewer_id)
        .bind(post_id)
        .fetch_optional(exec)
        .await?;
    row.as_ref().map(serialize_post_row).transpose()
}

pub async fn list_posts(
    State(st): State<AppState>,
    OptionalUser(viewer): OptionalUser,
    Query(q): Query<ListPostsQ>,
) -> Result<Json<Value>, AppError> {
    if q.feed == "following" && viewer.is_none() {
        return Ok(Json(json!({ "posts": [] })));
    }
    let viewer_id = viewer.as_ref().map(|u| u.id).unwrap_or(-1);
    let limit = q.limit.unwrap_or(25).clamp(1, 100);
    let offset = q.offset.unwrap_or(0).max(0);
    let game_filter = q.game.as_deref().map(str::trim).filter(|g| !g.is_empty() && !g.eq_ignore_ascii_case("all"));
    let search_q = q.q.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(|s| format!("%{}%", s.to_lowercase()));

    let rows = sqlx::query(
        "SELECT p.id, p.user_id, p.content, p.image_url, p.game_tag, p.edited_at, p.created_at,
                u.username, u.display_name, u.avatar_url, u.xp,
                (SELECT COUNT(*) FROM likes l WHERE l.post_id = p.id) AS like_count,
                (SELECT COUNT(*) FROM comments c WHERE c.post_id = p.id) AS comment_count,
                EXISTS(SELECT 1 FROM likes l WHERE l.post_id = p.id AND l.user_id = $1) AS liked_by_me,
                EXISTS(SELECT 1 FROM bookmarks b WHERE b.post_id = p.id AND b.user_id = $2) AS bookmarked_by_me
         FROM posts p JOIN users u ON u.id = p.user_id
         WHERE ($1 <= 0 OR p.user_id NOT IN (SELECT blocked_id FROM blocks WHERE blocker_id = $1 UNION SELECT blocker_id FROM blocks WHERE blocked_id = $1))
           AND ($3 <> 'following' OR p.user_id = $1 OR p.user_id IN (SELECT following_id FROM follows WHERE follower_id = $1))
           AND ($4::text IS NULL OR LOWER(p.game_tag) = LOWER($4))
           AND ($5::text IS NULL OR LOWER(p.content) LIKE $5 OR LOWER(u.username) LIKE $5)
         ORDER BY p.id DESC LIMIT $6 OFFSET $7",
    )
    .bind(viewer_id)
    .bind(viewer_id)
    .bind(&q.feed)
    .bind(game_filter)
    .bind(search_q)
    .bind(limit)
    .bind(offset)
    .fetch_all(&st.pool)
    .await?;

    let posts = rows.iter().map(serialize_post_row).collect::<Result<Vec<_>, _>>()?;
    Ok(Json(json!({ "posts": posts })))
}

pub async fn get_post(
    State(st): State<AppState>,
    OptionalUser(viewer): OptionalUser,
    Path(post_id): Path<i32>,
) -> Result<Json<Value>, AppError> {
    let viewer_id = viewer.as_ref().map(|u| u.id).unwrap_or(-1);
    let Some(post) = fetch_post_by_id(&st.pool, post_id, viewer_id).await? else {
        return Err(AppError::not_found("Post not found."));
    };
    let author_id = post["author"]["id"].as_i64().unwrap_or(0) as i32;
    if viewer_id > 0 {
        let blk: Option<i32> = sqlx::query_scalar(
            "SELECT 1 FROM blocks WHERE (blocker_id = $1 AND blocked_id = $2) OR (blocker_id = $2 AND blocked_id = $1)",
        )
        .bind(viewer_id)
        .bind(author_id)
        .fetch_optional(&st.pool)
        .await?;
        if blk.is_some() {
            return Err(AppError::not_found("Post not found."));
        }
    }
    Ok(Json(json!({ "post": post })))
}

pub async fn create_post(
    State(st): State<AppState>,
    AuthUser(user): AuthUser,
    Json(body): Json<CreatePostReq>,
) -> Result<(StatusCode, Json<Value>), AppError> {
    let content: String = body.content.trim().chars().take(500).collect();
    let image_url = safe_media_url(&body.image_url)?;
    if content.is_empty() && image_url.is_empty() {
        return Err(AppError::bad_request("Post must include text or an image."));
    }
    let game_tag: String = {
        let g = body.game_tag.trim();
        if g.is_empty() { "General".to_string() } else { g.chars().take(32).collect() }
    };

    let mut tx = st.pool.begin().await?;
    let pid: i32 = sqlx::query_scalar(
        "INSERT INTO posts (user_id, content, image_url, game_tag) VALUES ($1, $2, $3, $4) RETURNING id",
    )
    .bind(user.id)
    .bind(&content)
    .bind(&image_url)
    .bind(&game_tag)
    .fetch_one(&mut *tx)
    .await?;
    award_xp_tx(&mut tx, user.id, 15).await?;
    let post = fetch_post_by_id(&mut *tx, pid, user.id).await?.expect("inserted post exists");
    tx.commit().await?;

    st.ws.broadcast("new_post", post.clone()).await;
    Ok((StatusCode::CREATED, Json(json!({ "post": post }))))
}

pub async fn update_post(
    State(st): State<AppState>,
    AuthUser(user): AuthUser,
    Path(post_id): Path<i32>,
    Json(body): Json<UpdatePostReq>,
) -> Result<Json<Value>, AppError> {
    let content: String = body.content.trim().chars().take(500).collect();
    if content.is_empty() {
        return Err(AppError::bad_request("Post content cannot be empty."));
    }
    let now_iso = Utc::now().to_rfc3339();
    let mut tx = st.pool.begin().await?;
    let row = sqlx::query("SELECT id, user_id, game_tag FROM posts WHERE id = $1")
        .bind(post_id)
        .fetch_optional(&mut *tx)
        .await?;
    let Some(r) = row else {
        return Err(AppError::not_found("Post not found."));
    };
    let owner_id: i32 = r.try_get("user_id")?;
    if owner_id != user.id {
        return Err(AppError::forbidden("You can only edit your own posts."));
    }
    let old_tag: String = r.try_get("game_tag")?;
    let tag: String = match body.game_tag {
        Some(v) => {
            let t = v.trim();
            if t.is_empty() { "General".to_string() } else { t.chars().take(32).collect() }
        }
        None => old_tag,
    };

    sqlx::query("UPDATE posts SET content = $1, game_tag = $2, edited_at = $3 WHERE id = $4")
        .bind(&content)
        .bind(&tag)
        .bind(&now_iso)
        .bind(post_id)
        .execute(&mut *tx)
        .await?;
    let post = fetch_post_by_id(&mut *tx, post_id, user.id).await?.expect("updated post exists");
    tx.commit().await?;

    st.ws.broadcast("post_updated", post.clone()).await;
    Ok(Json(json!({ "post": post })))
}

pub async fn delete_post(
    State(st): State<AppState>,
    AuthUser(user): AuthUser,
    Path(post_id): Path<i32>,
) -> Result<Json<Value>, AppError> {
    let mut tx = st.pool.begin().await?;
    let owner_id: Option<i32> = sqlx::query_scalar("SELECT user_id FROM posts WHERE id = $1")
        .bind(post_id)
        .fetch_optional(&mut *tx)
        .await?;
    let Some(oid) = owner_id else {
        return Err(AppError::not_found("Post not found."));
    };
    if oid != user.id {
        return Err(AppError::forbidden("You can only delete your own posts."));
    }
    sqlx::query("DELETE FROM posts WHERE id = $1").bind(post_id).execute(&mut *tx).await?;
    sqlx::query("DELETE FROM notifications WHERE kind IN ('like', 'comment') AND ref_id = $1")
        .bind(post_id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;

    st.ws.broadcast("post_deleted", json!({ "post_id": post_id })).await;
    Ok(Json(json!({ "deleted": true })))
}

pub async fn toggle_like(
    State(st): State<AppState>,
    AuthUser(user): AuthUser,
    Path(post_id): Path<i32>,
) -> Result<Json<Value>, AppError> {
    let mut tx = st.pool.begin().await?;
    let author_id: Option<i32> = sqlx::query_scalar("SELECT user_id FROM posts WHERE id = $1")
        .bind(post_id)
        .fetch_optional(&mut *tx)
        .await?;
    let Some(author_id) = author_id else {
        return Err(AppError::not_found("Post not found."));
    };

    let deleted = sqlx::query("DELETE FROM likes WHERE user_id = $1 AND post_id = $2")
        .bind(user.id)
        .bind(post_id)
        .execute(&mut *tx)
        .await?
        .rows_affected();

    let (liked, notif) = if deleted > 0 {
        award_xp_tx(&mut tx, author_id, -5).await?;
        (false, None)
    } else {
        let ins = sqlx::query("INSERT INTO likes (user_id, post_id) VALUES ($1, $2) ON CONFLICT DO NOTHING")
            .bind(user.id)
            .bind(post_id)
            .execute(&mut *tx)
            .await?;
        let n = if ins.rows_affected() > 0 {
            award_xp_tx(&mut tx, author_id, 5).await?;
            let exists: Option<i32> = sqlx::query_scalar(
                "SELECT id FROM notifications WHERE user_id = $1 AND actor_id = $2 AND kind = 'like' AND ref_id = $3 LIMIT 1",
            )
            .bind(author_id)
            .bind(user.id)
            .bind(post_id)
            .fetch_optional(&mut *tx)
            .await?;
            if exists.is_none() {
                let txt = format!("@{} liked your post", user.username);
                insert_notif_tx(&mut tx, author_id, user.id, "like", &txt, post_id, &user.username).await?
            } else {
                None
            }
        } else {
            None
        };
        (true, n)
    };

    let like_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM likes WHERE post_id = $1")
        .bind(post_id)
        .fetch_one(&mut *tx)
        .await?;
    tx.commit().await?;

    push_notification(&st.ws, notif).await;
    st.ws.broadcast("post_liked", json!({ "post_id": post_id, "like_count": like_count })).await;
    Ok(Json(json!({ "post_id": post_id, "liked": liked, "like_count": like_count })))
}

pub async fn toggle_bookmark(
    State(st): State<AppState>,
    AuthUser(user): AuthUser,
    Path(post_id): Path<i32>,
) -> Result<Json<Value>, AppError> {
    let mut tx = st.pool.begin().await?;
    let exists: Option<i32> = sqlx::query_scalar("SELECT id FROM posts WHERE id = $1")
        .bind(post_id)
        .fetch_optional(&mut *tx)
        .await?;
    if exists.is_none() {
        return Err(AppError::not_found("Post not found."));
    }
    let deleted = sqlx::query("DELETE FROM bookmarks WHERE user_id = $1 AND post_id = $2")
        .bind(user.id)
        .bind(post_id)
        .execute(&mut *tx)
        .await?
        .rows_affected();
    let bookmarked = if deleted > 0 {
        false
    } else {
        sqlx::query("INSERT INTO bookmarks (user_id, post_id) VALUES ($1, $2) ON CONFLICT DO NOTHING")
            .bind(user.id)
            .bind(post_id)
            .execute(&mut *tx)
            .await?;
        true
    };
    tx.commit().await?;
    Ok(Json(json!({ "post_id": post_id, "bookmarked": bookmarked })))
}

pub async fn list_bookmarks(
    State(st): State<AppState>,
    AuthUser(user): AuthUser,
    Query(q): Query<BookmarkQ>,
) -> Result<Json<Value>, AppError> {
    let limit = q.limit.unwrap_or(25).clamp(1, 50);
    let offset = q.offset.unwrap_or(0).max(0);
    let sql = format!(
        "{POST_SELECT} JOIN bookmarks bm ON bm.post_id = p.id AND bm.user_id = $3
         WHERE p.user_id NOT IN (SELECT blocked_id FROM blocks WHERE blocker_id = $1 UNION SELECT blocker_id FROM blocks WHERE blocked_id = $1)
         ORDER BY p.id DESC LIMIT $4 OFFSET $5"
    );
    let rows = sqlx::query(&sql)
        .bind(user.id)
        .bind(user.id)
        .bind(user.id)
        .bind(limit)
        .bind(offset)
        .fetch_all(&st.pool)
        .await?;
    let posts = rows.iter().map(serialize_post_row).collect::<Result<Vec<_>, _>>()?;
    Ok(Json(json!({ "posts": posts })))
}

pub async fn list_comments(
    State(st): State<AppState>,
    Path(post_id): Path<i32>,
) -> Result<Json<Value>, AppError> {
    let exists: Option<i32> = sqlx::query_scalar("SELECT id FROM posts WHERE id = $1")
        .bind(post_id)
        .fetch_optional(&st.pool)
        .await?;
    if exists.is_none() {
        return Err(AppError::not_found("Post not found."));
    }
    let rows = sqlx::query(
        "SELECT c.id, c.post_id, c.content, c.created_at, u.id AS user_id, u.username, u.display_name, u.avatar_url
         FROM comments c JOIN users u ON u.id = c.user_id WHERE c.post_id = $1 ORDER BY c.id ASC",
    )
    .bind(post_id)
    .fetch_all(&st.pool)
    .await?;

    let mut comments = Vec::with_capacity(rows.len());
    for r in rows {
        let created: DateTime<Utc> = r.try_get("created_at")?;
        comments.push(json!({
            "id": r.try_get::<i32, _>("id")?,
            "post_id": r.try_get::<i32, _>("post_id")?,
            "content": r.try_get::<String, _>("content")?,
            "created_at": created.to_rfc3339(),
            "author": {
                "id": r.try_get::<i32, _>("user_id")?,
                "username": r.try_get::<String, _>("username")?,
                "display_name": r.try_get::<String, _>("display_name")?,
                "avatar_url": r.try_get::<String, _>("avatar_url")?,
            }
        }));
    }
    Ok(Json(json!({ "comments": comments })))
}

pub async fn create_comment(
    State(st): State<AppState>,
    AuthUser(user): AuthUser,
    Path(post_id): Path<i32>,
    Json(body): Json<CommentReq>,
) -> Result<(StatusCode, Json<Value>), AppError> {
    let content: String = body.content.trim().chars().take(300).collect();
    if content.is_empty() {
        return Err(AppError::bad_request("Comment cannot be empty."));
    }
    let mut tx = st.pool.begin().await?;
    let post_owner: Option<i32> = sqlx::query_scalar("SELECT user_id FROM posts WHERE id = $1")
        .bind(post_id)
        .fetch_optional(&mut *tx)
        .await?;
    let Some(post_owner) = post_owner else {
        return Err(AppError::not_found("Post not found."));
    };

    let row = sqlx::query(
        "INSERT INTO comments (post_id, user_id, content) VALUES ($1, $2, $3) RETURNING id, created_at",
    )
    .bind(post_id)
    .bind(user.id)
    .bind(&content)
    .fetch_one(&mut *tx)
    .await?;
    let cid: i32 = row.try_get("id")?;
    let created: DateTime<Utc> = row.try_get("created_at")?;
    award_xp_tx(&mut tx, user.id, 5).await?;

    let preview: String = content.chars().take(50).collect();
    let txt = format!("@{} commented: {preview}", user.username);
    let notif = insert_notif_tx(&mut tx, post_owner, user.id, "comment", &txt, post_id, &user.username).await?;
    let comment_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM comments WHERE post_id = $1")
        .bind(post_id)
        .fetch_one(&mut *tx)
        .await?;
    tx.commit().await?;

    let comment = json!({
        "id": cid,
        "post_id": post_id,
        "content": content,
        "created_at": created.to_rfc3339(),
        "author": {
            "id": user.id,
            "username": user.username,
            "display_name": user.display_name,
            "avatar_url": user.avatar_url,
        }
    });
    push_notification(&st.ws, notif).await;
    st.ws.broadcast("new_comment", json!({ "post_id": post_id, "comment": comment, "comment_count": comment_count })).await;
    Ok((StatusCode::CREATED, Json(json!({ "comment": comment }))))
}

pub async fn delete_comment(
    State(st): State<AppState>,
    AuthUser(user): AuthUser,
    Path(comment_id): Path<i32>,
) -> Result<Json<Value>, AppError> {
    let mut tx = st.pool.begin().await?;
    let row = sqlx::query("SELECT post_id, user_id FROM comments WHERE id = $1")
        .bind(comment_id)
        .fetch_optional(&mut *tx)
        .await?;
    let Some(r) = row else {
        return Err(AppError::not_found("Comment not found."));
    };
    let uid: i32 = r.try_get("user_id")?;
    if uid != user.id {
        return Err(AppError::forbidden("You can only delete your own comment."));
    }
    let post_id: i32 = r.try_get("post_id")?;
    sqlx::query("DELETE FROM comments WHERE id = $1").bind(comment_id).execute(&mut *tx).await?;
    let comment_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM comments WHERE post_id = $1")
        .bind(post_id)
        .fetch_one(&mut *tx)
        .await?;
    tx.commit().await?;

    st.ws.broadcast("comment_deleted", json!({ "post_id": post_id, "comment_id": comment_id, "comment_count": comment_count })).await;
    Ok(Json(json!({ "deleted": true })))
}
