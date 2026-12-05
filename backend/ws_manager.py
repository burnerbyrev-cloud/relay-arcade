"""Concurrent WebSocket connection manager for live feeds, channels, typing, and notifications."""

import asyncio
from typing import Any, Iterable

from fastapi import WebSocket


class ConnectionManager:
    """Tracks connected WebSocket clients and dispatches events concurrently."""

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
        removed = False
        async with self._lock:
            if websocket in self._connections:
                removed = True
                uid = self._connections.pop(websocket, None)
                if uid is not None and uid in self._user_sockets:
                    self._user_sockets[uid].discard(websocket)
                    if not self._user_sockets[uid]:
                        self._user_sockets.pop(uid, None)
        if removed:
            await self.broadcast_presence()

    async def _prune_dead(self, dead: list[WebSocket]) -> None:
        if not dead:
            return
        removed = False
        async with self._lock:
            for ws in dead:
                if ws in self._connections:
                    removed = True
                    uid = self._connections.pop(ws, None)
                    if uid is not None and uid in self._user_sockets:
                        self._user_sockets[uid].discard(ws)
                        if not self._user_sockets[uid]:
                            self._user_sockets.pop(uid, None)
        if removed:
            await self.broadcast_presence()

    async def _send_many(self, targets: list[WebSocket], message: dict[str, Any]) -> None:
        if not targets:
            return
        results = await asyncio.gather(
            *(ws.send_json(message) for ws in targets),
            return_exceptions=True,
        )
        dead = [ws for ws, res in zip(targets, results) if isinstance(res, Exception)]
        if dead:
            await self._prune_dead(dead)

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

    async def broadcast_presence(self) -> None:
        async with self._lock:
            count = len(self._connections)
            online_uids = list(self._user_sockets.keys())
            auth_targets = [ws for ws, uid in self._connections.items() if uid is not None]
            guest_targets = [ws for ws, uid in self._connections.items() if uid is None]

        await asyncio.gather(
            self._send_many(
                auth_targets,
                {"type": "presence", "data": {"online": count, "online_user_ids": online_uids}},
            ),
            self._send_many(
                guest_targets,
                {"type": "presence", "data": {"online": count}},
            ),
        )


ws_manager = ConnectionManager()
