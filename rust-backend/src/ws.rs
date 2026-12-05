//! Non-blocking concurrent WebSocket connection, presence, and WebRTC stream-room manager.

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::sync::Arc;

use axum::extract::ws::Message;
use serde_json::{json, Value};
use tokio::sync::{mpsc, RwLock};
use tokio::task::JoinHandle;
use uuid::Uuid;

#[derive(Clone)]
struct ClientConn {
    user_id: Option<i32>,
    tx: mpsc::Sender<Message>,
}

#[derive(Default)]
struct WsInner {
    conns: HashMap<String, ClientConn>,
    user_conns: HashMap<i32, HashSet<String>>,
    stream_viewers: HashMap<i32, HashSet<String>>,
    stream_hosts: HashMap<i32, String>,
    conn_streams: HashMap<String, HashSet<i32>>,
    host_grace_tasks: HashMap<i32, JoinHandle<()>>,
}

#[derive(Clone, Default)]
pub struct WsManager {
    inner: Arc<RwLock<WsInner>>,
}

impl WsManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn register(&self, user_id: Option<i32>, tx: mpsc::Sender<Message>) -> String {
        let cid = Uuid::new_v4().simple().to_string()[..12].to_string();
        {
            let mut g = self.inner.write().await;
            g.conns.insert(cid.clone(), ClientConn { user_id, tx: tx.clone() });
            if let Some(uid) = user_id {
                g.user_conns.entry(uid).or_default().insert(cid.clone());
            }
        }
        let hello = Message::Text(json!({ "type": "hello", "data": { "conn_id": cid } }).to_string());
        let _ = tx.try_send(hello);
        self.broadcast_presence().await;
        cid
    }

    pub async fn unregister<F, Fut>(&self, conn_id: &str, on_host_expire: F)
    where
        F: Fn(i32) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = ()> + Send + 'static,
    {
        let (removed, viewer_updates, abandoned_streams) = {
            let mut g = self.inner.write().await;
            let Some(removed_conn) = g.conns.remove(conn_id) else {
                return;
            };
            if let Some(uid) = removed_conn.user_id {
                if let Some(set) = g.user_conns.get_mut(&uid) {
                    set.remove(conn_id);
                    if set.is_empty() {
                        g.user_conns.remove(&uid);
                    }
                }
            }
            let mut updates = Vec::new();
            let mut abandoned = Vec::new();
            if let Some(joined) = g.conn_streams.remove(conn_id) {
                for sid in joined {
                    if let Some(peers) = g.stream_viewers.get_mut(&sid) {
                        peers.remove(conn_id);
                        updates.push((sid, peers.len()));
                    }
                    if g.stream_hosts.get(&sid).map(|h| h == conn_id).unwrap_or(false) {
                        g.stream_hosts.remove(&sid);
                        abandoned.push(sid);
                    }
                }
            }
            (true, updates, abandoned)
        };

        if removed {
            for (sid, vcount) in viewer_updates {
                self.broadcast_stream_viewers(sid, vcount).await;
            }
            let cb = Arc::new(on_host_expire);
            for sid in abandoned_streams {
                self.schedule_host_grace(sid, Arc::clone(&cb)).await;
            }
            self.broadcast_presence().await;
        }
    }

    async fn schedule_host_grace<F, Fut>(&self, stream_id: i32, on_expire: Arc<F>)
    where
        F: Fn(i32) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = ()> + Send + 'static,
    {
        let mgr = self.clone();
        let mut g = self.inner.write().await;
        if let Some(prev) = g.host_grace_tasks.remove(&stream_id) {
            prev.abort();
        }
        let handle = tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_secs(15)).await;
            let still_missing = {
                let guard = mgr.inner.read().await;
                !guard.stream_hosts.contains_key(&stream_id)
            };
            mgr.inner.write().await.host_grace_tasks.remove(&stream_id);
            if still_missing {
                on_expire(stream_id).await;
            }
        });
        g.host_grace_tasks.insert(stream_id, handle);
    }

    pub async fn get_stream_viewer_count(&self, stream_id: i32) -> usize {
        self.inner.read().await.stream_viewers.get(&stream_id).map(|s| s.len()).unwrap_or(0)
    }

    pub async fn get_all_stream_viewer_counts(&self) -> HashMap<i32, usize> {
        self.inner
            .read()
            .await
            .stream_viewers
            .iter()
            .map(|(k, v)| (*k, v.len()))
            .collect()
    }

    pub async fn broadcast(&self, event_type: &str, data: Value) {
        let txt = Message::Text(json!({ "type": event_type, "data": data }).to_string());
        let txs: Vec<mpsc::Sender<Message>> = {
            let g = self.inner.read().await;
            g.conns.values().map(|c| c.tx.clone()).collect()
        };
        for tx in txs {
            let _ = tx.try_send(txt.clone());
        }
    }

    pub async fn send_to_users(&self, user_ids: &[i32], event_type: &str, data: Value) {
        let txt = Message::Text(json!({ "type": event_type, "data": data }).to_string());
        let txs: Vec<mpsc::Sender<Message>> = {
            let g = self.inner.read().await;
            let uniq: HashSet<i32> = user_ids.iter().copied().collect();
            let mut out = Vec::new();
            for uid in uniq {
                if let Some(cids) = g.user_conns.get(&uid) {
                    for cid in cids {
                        if let Some(c) = g.conns.get(cid) {
                            out.push(c.tx.clone());
                        }
                    }
                }
            }
            out
        };
        for tx in txs {
            let _ = tx.try_send(txt.clone());
        }
    }

    pub async fn send_to_conn(&self, conn_id: &str, event_type: &str, data: Value) -> bool {
        let tx = {
            let g = self.inner.read().await;
            g.conns.get(conn_id).map(|c| c.tx.clone())
        };
        let Some(tx) = tx else { return false };
        let txt = Message::Text(json!({ "type": event_type, "data": data }).to_string());
        tx.try_send(txt).is_ok()
    }

    pub async fn broadcast_presence(&self) {
        let (auth_txs, guest_txs, count, online_uids) = {
            let g = self.inner.read().await;
            let mut auth = Vec::new();
            let mut guest = Vec::new();
            for c in g.conns.values() {
                if c.user_id.is_some() {
                    auth.push(c.tx.clone());
                } else {
                    guest.push(c.tx.clone());
                }
            }
            let uids: Vec<i32> = g.user_conns.keys().copied().collect();
            (auth, guest, g.conns.len(), uids)
        };
        let auth_msg = Message::Text(
            json!({ "type": "presence", "data": { "online": count, "online_user_ids": online_uids } }).to_string(),
        );
        let guest_msg = Message::Text(
            json!({ "type": "presence", "data": { "online": count } }).to_string(),
        );
        for tx in auth_txs {
            let _ = tx.try_send(auth_msg.clone());
        }
        for tx in guest_txs {
            let _ = tx.try_send(guest_msg.clone());
        }
    }

    async fn broadcast_stream_viewers(&self, stream_id: i32, vcount: usize) {
        let txs: Vec<mpsc::Sender<Message>> = {
            let g = self.inner.read().await;
            let mut out = Vec::new();
            let mut seen = HashSet::new();
            if let Some(host_cid) = g.stream_hosts.get(&stream_id) {
                seen.insert(host_cid.clone());
                if let Some(c) = g.conns.get(host_cid) {
                    out.push(c.tx.clone());
                }
            }
            if let Some(viewers) = g.stream_viewers.get(&stream_id) {
                for vc in viewers {
                    if seen.insert(vc.clone()) {
                        if let Some(c) = g.conns.get(vc) {
                            out.push(c.tx.clone());
                        }
                    }
                }
            }
            out
        };
        let msg = Message::Text(
            json!({ "type": "stream_viewers", "data": { "stream_id": stream_id, "viewer_count": vcount } }).to_string(),
        );
        for tx in txs {
            let _ = tx.try_send(msg.clone());
        }
    }

    pub async fn join_stream(&self, conn_id: &str, stream_id: i32, role: &str) -> (usize, String, Vec<String>) {
        let (vcount, host_cid, viewer_cids) = {
            let mut g = self.inner.write().await;
            if role == "host" {
                if let Some(prev) = g.host_grace_tasks.remove(&stream_id) {
                    prev.abort();
                }
                g.stream_hosts.insert(stream_id, conn_id.to_string());
            } else {
                g.stream_viewers.entry(stream_id).or_default().insert(conn_id.to_string());
            }
            g.conn_streams.entry(conn_id.to_string()).or_default().insert(stream_id);
            let vc = g.stream_viewers.get(&stream_id).map(|s| s.len()).unwrap_or(0);
            let hcid = g.stream_hosts.get(&stream_id).cloned().unwrap_or_default();
            let vcids = g
                .stream_viewers
                .get(&stream_id)
                .map(|s| s.iter().cloned().collect())
                .unwrap_or_default();
            (vc, hcid, vcids)
        };
        self.broadcast_stream_viewers(stream_id, vcount).await;
        (vcount, host_cid, viewer_cids)
    }

    pub async fn leave_stream<F, Fut>(&self, conn_id: &str, stream_id: i32, on_host_expire: F)
    where
        F: Fn(i32) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = ()> + Send + 'static,
    {
        let (vcount, host_left) = {
            let mut g = self.inner.write().await;
            if let Some(set) = g.conn_streams.get_mut(conn_id) {
                set.remove(&stream_id);
            }
            if let Some(peers) = g.stream_viewers.get_mut(&stream_id) {
                peers.remove(conn_id);
            }
            let h_left = if g.stream_hosts.get(&stream_id).map(|h| h == conn_id).unwrap_or(false) {
                g.stream_hosts.remove(&stream_id);
                true
            } else {
                false
            };
            let vc = g.stream_viewers.get(&stream_id).map(|s| s.len()).unwrap_or(0);
            (vc, h_left)
        };
        self.broadcast_stream_viewers(stream_id, vcount).await;
        if host_left {
            self.schedule_host_grace(stream_id, Arc::new(on_host_expire)).await;
        }
    }

    pub async fn end_stream_room(&self, stream_id: i32) {
        let mut g = self.inner.write().await;
        if let Some(task) = g.host_grace_tasks.remove(&stream_id) {
            task.abort();
        }
        g.stream_hosts.remove(&stream_id);
        if let Some(peers) = g.stream_viewers.remove(&stream_id) {
            for cid in peers {
                if let Some(set) = g.conn_streams.get_mut(&cid) {
                    set.remove(&stream_id);
                }
            }
        }
    }

    pub async fn can_signal_stream(&self, stream_id: i32, from_cid: &str, target_cid: &str) -> bool {
        let g = self.inner.read().await;
        if !g.conns.contains_key(target_cid) {
            return false;
        }
        let in_from = g.conn_streams.get(from_cid).map(|s| s.contains(&stream_id)).unwrap_or(false);
        let in_to = g.conn_streams.get(target_cid).map(|s| s.contains(&stream_id)).unwrap_or(false);
        let host_cid = g.stream_hosts.get(&stream_id).map(String::as_str);
        in_from && in_to && (host_cid == Some(from_cid) || host_cid == Some(target_cid))
    }
}
