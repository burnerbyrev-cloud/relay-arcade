//! Relay Arcade Rust HTTP + WebSocket Server (`axum` + `sqlx` + Neon Postgres & S3).

mod db;
mod error;
mod routes;
mod s3;
mod security;
mod state;
mod ws;

use std::path::PathBuf;
use std::sync::Arc;

use axum::{
    extract::{DefaultBodyLimit, Path, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{delete, get, patch, post},
    Json, Router,
};
use serde_json::{json, Value};
use tower_http::{compression::CompressionLayer, cors::CorsLayer};

use crate::error::AppError;
use crate::routes::{auth, chats, posts, social, ws_handler};
use crate::s3::S3Config;
use crate::security::load_auth_secret;
use crate::state::AppState;
use crate::ws::WsManager;

fn resolve_static_dir() -> PathBuf {
    if let Ok(val) = std::env::var("STATIC_DIR") {
        let p = PathBuf::from(val.trim());
        if p.exists() {
            return p;
        }
    }
    let local = PathBuf::from("static");
    if local.exists() {
        return local;
    }
    PathBuf::from("../backend/static")
}

async fn healthz() -> Json<Value> {
    Json(json!({ "status": "ok" }))
}

async fn serve_spa(State(st): State<AppState>) -> Result<Response, AppError> {
    let index_path = st.static_dir.join("index.html");
    let bytes = tokio::fs::read(&index_path)
        .await
        .map_err(|_| AppError::not_found("index.html not found"))?;
    let mut hdrs = HeaderMap::new();
    hdrs.insert(header::CONTENT_TYPE, "text/html; charset=utf-8".parse().unwrap());
    Ok((StatusCode::OK, hdrs, bytes).into_response())
}

async fn serve_static_file(
    State(st): State<AppState>,
    Path(file_path): Path<String>,
) -> Result<Response, AppError> {
    let base = tokio::fs::canonicalize(&st.static_dir)
        .await
        .map_err(|_| AppError::not_found("Static directory missing"))?;
    let target = tokio::fs::canonicalize(base.join(&file_path))
        .await
        .map_err(|_| AppError::not_found("Asset not found"))?;
    if !target.starts_with(&base) || !target.is_file() {
        return Err(AppError::not_found("Asset not found"));
    }
    let bytes = tokio::fs::read(&target)
        .await
        .map_err(|_| AppError::not_found("Asset not found"))?;
    let ctype = match target.extension().and_then(|e| e.to_str()) {
        Some("css") => "text/css; charset=utf-8",
        Some("js") => "application/javascript; charset=utf-8",
        Some("html") => "text/html; charset=utf-8",
        Some("json") => "application/json",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        _ => "application/octet-stream",
    };
    let mut hdrs = HeaderMap::new();
    hdrs.insert(header::CONTENT_TYPE, ctype.parse().unwrap());
    hdrs.insert(header::CACHE_CONTROL, "public, max-age=300".parse().unwrap());
    Ok((StatusCode::OK, hdrs, bytes).into_response())
}

#[tokio::main]
async fn main() {
    let pool = db::init_pool_and_schema()
        .await
        .expect("Failed to connect to Postgres and initialize schema");
    let app_state = AppState {
        pool: pool.clone(),
        ws: WsManager::new(),
        s3: S3Config::from_env(),
        auth_secret: Arc::new(load_auth_secret()),
        static_dir: resolve_static_dir(),
    };

    let app = Router::new()
        .route("/healthz", get(healthz))
        .route("/static/*file_path", get(serve_static_file))
        .route("/api/rtc-config", get(social::get_rtc_config))
        .route("/api/uploads", post(social::upload_media).layer(DefaultBodyLimit::max(6 * 1024 * 1024)))
        .route("/api/media/*key", get(social::get_media))
        .route("/api/auth/register", post(auth::register))
        .route("/api/auth/login", post(auth::login))
        .route("/api/auth/me", get(auth::me).patch(auth::update_me))
        .route("/api/users", get(auth::search_users))
        .route("/api/users/:username", get(auth::get_profile))
        .route("/api/users/:username/posts", get(auth::get_user_posts))
        .route("/api/users/:username/followers", get(auth::get_user_followers))
        .route("/api/users/:username/following", get(auth::get_user_following))
        .route("/api/users/:username/follow", post(auth::toggle_follow))
        .route("/api/users/:username/block", post(auth::toggle_block))
        .route("/api/posts", get(posts::list_posts).post(posts::create_post))
        .route("/api/posts/:post_id", get(posts::get_post).patch(posts::update_post).delete(posts::delete_post))
        .route("/api/posts/:post_id/like", post(posts::toggle_like))
        .route("/api/posts/:post_id/bookmark", post(posts::toggle_bookmark))
        .route("/api/bookmarks", get(posts::list_bookmarks))
        .route("/api/posts/:post_id/comments", get(posts::list_comments).post(posts::create_comment))
        .route("/api/comments/:comment_id", delete(posts::delete_comment))
        .route("/api/squads", get(social::list_squads).post(social::create_squad))
        .route("/api/squads/:squad_id", get(social::get_squad_detail).patch(social::update_squad).delete(social::delete_squad))
        .route("/api/squads/:squad_id/join", post(social::toggle_squad_join))
        .route("/api/streams", get(social::list_streams).post(social::start_stream))
        .route("/api/streams/:stream_id", get(social::get_stream_detail).patch(social::update_stream))
        .route("/api/streams/:stream_id/end", post(social::end_stream))
        .route("/api/chats", get(chats::list_chats).post(chats::create_chat_room))
        .route("/api/chats/dm", post(chats::start_or_get_dm))
        .route("/api/chats/:conversation_id", get(chats::get_chat_info).patch(chats::update_chat_room))
        .route("/api/chats/:conversation_id/members", post(chats::add_chat_member))
        .route("/api/chats/:conversation_id/members/:member_id", delete(chats::remove_chat_member))
        .route("/api/chats/:conversation_id/leave", post(chats::leave_chat))
        .route("/api/chats/:conversation_id/pin", post(chats::pin_chat_message))
        .route("/api/chats/:conversation_id/read", post(chats::mark_chat_read))
        .route("/api/chats/:conversation_id/messages", get(chats::list_conversation_messages).post(chats::send_conversation_message))
        .route("/api/chats/:conversation_id/messages/:message_id", patch(chats::edit_conversation_message).delete(chats::delete_conversation_message))
        .route("/api/chats/:conversation_id/messages/:message_id/react", post(chats::react_conversation_message))
        .route("/api/search", get(social::unified_search))
        .route("/api/reports", post(social::create_report))
        .route("/api/notifications", get(social::list_notifications))
        .route("/api/notifications/read", post(social::mark_notifications_read))
        .route("/ws", get(ws_handler::ws_endpoint))
        .route("/", get(serve_spa))
        .route("/following", get(serve_spa))
        .route("/live", get(serve_spa))
        .route("/live/:stream_id", get(serve_spa))
        .route("/squads", get(serve_spa))
        .route("/squads/:squad_id", get(serve_spa))
        .route("/channels", get(serve_spa))
        .route("/channels/:conversation_id", get(serve_spa))
        .route("/post/:post_id", get(serve_spa))
        .route("/u/:username", get(serve_spa))
        .route("/games/:game_tag", get(serve_spa))
        .route("/bookmarks", get(serve_spa))
        .route("/search", get(serve_spa))
        .route("/notifications", get(serve_spa))
        .layer(CompressionLayer::new())
        .layer(CorsLayer::permissive())
        .with_state(app_state);

    let port = std::env::var("PORT").unwrap_or_else(|_| "10000".to_string());
    let addr = format!("0.0.0.0:{port}");
    println!("Relay Arcade Rust server listening on {addr}");
    let listener = tokio::net::TcpListener::bind(&addr).await.expect("Failed to bind port");
    axum::serve(listener, app)
        .with_graceful_shutdown(async move {
            let _ = tokio::signal::ctrl_c().await;
            pool.close().await;
        })
        .await
        .expect("Server exited unexpectedly");
}
