//! WebSocket upgrade handler for presence, messaging, typing, read sync, and WebRTC signaling.

use std::time::Instant;

use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Query, State,
    },
    response::Response,
};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::Row;
use tokio::sync::mpsc;

use crate::routes::chats::persist_and_dispatch_chat_message;
use crate::routes::social::end_stream_and_notify;
use crate::security::verify_token;
use crate::state::{fetch_user_by_id, AppState, UserPublic};

#[derive(Deserialize)]
pub struct WsQuery {
    pub token: Option<String>,
}

pub async fn ws_endpoint(
    State(st): State<AppState>,
    Query(q): Query<WsQuery>,
    ws: WebSocketUpgrade,
) -> Response {
    let mut user: Option<UserPublic> = None;
    if let Some(tok) = q.token.as_deref() {
        if let Some(claims) = verify_token(tok, &st.auth_secret) {
            user = fetch_user_by_id(&st.pool, claims.uid).await;
        }
    }
    ws.on_upgrade(move |socket| handle_socket(st, user, socket))
}

fn val_pos_int(v: Option<&Value>) -> Option<i32> {
    let val = v?;
    if val.is_boolean() {
        return None;
    }
    if let Some(n) = val.as_i64() {
        return i32::try_from(n).ok().filter(|&x| x > 0);
    }
    val.as_str()
        .and_then(|s| s.parse::<i32>().ok())
        .filter(|&x| x > 0)
}

