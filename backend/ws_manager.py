"""WebSocket connection manager supporting global feed events and room-scoped live chat."""

import asyncio
from typing import Any

from fastapi import WebSocket


class ConnectionManager:
    """Tracks connected WebSocket clients and broadcasts JSON events."""

    def __init__(self) -> None:
        self._connections: dict[WebSocket, dict[str, Any] | None] = {}
        self._rooms: dict[WebSocket, str] = {}
        self._lock = asyncio.Lock()

    async def connect(self, websocket: WebSocket, user: dict[str, Any] | None, room: str = "global") -> None:
        await websocket.accept()
        async with self._lock:
            self._connections[websocket] = user
            self._rooms[websocket] = room
        await self.broadcast_presence()

    async def set_room(self, websocket: WebSocket, room: str) -> None:
        async with self._lock:
            if websocket in self._connections:
                self._rooms[websocket] = room

    async def disconnect(self, websocket: WebSocket) -> None:
        async with self._lock:
            existed = websocket in self._connections
            self._connections.pop(websocket, None)
            self._rooms.pop(websocket, None)
        if existed:
            await self.broadcast_presence()

    async def broadcast(self, event_type: str, payload: dict[str, Any], room: str | None = None) -> None:
        message = {"type": event_type, "data": payload}
        async with self._lock:
            if room is None:
                targets = list(self._connections.keys())
            else:
                targets = [ws for ws, r in self._rooms.items() if r == room]

        dead: list[WebSocket] = []
        for ws in targets:
            try:
                await ws.send_json(message)
            except Exception:
                dead.append(ws)

        if dead:
            async with self._lock:
                for ws in dead:
                    self._connections.pop(ws, None)
                    self._rooms.pop(ws, None)
            await self.broadcast_presence()

    async def broadcast_presence(self) -> None:
        async with self._lock:
            count = len(self._connections)
            targets = list(self._connections.keys())

        message = {"type": "presence", "data": {"online": count}}
        dead: list[WebSocket] = []
        for ws in targets:
            try:
                await ws.send_json(message)
            except Exception:
                dead.append(ws)

        if dead:
            async with self._lock:
                for ws in dead:
                    self._connections.pop(ws, None)
                    self._rooms.pop(ws, None)


ws_manager = ConnectionManager()
