"""WebSocket connection manager for live feed events, multi-room chats, DMs, and notifications."""

import asyncio
from typing import Any, Iterable

from fastapi import WebSocket


class ConnectionManager:
    """Tracks connected WebSocket clients and routes global or user-targeted JSON events."""

    def __init__(self) -> None:
        self._connections: dict[WebSocket, int | None] = {}
        self._user_sockets: dict[int, set[WebSocket]] = {}
        self._lock = asyncio.Lock()

    async def connect(self, websocket: WebSocket, user_id: int | None) -> None:
        await websocket.accept()
        async with self._lock:
            self._connections[websocket] = user_id
            if user_id is not None:
                self._user_sockets.setdefault(user_id, set()).add(websocket)
        await self.broadcast_presence()

    async def disconnect(self, websocket: WebSocket) -> None:
        async with self._lock:
            existed = websocket in self._connections
            uid = self._connections.pop(websocket, None)
            if uid is not None and uid in self._user_sockets:
                self._user_sockets[uid].discard(websocket)
                if not self._user_sockets[uid]:
                    self._user_sockets.pop(uid, None)
        if existed:
            await self.broadcast_presence()

    async def _send_many(self, targets: list[WebSocket], message: dict[str, Any]) -> None:
        dead: list[WebSocket] = []
        for ws in targets:
            try:
                await ws.send_json(message)
            except Exception:
                dead.append(ws)
        if dead:
            for ws in dead:
                await self.disconnect(ws)

    async def broadcast(self, event_type: str, payload: dict[str, Any]) -> None:
        async with self._lock:
            targets = list(self._connections.keys())
        await self._send_many(targets, {"type": event_type, "data": payload})

    async def send_to_users(self, user_ids: Iterable[int], event_type: str, payload: dict[str, Any]) -> None:
        async with self._lock:
            targets: list[WebSocket] = []
            for uid in set(user_ids):
                targets.extend(self._user_sockets.get(uid, ()))
        if targets:
            await self._send_many(targets, {"type": event_type, "data": payload})

    async def broadcast_presence(self) -> None:
        async with self._lock:
            count = len(self._connections)
            online_uids = list(self._user_sockets.keys())
            targets = list(self._connections.keys())
        await self._send_many(targets, {"type": "presence", "data": {"online": count, "online_user_ids": online_uids}})


ws_manager = ConnectionManager()