async fn handle_socket(st: AppState, user: Option<UserPublic>, socket: WebSocket) {
    let (mut sink, mut stream) = socket.split();
    let (tx, mut rx) = mpsc::channel::<Message>(128);
    let uid = user.as_ref().map(|u| u.id);
    let conn_id = st.ws.register(uid, tx.clone()).await;

    let writer = tokio::spawn(async move {
        while let Some(msg) = rx.recv().await {
            if sink.send(msg).await.is_err() {
                break;
            }
        }
    });

    let mut recent_sends: Vec<Instant> = Vec::new();
    let pool_cb = st.pool.clone();
    let ws_cb = st.ws.clone();

    while let Some(Ok(frame)) = stream.next().await {
        let text = match frame {
            Message::Text(t) => t,
            Message::Close(_) => break,
            _ => continue,
        };
        let Ok(payload) = serde_json::from_str::<Value>(&text) else { continue };
        let Some(obj) = payload.as_object() else { continue };
        let Some(msg_type) = obj.get("type").and_then(|v| v.as_str()) else { continue };

        if msg_type == "ping" {
            let _ = tx.try_send(Message::Text(json!({ "type": "pong" }).to_string()));
            continue;
        }

        if msg_type == "stream_join" {
            let Some(sid) = val_pos_int(obj.get("stream_id")) else { continue };
            let srow = sqlx::query("SELECT host_id, is_live FROM streams WHERE id = $1")
                .bind(sid)
                .fetch_optional(&st.pool)
                .await
                .ok()
                .flatten();
            let valid = match &srow {
                Some(r) => r.try_get::<i32, _>("is_live").unwrap_or(0) == 1,
                None => false,
            };
            if !valid {
                let _ = tx.try_send(Message::Text(
                    json!({ "type": "stream_ended", "data": { "stream_id": sid } }).to_string(),
                ));
                continue;
            }
            let host_id = srow.unwrap().try_get::<i32, _>("host_id").unwrap_or(0);
            let req_role = obj.get("role").and_then(|v| v.as_str()).unwrap_or("viewer");
            let role = if req_role == "host" && uid == Some(host_id) { "host" } else { "viewer" };
            let (vcount, host_cid, viewer_cids) = st.ws.join_stream(&conn_id, sid, role).await;
            let _ = tx.try_send(Message::Text(
                json!({
                    "type": "stream_joined",
                    "data": {
                        "stream_id": sid,
                        "role": role,
                        "conn_id": conn_id,
                        "viewer_count": vcount,
                        "host_id": host_cid,
                    }
                })
                .to_string(),
            ));
            if role == "viewer" && !host_cid.is_empty() {
                st.ws
                    .send_to_conn(
                        &host_cid,
                        "stream_viewer_joined",
                        json!({ "stream_id": sid, "viewer_id": conn_id, "viewer_count": vcount }),
                    )
                    .await;
            } else if role == "host" {
                for vcid in viewer_cids {
                    if vcid != conn_id {
                        st.ws
                            .send_to_conn(
                                &conn_id,
                                "stream_viewer_joined",
                                json!({ "stream_id": sid, "viewer_id": vcid, "viewer_count": vcount }),
                            )
                            .await;
                    }
                }
            }
            continue;
        }

        if msg_type == "stream_leave" {
            if let Some(sid) = val_pos_int(obj.get("stream_id")) {
                let p2 = pool_cb.clone();
                let w2 = ws_cb.clone();
                st.ws
                    .leave_stream(&conn_id, sid, move |s| end_stream_and_notify(p2.clone(), w2.clone(), s))
                    .await;
            }
            continue;
        }

        if msg_type == "rtc_signal" {
            let Some(sid) = val_pos_int(obj.get("stream_id")) else { continue };
            let target = obj.get("target_id").and_then(|v| v.as_str()).unwrap_or("").trim();
            let Some(rtc_payload) = obj.get("payload").filter(|v| v.is_object()) else { continue };
            if !target.is_empty() && st.ws.can_signal_stream(sid, &conn_id, target).await {
                st.ws
                    .send_to_conn(
                        target,
                        "rtc_signal",
                        json!({ "stream_id": sid, "from_id": conn_id, "payload": rtc_payload }),
                    )
                    .await;
            }
            continue;
        }

        let Some(ref u) = user else { continue };

        if msg_type == "send_message" {
            let now = Instant::now();
            recent_sends.retain(|t| now.duration_since(*t).as_secs_f64() < 5.0);
            if recent_sends.len() >= 12 {
                let _ = tx.try_send(Message::Text(
                    json!({ "type": "error", "data": { "message": "You are sending messages too quickly." } }).to_string(),
                ));
                continue;
            }
            recent_sends.push(now);

            let Some(cid) = val_pos_int(obj.get("conversation_id")) else {
                let _ = tx.try_send(Message::Text(
                    json!({ "type": "error", "data": { "message": "Invalid channel ID." } }).to_string(),
                ));
                continue;
            };
            let content = obj.get("content").and_then(|v| v.as_str()).unwrap_or("");
            let image_url = obj.get("image_url").and_then(|v| v.as_str()).unwrap_or("");
            let reply_id = val_pos_int(obj.get("reply_to_id"));
            let nonce = obj.get("client_nonce").and_then(|v| v.as_str()).map(|s| s.chars().take(64).collect::<String>());

            if let Err(err) = persist_and_dispatch_chat_message(
                &st.pool,
                &st.ws,
                cid,
                u,
                content,
                image_url,
                reply_id,
                nonce.clone(),
            )
            .await
            {
                let _ = tx.try_send(Message::Text(
                    json!({ "type": "error", "data": { "message": err.detail, "client_nonce": nonce } }).to_string(),
                ));
            }
        } else if msg_type == "typing" {
            if let Some(cid) = val_pos_int(obj.get("conversation_id")) {
                if let Ok(Some(kind)) = sqlx::query_scalar::<_, String>("SELECT kind FROM conversations WHERE id = $1").bind(cid).fetch_optional(&st.pool).await {
                    let tp = json!({ "conversation_id": cid, "username": u.username, "display_name": u.display_name });
                    if kind == "public" {
                        st.ws.broadcast("typing", tp).await;
                    } else if let Ok(Some(_)) = sqlx::query_scalar::<_, i32>("SELECT 1 FROM conversation_members WHERE conversation_id = $1 AND user_id = $2").bind(cid).bind(u.id).fetch_optional(&st.pool).await {
                        if let Ok(mids) = sqlx::query_scalar::<_, i32>("SELECT user_id FROM conversation_members WHERE conversation_id = $1 AND user_id != $2").bind(cid).bind(u.id).fetch_all(&st.pool).await {
                            st.ws.send_to_users(&mids, "typing", tp).await;
                        }
                    }
                }
            }
        } else if msg_type == "mark_read" {
            if let Some(cid) = val_pos_int(obj.get("conversation_id")) {
                if let Ok(max_id) = sqlx::query_scalar::<_, Option<i32>>("SELECT MAX(id) FROM messages WHERE conversation_id = $1").bind(cid).fetch_one(&st.pool).await {
                    let mv = max_id.unwrap_or(0);
                    let _ = sqlx::query("UPDATE conversation_members SET last_read_id = $1 WHERE conversation_id = $2 AND user_id = $3 AND last_read_id < $1")
                        .bind(mv)
                        .bind(cid)
                        .bind(u.id)
                        .execute(&st.pool)
                        .await;
                    st.ws.send_to_users(&[u.id], "read_sync", json!({ "conversation_id": cid })).await;
                }
            }
        }
    }

    st.ws
        .unregister(&conn_id, move |sid| end_stream_and_notify(pool_cb.clone(), ws_cb.clone(), sid))
        .await;
    writer.abort();
}
