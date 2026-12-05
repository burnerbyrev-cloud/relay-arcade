# Relay Arcade (Render Backend + Cloudflare Worker Smart Proxy)

Full-stack social media app featuring REST APIs, real-time WebSockets (live feed updates + global chat + online presence), and a Cloudflare Worker proxy that handles Render cold starts and WebSocket tunneling.

## Structure
- `backend/` — Python FastAPI + WebSockets (`app.py`, `db.py`, `security.py`, `ws_manager.py`, `static/index.html`)
- `cloudflare-worker/` — Cloudflare Worker proxy (`worker.js`, `wrangler.toml`)
- `render.yaml` — Render Blueprint for the backend service

---

## 1. Deploy the Backend on Render
1. Push this `social-app/` folder to a GitHub repository.
2. In Render, choose **New > Blueprint** and connect the repository (or create a **Web Service** with **Root Directory:** `backend`, **Build:** `pip install -r requirements.txt`, **Start:** `uvicorn app:app --host 0.0.0.0 --port $PORT`, **Health Check:** `/healthz`).
3. **Database persistence:** Out of the box, the backend uses SQLite (`social.db`), which resets on Render Free restarts. For persistent users & posts, add a `DATABASE_URL` environment variable pointing to a free PostgreSQL database (e.g., Neon, Supabase, or Render Postgres).

---

## 2. Deploy the Cloudflare Worker Proxy
1. In the [Cloudflare Dashboard](https://dash.cloudflare.com/), go to **Workers & Pages > Create > Create Worker**.
2. Paste the contents of `cloudflare-worker/worker.js` and deploy.
3. Under the Worker's **Settings > Variables and Secrets**, add:
   - `RENDER_ORIGIN` = `https://<your-render-app>.onrender.com`
   - `ENABLE_KEEPALIVE` = `"false"` *(set `"true"` + add a Cron Trigger `*/10 * * * *` only if you want to keep 1 Render service warm; watch Render's 750 free hours/month workspace cap)*
4. Open your Worker URL (`https://<worker-name>.<your-subdomain>.workers.dev`)—both REST `/api/*` and WebSocket `/ws` traffic will route through Cloudflare!
