/**
 * Cloudflare Worker smart proxy for Render backend (REST API + WebSockets + wake fallback).
 * Set RENDER_ORIGIN (e.g. "https://relay-arcade.onrender.com") in Worker variables.
 */

const WAKING_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="refresh" content="4" />
  <title>Waking up server...</title>
  <style>
    body {
      margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: #0b0f17; color: #e6edf7; display: grid; place-items: center; min-height: 100vh;
    }
    .box { text-align: center; padding: 24px; border: 1px solid #232d3f; border-radius: 12px; background: #131a26; max-width: 380px; }
    .muted { color: #8b9bb4; font-size: 0.9rem; }
  </style>
</head>
<body>
  <div class="box">
    <h2>Waking up server...</h2>
    <p class="muted">Your Render backend was sleeping and is starting now. This page refreshes automatically.</p>
  </div>
</body>
</html>`;

function getOriginHost(env) {
  const raw = (env.RENDER_ORIGIN || "").trim();
  if (!raw) throw new Error("RENDER_ORIGIN environment variable is not configured.");
  return new URL(raw).host;
}

function wakingResponse(request) {
  const url = new URL(request.url);
  if (url.pathname.startsWith("/api/")) {
    return new Response(
      JSON.stringify({ error: "Backend is waking up, retry in a few seconds.", waking: true }),
      {
        status: 503,
        headers: {
          "Content-Type": "application/json",
          "Retry-After": "4",
          "Cache-Control": "no-store",
        },
      }
    );
  }
  return new Response(WAKING_HTML, {
    status: 503,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Retry-After": "4",
      "Cache-Control": "no-store",
    },
  });
}

async function proxyWebSocket(request, targetHost) {
  const url = new URL(request.url);
  const targetUrl = `https://${targetHost}${url.pathname}${url.search}`;

  const headers = new Headers(request.headers);
  headers.set("Host", targetHost);

  const originResp = await fetch(targetUrl, {
    method: request.method,
    headers,
  });

  if (!originResp.webSocket) {
    return new Response("Origin did not accept WebSocket upgrade", {
      status: originResp.status || 502,
    });
  }

  const pair = new WebSocketPair();
  const [client, server] = Object.values(pair);

  server.accept();
  const originWs = originResp.webSocket;
  originWs.accept();

  server.addEventListener("message", (event) => {
    try {
      originWs.send(event.data);
    } catch {
      server.close(1011, "Origin send failed");
    }
  });

  originWs.addEventListener("message", (event) => {
    try {
      server.send(event.data);
    } catch {
      originWs.close(1011, "Client send failed");
    }
  });

  server.addEventListener("close", (event) => {
    try {
      originWs.close(event.code || 1000, event.reason || "");
    } catch {}
  });

  originWs.addEventListener("close", (event) => {
    try {
      server.close(event.code || 1000, event.reason || "");
    } catch {}
  });

  server.addEventListener("error", () => {
    try {
      originWs.close(1011, "Client socket error");
    } catch {}
  });

  originWs.addEventListener("error", () => {
    try {
      server.close(1011, "Origin socket error");
    } catch {}
  });

  return new Response(null, { status: 101, webSocket: client });
}

export default {
  async fetch(request, env, ctx) {
    let targetHost;
    try {
      targetHost = getOriginHost(env);
    } catch (err) {
      return new Response(err.message, { status: 500 });
    }

    const upgrade = (request.headers.get("Upgrade") || "").toLowerCase();
    if (upgrade === "websocket") {
      try {
        return await proxyWebSocket(request, targetHost);
      } catch {
        return new Response("WebSocket origin unavailable (possibly waking up)", { status: 503 });
      }
    }

    const url = new URL(request.url);
    const targetUrl = `https://${targetHost}${url.pathname}${url.search}`;
    const headers = new Headers(request.headers);
    headers.set("Host", targetHost);

    try {
      const resp = await fetch(targetUrl, {
        method: request.method,
        headers,
        body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
        redirect: "manual",
        signal: AbortSignal.timeout(12000),
      });

      if (resp.status === 502 || resp.status === 503 || resp.status === 504) {
        return wakingResponse(request);
      }
      return resp;
    } catch {
      // Trigger a non-blocking wake-up ping in case the request timed out mid-boot.
      ctx.waitUntil(fetch(`https://${targetHost}/healthz`).catch(() => {}));
      return wakingResponse(request);
    }
  },

  async scheduled(_controller, env, ctx) {
    if ((env.ENABLE_KEEPALIVE || "").toLowerCase() !== "true") {
      return;
    }
    const targetHost = getOriginHost(env);
    ctx.waitUntil(fetch(`https://${targetHost}/healthz`).catch(() => {}));
  },
};
