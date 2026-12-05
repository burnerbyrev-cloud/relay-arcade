"""Concurrent WebSocket connection & WebRTC stream-room manager."""

import asyncio
from typing import Any, Awaitable, Callable, Iterable
import uuid

from fastapi import WebSocket


class ConnectionManager:
    """Tracks connected WebSocket clients, presence, and live WebRTC rooms."""

    def __init__(self) -> None:
        self._connections: dict[WebSocket, int | None] = {}
        self._conn_ids: dict[WebSocket, str] = {}
        self._id_to_ws: dict[str, WebSocket] = {}
        self._user_sockets: dict[int, set[WebSocket]] = {}
        self._stream_viewers: dict[int, set[WebSocket]] = {}
        self._stream_hosts: dict[int, WebSocket] = {}
        self._ws_streams: dict[WebSocket, set[int]] = {}
        self._host_grace_tasks: dict[int, asyncio.Task[None]] = {}
        self._lock = asyncio.Lock()

    async def connect(self, websocket: WebSocket, user_id: int | None) -> str:
        await websocket.accept()
        cid = uuid.uuid4().hex[:12]
        async with self._lock:
            self._connections[websocket] = user_id
            self._conn_ids[websocket] = cid
            self._id_to_ws[cid] = websocket
            if user_id is not None:
                self._user_sockets.setdefault(user_id, set()).add(websocket)
        await websocket.send_json({"type": "hello", "data": {"conn_id": cid}})
        await self.broadcast_presence()
        return cid

    def get_conn_id(self, websocket: WebSocket) -> str:
        return self._conn_ids.get(websocket, "")

    def get_stream_viewer_count(self, stream_id: int) -> int:
        return len(self._stream_viewers.get(stream_id, ()))

    def get_all_stream_viewer_counts(self) -> dict[int, int]:
        return {sid: len(peers) for sid, peers in self._stream_viewers.items()}

    async def _remove_ws_locked(self, ws: WebSocket) -> tuple[bool, list[tuple[int, int, WebSocket | None]], list[int]]:
        if ws not in self._connections:
            return False, [], []
        uid = self._connections.pop(ws, None)
        cid = self._conn_ids.pop(ws, None)
        if cid:
            self._id_to_ws.pop(cid, None)
        if uid is not None and uid in self._user_sockets:
            self._user_sockets[uid].discard(ws)
            if not self._user_sockets[uid]:
                self._user_sockets.pop(uid, None)

        viewer_updates: list[tuple[int, int, WebSocket | None]] = []
        abandoned_host_streams: list[int] = []
        joined = self._ws_streams.pop(ws, set())
        for sid in joined:
            if sid in self._stream_viewers:
                self._stream_viewers[sid].discard(ws)
                host_ws = self._stream_hosts.get(sid)
                viewer_updates.append((sid, len(self._stream_viewers[sid]), host_ws))
            if self._stream_hosts.get(sid) is ws:
                self._stream_hosts.pop(sid, None)
                abandoned_host_streams.append(sid)
        return True, viewer_updates, abandoned_host_streams

    async def disconnect(
        self,
        websocket: WebSocket,
        on_host_disconnect: Callable[[int], Awaitable[None]] | None = None,
    ) -> None:
        async with self._lock:
            removed, viewer_updates, abandoned = await self._remove_ws_locked(websocket)
            cid = ""  # already popped
        if removed:
            for sid, vcount, _host_ws in viewer_updates:
                await self._broadcast_stream_viewers(sid, vcount)
            if on_host_disconnect:
                for sid in abandoned:
                    self._schedule_host_grace(sid, on_host_disconnect)
            await self.broadcast_presence()

    def _schedule_host_grace(self, stream_id: int, callback: Callable[[int], Awaitable[None]]) -> None:
        prev = self._host_grace_tasks.pop(stream_id, None)
        if prev:
            prev.cancel()

        async def _grace() -> None:
            try:
                await asyncio.sleep(15)
                async with self._lock:
                    still_missing = stream_id not in self._stream_hosts
                if still_missing:
                    await callback(stream_id)
            except asyncio.CancelledError:
                return
            finally:
                self._host_grace_tasks.pop(stream_id, None)

        self._host_grace_tasks[stream_id] = asyncio.create_task(_grace())

    async def _prune_dead(self, dead: list[WebSocket], rebroadcast_presence: bool = True) -> None:
        if not dead:
            return
        any_removed = False
        async with self._lock:
            for ws in dead:
                removed, _, _ = await self._remove_ws_locked(ws)
                any_removed = any_removed or removed
        if any_removed and rebroadcast_presence:
            await self.broadcast_presence()

    async def _send_many(
        self,
        targets: list[WebSocket],
        message: dict[str, Any],
        rebroadcast_presence: bool = True,
    ) -> list[WebSocket]:
        if not targets:
            return []
        results = await asyncio.gather(
            *(ws.send_json(message) for ws in targets),
            return_exceptions=True,
        )
        dead = [ws for ws, res in zip(targets, results) if isinstance(res, Exception)]
        if dead and rebroadcast_presence:
            await self._prune_dead(dead, rebroadcast_presence=True)
        return dead

    async def broadcast(self, event_type: str, payload: dict[str, Any]) -> None:
        async with self._lock:
            targets = list(self._connections.keys())
        await self._send_many(targets, {"type": event_type, "data": payload})

    async def send_to_users(self, user_ids: Iterable[int], event_type: str, payload: dict[str, Any]) -> None:
        async with self._lock:
            targets: list[WebSocket] = []
            for uid in set(user_ids):
                targets.extend(self._user_sockets.get(uid, ()))
        await self._send_many(targets, {"type": event_type, "data": payload})

    async def send_to_conn(self, conn_id: str, event_type: str, payload: dict[str, Any]) -> bool:
        async with self._lock:
            ws = self._id_to_ws.get(conn_id)
        if not ws:
            return False
        dead = await self._send_many([ws], {"type": event_type, "data": payload})
        return not dead

    async def _broadcast_stream_viewers(self, stream_id: int, vcount: int) -> None:
        async with self._lock:
            targets = list(self._stream_viewers.get(stream_id, ()))
            host_ws = self._stream_hosts.get(stream_id)
            if host_ws and host_ws not in targets:
                targets.append(host_ws)
        await self._send_many(targets, {"type": "stream_viewers", "data": {"stream_id": stream_id, "viewer_count": vcount}})

    async def join_stream(self, websocket: WebSocket, stream_id: int, role: str) -> tuple[str, int, str, list[str]]:
        prev_task = self._host_grace_tasks.pop(stream_id, None)
        if prev_task and role == "host":
            prev_task.cancel()
        async with self._lock:
            cid = self._conn_ids.get(websocket, "")
            self._ws_streams.setdefault(websocket, set()).add(stream_id)
            if role == "host":
                self._stream_hosts[stream_id] = websocket
                if prev_task:
                    prev_task.cancel()
            else:
                self._stream_viewers.setdefault(stream_id, set()).add(websocket)
            vcount = len(self._stream_viewers.get(stream_id, ()))
            host_ws = self._stream_hosts.get(stream_id)
            host_cid = self._conn_ids.get(host_ws, "") if host_ws else ""
            viewer_cids = [self._conn_ids[w] for w in self._stream_viewers.get(stream_id, ()) if w in self._conn_ids]

        await self._broadcast_stream_viewers(stream_id, vcount)
        return cid, vcount, host_cid, viewer_cids

    async def leave_stream(
        self,
        websocket: WebSocket,
        stream_id: int,
        on_host_disconnect: Callable[[int], Awaitable[None]] | None = None,
    ) -> None:
        host_left = False
        async with self._lock:
            if websocket in self._ws_streams:
                self._ws_streams[websocket].discard(stream_id)
            if stream_id in self._stream_viewers:
                self._stream_viewers[stream_id].discard(websocket)
            if self._stream_hosts.get(stream_id) is websocket:
                self._stream_hosts.pop(stream_id, None)
                host_left = True
            vcount = len(self._stream_viewers.get(stream_id, ()))
        await self._broadcast_stream_viewers(stream_id, vcount)
        if host_left and on_host_disconnect:
            self._schedule_host_grace(stream_id, on_host_disconnect)

    async def end_stream_room(self, stream_id: int) -> None:
        task = self._host_grace_tasks.pop(stream_id, None)
        if task:
            task.cancel()
        async with self._lock:
            self._stream_hosts.pop(stream_id, None)
            peers = self._stream_viewers.pop(stream_id, set())
            for w in peers:
                if w in self._ws_streams:
                    self._ws_streams[w].discard(stream_id)

    def can_signal_stream(self, stream_id: int, from_ws: WebSocket, target_conn_id: str) -> str | None:
        target_ws = self._id_to_ws.get(target_conn_id)
        if not target_ws:
            return None
        in_from = stream_id in self._ws_streams.get(from_ws, ())
        in_to = stream_id in self._ws_streams.get(target_ws, ())
        host_ws = self._stream_hosts.get(stream_id)
        if not (in_from and in_to and (host_ws is from_ws or host_ws is target_ws)):
            return None
        return self._conn_ids.get(from_ws)

    async def broadcast_presence(self) -> None:
        async with self._lock:
            count = len(self._connections)
            online_uids = list(self._user_sockets.keys())
            auth_targets = [ws for ws, uid in self._connections.items() if uid is not None]
            guest_targets = [ws for ws, uid in self._connections.items() if uid is None]

        dead_auth, dead_guest = await asyncio.gather(
            self._send_many(
                auth_targets,
                {"type": "presence", "data": {"online": count, "online_user_ids": online_uids}},
                rebroadcast_presence=False,
            ),
            self._send_many(
                guest_targets,
                {"type": "presence", "data": {"online": count}},
                rebroadcast_presence=False,
            ),
        )
        dead = [*dead_auth, *dead_guest]
        if dead:
            await self._prune_dead(dead, rebroadcast_presence=True)


ws_manager = ConnectionManager()
