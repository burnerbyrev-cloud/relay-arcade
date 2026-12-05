const state = {
  token: localStorage.getItem("relay_arcade_token") || "",
  user: null,
  authMode: "login",
  view: "home",
  gameFilter: "All",
  chatRoom: "global",
  posts: [],
  squads: [],
  streams: [],
  chatMessages: [],
  openComments: {},
  ws: null,
  wsBackoff: 1000,
  pingTimer: null,
};

function esc(str) {
  return String(str ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function avatarStyle(username) {
  let h = 0;
  for (let i = 0; i < username.length; i += 1) h = (h * 31 + username.charCodeAt(i)) % 360;
  return `background:hsl(${h},55%,28%);color:#fff`;
}

function frameClass(frame) {
  return ["orange", "gold", "neon", "cyber"].includes(frame) ? `frame-${frame}` : "frame-orange";
}

function initials(name) {
  return String(name || "?").trim().slice(0, 2).toUpperCase();
}

function relTime(iso) {
  const ts = Date.parse(String(iso).endsWith("Z") ? iso : `${iso}Z`);
  if (Number.isNaN(ts)) return "";
  const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (sec < 45) return "just now";
  if (sec < 3600) return `${Math.floor(sec / 60)}m`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h`;
  return `${Math.floor(sec / 86400)}d`;
}

let toastTimer = null;
function showToast(msg) {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), 3500);
}

function openSheet(id) { document.getElementById(id).classList.remove("hidden"); }
function closeSheet(id) { document.getElementById(id).classList.add("hidden"); }

async function api(path, opts = {}) {
  const headers = Object.assign({ "Content-Type": "application/json" }, opts.headers || {});
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  const res = await fetch(path, Object.assign({}, opts, { headers }));
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.detail || data.error || `HTTP ${res.status}`);
  return data;
}

function renderAuthUI() {
  const railCard = document.getElementById("railUserCard");
  const mobileSlot = document.getElementById("mobileAuthSlot");
  const tokenPill = document.getElementById("tokenBalancePill");

  if (state.user) {
    const style = avatarStyle(state.user.username);
    const fcls = frameClass(state.user.frame);
    const ini = initials(state.user.display_name || state.user.username);
    tokenPill.textContent = `🪙 ${state.user.tokens}`;
    tokenPill.classList.remove("hidden");

    railCard.innerHTML = `
      <div class="widget-card" style="padding:10px">
        <div class="row between">
          <div class="row" style="cursor:pointer" onclick="openProfile('${esc(state.user.username)}')">
            <div class="avatar avatar-sm ${fcls}" style="${style}">${esc(ini)}</div>
            <div>
              <div style="font-weight:700;font-size:0.84rem">${esc(state.user.display_name)}</div>
              <div class="row" style="gap:4px"><span class="lv-badge">Lv.${state.user.level}</span><span class="rank-badge">${esc(state.user.rank)}</span></div>
            </div>
          </div>
          <button class="btn btn-ghost" style="padding:5px 8px;font-size:0.75rem" onclick="logout()">Out</button>
        </div>
      </div>`;
    mobileSlot.innerHTML = `<div class="avatar avatar-sm ${fcls}" style="${style}" onclick="openProfile('${esc(state.user.username)}')">${esc(ini)}</div>`;
  } else {
    tokenPill.classList.add("hidden");
    railCard.innerHTML = `<button class="btn btn-outline btn-full" onclick="openSheet('authSheet')">Sign In / Join</button>`;
    mobileSlot.innerHTML = `<button class="btn" style="padding:5px 10px;font-size:0.78rem" onclick="openSheet('authSheet')">Sign In</button>`;
  }
}

function setView(view) {
  state.view = view;
  const titles = { home: "Arcade Feed", squads: "Gaming Squads", chat: "Live Lounge" };
  document.getElementById("pageHeading").textContent = titles[view] || "Relay Arcade";
  document.getElementById("homeView").classList.toggle("hidden", view !== "home");
  document.getElementById("squadsView").classList.toggle("hidden", view !== "squads");
  document.getElementById("chatView").classList.toggle("hidden", view !== "chat");

  document.querySelectorAll("[data-view]").forEach((b) => b.classList.toggle("active", b.dataset.view === view));
  if (view === "squads") loadSquads();
  if (view === "chat") scrollChats();
}

function renderStreams() {
  const strip = document.getElementById("streamsStrip");
  if (!state.streams.length) {
    strip.innerHTML = `<div class="stream-card" style="min-width:100%;max-width:none;padding:14px" onclick="requireAuth(() => openSheet('streamCreateSheet'))">
      <div class="row between">
        <div><strong>No active streams yet</strong><div class="muted">Tap Go Live to start the first Arcade room!</div></div>
        <span class="live-badge">GO LIVE</span>
      </div>
    </div>`;
    return;
  }
  strip.innerHTML = state.streams.map((s) => `
    <div class="stream-card" onclick="openStreamViewer(${s.id})">
      <div class="stream-thumb">
        <div class="row between"><span class="live-badge">LIVE</span><span class="game-chip">${esc(s.game_tag)}</span></div>
        <div class="row"><span class="lv-badge">Lv.${s.host.level}</span><span class="muted" style="color:#fff">${esc(s.host.display_name)}</span></div>
      </div>
      <div class="stream-meta">
        <div class="stream-title">${esc(s.title)}</div>
        <div class="muted">@${esc(s.host.username)}</div>
      </div>
    </div>`).join("");
}

function renderPosts() {
  const list = document.getElementById("postsList");
  if (!state.posts.length) {
    list.innerHTML = `<div class="feed-card muted">No posts in this game channel yet. Tap + to drop the first post!</div>`;
    return;
  }
  list.innerHTML = state.posts.map((p) => {
    const isOwner = state.user && state.user.id === p.author.id;
    const fcls = frameClass(p.author.frame);
    const comments = state.openComments[p.id];
    const commentsHtml = comments ? `
      <div class="comments-box">
        ${comments.length
          ? comments.map((c) => `
              <div class="comment-item">
                <strong>@${esc(c.author.username)}</strong> <span class="lv-badge">Lv.${c.author.level}</span>
                <div>${esc(c.content)}</div>
              </div>`).join("")
          : `<div class="muted">No replies yet.</div>`}
        ${state.user
          ? `<form class="row" style="margin-top:8px" onsubmit="submitComment(event, ${p.id})">
               <input id="cinput-${p.id}" class="input" type="text" maxlength="300" placeholder="Reply..." required />
               <button class="btn" type="submit">Send</button>
             </form>`
          : `<div class="muted" style="margin-top:6px">Sign in to reply.</div>`}
      </div>` : "";

    return `
      <article class="feed-card">
        <div class="row between">
          <div class="row">
            <div class="avatar ${fcls}" style="${avatarStyle(p.author.username)}" onclick="openProfile('${esc(p.author.username)}')">
              ${esc(initials(p.author.display_name))}
            </div>
            <div>
              <div class="row" style="gap:5px;flex-wrap:wrap">
                <strong style="cursor:pointer" onclick="openProfile('${esc(p.author.username)}')">${esc(p.author.display_name)}</strong>
                <span class="lv-badge">Lv.${p.author.level}</span>
                <span class="rank-badge">${esc(p.author.rank)}</span>
              </div>
              <div class="muted">@${esc(p.author.username)} · ${esc(relTime(p.created_at))}</div>
            </div>
          </div>
          <span class="game-chip">${esc(p.game_tag)}</span>
        </div>
        <div class="post-content">${esc(p.content)}</div>
        <div class="action-bar">
          <div class="row">
            <button class="act-btn ${p.liked_by_me ? "liked" : ""}" type="button" onclick="toggleLike(${p.id})">
              ❤️ <span>${p.like_count}</span>
            </button>
            <button class="act-btn buff" type="button" onclick="sendBuff(${p.id})" title="Send 10-token Buff">
              ⚡ Buff <span>${p.buff_total}</span>
            </button>
            <button class="act-btn" type="button" onclick="toggleComments(${p.id})">
              💬 <span>${p.comment_count}</span>
            </button>
          </div>
          ${isOwner ? `<button class="btn btn-danger" style="padding:4px 8px;font-size:0.75rem" type="button" onclick="deletePost(${p.id})">Delete</button>` : ""}
        </div>
        ${commentsHtml}
      </article>`;
  }).join("");
}

function renderSquads() {
  const box = document.getElementById("squadsList");
  if (!state.squads.length) {
    box.innerHTML = `<div class="squad-card muted">No squads yet. Create one to build your gaming team!</div>`;
    return;
  }
  box.innerHTML = state.squads.map((s) => `
    <div class="squad-card">
      <div class="row between">
        <div>
          <strong style="font-size:1rem">${esc(s.name)}</strong>
          <div class="muted">Host @${esc(s.owner.username)} · ${s.member_count}/${s.max_members} members</div>
        </div>
        <span class="game-chip">${esc(s.game_tag)}</span>
      </div>
      <div style="color:var(--text-2)">${esc(s.description || "Open squad lobby.")}</div>
      <div class="row between">
        <button class="btn ${s.joined_by_me ? "btn-ghost" : ""}" style="padding:7px 14px" type="button" onclick="toggleSquadJoin(${s.id})">
          ${s.joined_by_me ? "Joined ✓" : "Join Squad"}
        </button>
        <button class="btn btn-outline" style="padding:7px 14px" type="button" onclick="enterChatRoom('squad:${s.id}', '${esc(s.name)}')">
          Squad Chat
        </button>
      </div>
    </div>`).join("");
}

function requireAuth(fn) {
  if (!state.user) return openSheet("authSheet");
  fn();
}

async function loadStreams() {
  try {
    const data = await api("/api/streams");
    state.streams = data.streams;
    renderStreams();
  } catch (err) {
    showToast(err.message);
  }
}

async function loadFeed() {
  try {
    const q = state.gameFilter !== "All" ? `?game=${encodeURIComponent(state.gameFilter)}` : "";
    const data = await api(`/api/posts${q}`);
    state.posts = data.posts;
    renderPosts();
  } catch (err) {
    showToast(err.message);
  }
}

async function loadSquads() {
  try {
    const data = await api("/api/squads");
    state.squads = data.squads;
    renderSquads();
    syncRoomSelect();
  } catch (err) {
    showToast(err.message);
  }
}

function syncRoomSelect() {
  const sel = document.getElementById("chatRoomSelect");
  const cur = state.chatRoom;
  let opts = `<option value="global">Global Lounge</option>`;
  state.squads.forEach((s) => {
    opts += `<option value="squad:${s.id}">Squad: ${esc(s.name)}</option>`;
  });
  state.streams.forEach((st) => {
    opts += `<option value="stream:${st.id}">Live: ${esc(st.title)}</option>`;
  });
  sel.innerHTML = opts;
  sel.value = cur;
}

async function toggleLike(postId) {
  if (!state.user) return openSheet("authSheet");
  try {
    const res = await api(`/api/posts/${postId}/like`, { method: "POST" });
    const p = state.posts.find((x) => x.id === postId);
    if (p) {
      p.liked_by_me = res.liked;
      p.like_count = res.like_count;
      renderPosts();
    }
  } catch (err) {
    showToast(err.message);
  }
}

async function sendBuff(postId) {
  if (!state.user) return openSheet("authSheet");
  try {
    const res = await api(`/api/posts/${postId}/buff`, { method: "POST" });
    state.user.tokens = res.tokens;
    renderAuthUI();
    const p = state.posts.find((x) => x.id === postId);
    if (p) {
      p.buff_total = res.buff_total;
      renderPosts();
    }
    showToast("⚡ Sent 10-token Buff!");
  } catch (err) {
    showToast(err.message);
  }
}

async function toggleComments(postId) {
  if (state.openComments[postId]) {
    delete state.openComments[postId];
    renderPosts();
    return;
  }
  try {
    const res = await api(`/api/posts/${postId}/comments`);
    state.openComments[postId] = res.comments;
    renderPosts();
  } catch (err) {
    showToast(err.message);
  }
}

async function submitComment(e, postId) {
  e.preventDefault();
  const input = document.getElementById(`cinput-${postId}`);
  const content = input.value.trim();
  if (!content) return;
  try {
    await api(`/api/posts/${postId}/comments`, { method: "POST", body: JSON.stringify({ content }) });
    input.value = "";
  } catch (err) {
    showToast(err.message);
  }
}

async function deletePost(postId) {
  try {
    await api(`/api/posts/${postId}`, { method: "DELETE" });
    state.posts = state.posts.filter((p) => p.id !== postId);
    renderPosts();
  } catch (err) {
    showToast(err.message);
  }
}

async function toggleSquadJoin(squadId) {
  if (!state.user) return openSheet("authSheet");
  try {
    const res = await api(`/api/squads/${squadId}/join`, { method: "POST" });
    const s = state.squads.find((x) => x.id === squadId);
    if (s) {
      s.joined_by_me = res.joined;
      s.member_count = res.member_count;
      renderSquads();
    }
  } catch (err) {
    showToast(err.message);
  }
}

function openStreamViewer(streamId) {
  const s = state.streams.find((x) => x.id === streamId);
  if (!s) return;
  const isHost = state.user && state.user.id === s.host.id;
  document.getElementById("streamViewBody").innerHTML = `
    <div class="row between" style="margin-bottom:10px">
      <div class="row"><span class="live-badge">LIVE</span><strong>${esc(s.title)}</strong></div>
      <button class="btn btn-ghost" onclick="closeSheet('streamViewSheet')" type="button">Close</button>
    </div>
    <div class="stream-thumb" style="height:170px;border-radius:12px;margin-bottom:12px">
      <div class="row between"><span class="game-chip">${esc(s.game_tag)}</span><span class="lv-badge">Lv.${s.host.level} ${esc(s.host.rank)}</span></div>
      <div><strong>${esc(s.host.display_name)}</strong> <span class="muted" style="color:#ddd">@${esc(s.host.username)}</span></div>
    </div>
    <div class="row between">
      <button class="btn" type="button" onclick="closeSheet('streamViewSheet');enterChatRoom('stream:${s.id}', 'Live: ${esc(s.title)}')">Join Stream Chat</button>
      ${isHost ? `<button class="btn btn-danger" type="button" onclick="endStream(${s.id})">End Stream</button>` : ""}
    </div>`;
  openSheet("streamViewSheet");
}

async function endStream(streamId) {
  try {
    await api(`/api/streams/${streamId}/end`, { method: "POST" });
    closeSheet("streamViewSheet");
    loadStreams();
  } catch (err) {
    showToast(err.message);
  }
}

async function openProfile(username) {
  try {
    const { profile } = await api(`/api/users/${encodeURIComponent(username)}`);
    const isMe = state.user && state.user.id === profile.id;
    const canFollow = state.user && !isMe;
    const pct = Math.min(100, Math.round((profile.xp_in_level / 50) * 100));
    const games = String(profile.favorite_games || "").split(",").map((g) => g.trim()).filter(Boolean);

    document.getElementById("profileBody").innerHTML = `
      <div class="profile-banner"></div>
      <div class="row between" style="margin-top:-28px;margin-bottom:10px;align-items:flex-end">
        <div class="avatar avatar-lg ${frameClass(profile.frame)}" style="${avatarStyle(profile.username)}">
          ${esc(initials(profile.display_name))}
        </div>
        <div class="row">
          <span class="lv-badge">Lv.${profile.level}</span>
          <span class="rank-badge">${esc(profile.rank)}</span>
          <span class="token-pill">🪙 ${profile.tokens}</span>
        </div>
      </div>
      <h3 style="margin:0">${esc(profile.display_name)}</h3>
      <div class="muted" style="margin-bottom:8px">@${esc(profile.username)} · ${profile.xp} Total XP</div>
      <div class="xp-track" style="margin-bottom:10px"><div class="xp-fill" style="width:${pct}%"></div></div>
      <p style="margin:0 0 10px;color:var(--text-2)">${esc(profile.bio || "Ready to squad up.")}</p>
      <div class="row" style="flex-wrap:wrap;margin-bottom:12px">
        ${games.map((g) => `<span class="game-chip">${esc(g)}</span>`).join("")}
      </div>
      <div class="row" style="gap:16px;margin-bottom:14px">
        <span><strong>${profile.posts_count}</strong> <span class="muted">Posts</span></span>
        <span><strong id="profFollowers">${profile.followers_count}</strong> <span class="muted">Followers</span></span>
        <span><strong>${profile.following_count}</strong> <span class="muted">Following</span></span>
      </div>
      ${canFollow ? `<button id="followBtn" class="btn btn-full" type="button" onclick="toggleFollow('${esc(profile.username)}')">${profile.is_following ? "Following ✓" : "Follow Gamer"}</button>` : ""}
      ${isMe ? `
        <form onsubmit="saveProfile(event)" style="border-top:1px solid var(--border);padding-top:12px">
          <strong style="font-size:0.86rem">Customize Gamer Card</strong>
          <input id="editDisplayName" class="input" type="text" value="${esc(profile.display_name)}" placeholder="Display name" style="margin:8px 0" />
          <input id="editBio" class="input" type="text" value="${esc(profile.bio)}" placeholder="Bio" style="margin-bottom:8px" />
          <input id="editGames" class="input" type="text" value="${esc(profile.favorite_games)}" placeholder="Games (comma separated)" style="margin-bottom:8px" />
          <select id="editFrame" class="input" style="margin-bottom:10px">
            <option value="orange" ${profile.frame === "orange" ? "selected" : ""}>Arcade Orange Frame</option>
            <option value="gold" ${profile.frame === "gold" ? "selected" : ""}>Legend Gold Frame</option>
            <option value="neon" ${profile.frame === "neon" ? "selected" : ""}>Squad Emerald Frame</option>
            <option value="cyber" ${profile.frame === "cyber" ? "selected" : ""}>Cyber Violet Frame</option>
          </select>
          <button class="btn btn-full" type="submit">Save Profile</button>
        </form>` : ""}
    `;
    openSheet("profileSheet");
  } catch (err) {
    showToast(err.message);
  }
}

async function saveProfile(e) {
  e.preventDefault();
  try {
    const res = await api("/api/auth/me", {
      method: "PATCH",
      body: JSON.stringify({
        display_name: document.getElementById("editDisplayName").value,
        bio: document.getElementById("editBio").value,
        favorite_games: document.getElementById("editGames").value,
        frame: document.getElementById("editFrame").value,
      }),
    });
    state.user = res.user;
    renderAuthUI();
    closeSheet("profileSheet");
    loadFeed();
    showToast("Profile updated!");
  } catch (err) {
    showToast(err.message);
  }
}

async function toggleFollow(username) {
  try {
    const res = await api(`/api/users/${encodeURIComponent(username)}/follow`, { method: "POST" });
    document.getElementById("profFollowers").textContent = res.followers_count;
    document.getElementById("followBtn").textContent = res.following ? "Following ✓" : "Follow Gamer";
  } catch (err) {
    showToast(err.message);
  }
}

function renderChatHTML(m) {
  return `<div class="chat-bubble">
    <span class="lv-badge">Lv.${m.author.level}</span>
    <strong style="color:var(--orange-2)">@${esc(m.author.username)}</strong>
    <span>${esc(m.content)}</span>
  </div>`;
}

function scrollChats() {
  ["railChatStream", "mainChatStream"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.scrollTop = el.scrollHeight;
  });
}

function renderChat() {
  const html = state.chatMessages.map(renderChatHTML).join("");
  document.getElementById("railChatStream").innerHTML = html;
  document.getElementById("mainChatStream").innerHTML = html;
  scrollChats();
}

async function loadChat() {
  try {
    const data = await api(`/api/chat?room=${encodeURIComponent(state.chatRoom)}`);
    state.chatMessages = data.messages;
    renderChat();
  } catch (err) {
    showToast(err.message);
  }
}

function enterChatRoom(room, title) {
  state.chatRoom = room;
  document.getElementById("chatRoomTitle").textContent = title || room;
  syncRoomSelect();
  setView("chat");
  loadChat();
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify({ type: "join_room", room }));
  }
}

function connectWS() {
  if (state.pingTimer) clearInterval(state.pingTimer);
  if (state.ws) { state.ws.onclose = null; state.ws.close(); }
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const qs = new URLSearchParams({ room: state.chatRoom });
  if (state.token) qs.set("token", state.token);
  const ws = new WebSocket(`${proto}//${location.host}/ws?${qs.toString()}`);
  state.ws = ws;

  ws.onopen = () => {
    state.wsBackoff = 1000;
    document.getElementById("wsDot").classList.add("live");
    document.getElementById("wsStateLabel").textContent = "Live";
    state.pingTimer = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "ping" }));
    }, 25000);
  };

  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === "presence") {
      document.getElementById("onlineText").textContent = `${msg.data.online}`;
    } else if (msg.type === "new_post") {
      if (state.gameFilter === "All" || state.gameFilter.toLowerCase() === msg.data.game_tag.toLowerCase()) {
        if (!state.posts.some((p) => p.id === msg.data.id)) {
          state.posts.unshift(msg.data);
          renderPosts();
        }
      }
    } else if (msg.type === "post_deleted") {
      state.posts = state.posts.filter((p) => p.id !== msg.data.post_id);
      renderPosts();
    } else if (msg.type === "post_liked") {
      const p = state.posts.find((x) => x.id === msg.data.post_id);
      if (p) { p.like_count = msg.data.like_count; renderPosts(); }
    } else if (msg.type === "post_buffed") {
      const p = state.posts.find((x) => x.id === msg.data.post_id);
      if (p) { p.buff_total = msg.data.buff_total; renderPosts(); }
    } else if (msg.type === "new_comment") {
      const p = state.posts.find((x) => x.id === msg.data.post_id);
      if (p) p.comment_count = msg.data.comment_count;
      if (state.openComments[msg.data.post_id]) state.openComments[msg.data.post_id].push(msg.data.comment);
      renderPosts();
    } else if (msg.type === "stream_started" || msg.type === "stream_ended") {
      loadStreams();
    } else if (msg.type === "new_squad") {
      if (state.view === "squads") loadSquads();
    } else if (msg.type === "chat_message") {
      if (msg.data.room === state.chatRoom) {
        state.chatMessages.push(msg.data);
        renderChat();
      }
    } else if (msg.type === "error") {
      showToast(msg.data.message);
    }
  };

  ws.onclose = () => {
    document.getElementById("wsDot").classList.remove("live");
    document.getElementById("wsStateLabel").textContent = "Reconnecting...";
    if (state.pingTimer) clearInterval(state.pingTimer);
    setTimeout(connectWS, state.wsBackoff);
    state.wsBackoff = Math.min(state.wsBackoff * 2, 15000);
  };
}

function sendChat(inputId) {
  if (!state.user) return openSheet("authSheet");
  const inp = document.getElementById(inputId);
  const content = inp.value.trim();
  if (!content) return;
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return showToast("Connecting...");
  state.ws.send(JSON.stringify({ type: "chat", room: state.chatRoom, content }));
  inp.value = "";
}

function logout() {
  state.token = "";
  state.user = null;
  localStorage.removeItem("relay_arcade_token");
  renderAuthUI();
  connectWS();
  loadFeed();
}

// Event bindings
document.querySelectorAll("[data-view]").forEach((b) => { b.onclick = () => setView(b.dataset.view); });
document.querySelectorAll("#gamePills .pill-btn").forEach((b) => {
  b.onclick = () => {
    state.gameFilter = b.dataset.game;
    document.querySelectorAll("#gamePills .pill-btn").forEach((x) => x.classList.toggle("active", x === b));
    loadFeed();
  };
});

document.getElementById("railPlusBtn").onclick = () => requireAuth(() => openSheet("plusSheet"));
document.getElementById("mobilePlusBtn").onclick = () => requireAuth(() => openSheet("plusSheet"));
document.getElementById("quickGoLiveBtn").onclick = () => requireAuth(() => openSheet("streamCreateSheet"));
document.getElementById("openCreateSquadBtn").onclick = () => requireAuth(() => openSheet("squadSheet"));
document.getElementById("railProfileBtn").onclick = () => state.user ? openProfile(state.user.username) : openSheet("authSheet");
document.getElementById("mobileProfileBtn").onclick = () => state.user ? openProfile(state.user.username) : openSheet("authSheet");

document.getElementById("actNewPost").onclick = () => { closeSheet("plusSheet"); openSheet("postSheet"); };
document.getElementById("actCreateSquad").onclick = () => { closeSheet("plusSheet"); openSheet("squadSheet"); };
document.getElementById("actGoLive").onclick = () => { closeSheet("plusSheet"); openSheet("streamCreateSheet"); };

document.getElementById("modeLoginBtn").onclick = () => {
  state.authMode = "login";
  document.getElementById("modeLoginBtn").classList.add("active");
  document.getElementById("modeRegBtn").classList.remove("active");
  document.getElementById("regExtras").classList.add("hidden");
  document.getElementById("authSubmitBtn").textContent = "Log In";
};
document.getElementById("modeRegBtn").onclick = () => {
  state.authMode = "register";
  document.getElementById("modeRegBtn").classList.add("active");
  document.getElementById("modeLoginBtn").classList.remove("active");
  document.getElementById("regExtras").classList.remove("hidden");
  document.getElementById("authSubmitBtn").textContent = "Join Relay Arcade";
};

document.getElementById("authForm").onsubmit = async (e) => {
  e.preventDefault();
  const body = {
    username: document.getElementById("authUsername").value.trim(),
    password: document.getElementById("authPassword").value,
  };
  if (state.authMode === "register") {
    body.display_name = document.getElementById("authDisplayName").value.trim();
    body.bio = document.getElementById("authBio").value.trim();
  }
  try {
    const res = await api(`/api/auth/${state.authMode}`, { method: "POST", body: JSON.stringify(body) });
    state.token = res.token;
    state.user = res.user;
    localStorage.setItem("relay_arcade_token", res.token);
    closeSheet("authSheet");
    renderAuthUI();
    connectWS();
    loadFeed();
  } catch (err) {
    showToast(err.message);
  }
};

document.getElementById("postForm").onsubmit = async (e) => {
  e.preventDefault();
  const content = document.getElementById("postContent").value.trim();
  if (!content) return;
  try {
    await api("/api/posts", {
      method: "POST",
      body: JSON.stringify({ content, game_tag: document.getElementById("postGameTag").value }),
    });
    document.getElementById("postContent").value = "";
    closeSheet("postSheet");
    const me = await api("/api/auth/me");
    state.user = me.user;
    renderAuthUI();
  } catch (err) {
    showToast(err.message);
  }
};

document.getElementById("squadForm").onsubmit = async (e) => {
  e.preventDefault();
  try {
    await api("/api/squads", {
      method: "POST",
      body: JSON.stringify({
        name: document.getElementById("squadName").value.trim(),
        game_tag: document.getElementById("squadGame").value,
        max_members: Number(document.getElementById("squadMax").value || 10),
        description: document.getElementById("squadDesc").value.trim(),
      }),
    });
    document.getElementById("squadForm").reset();
    closeSheet("squadSheet");
    setView("squads");
  } catch (err) {
    showToast(err.message);
  }
};

document.getElementById("streamCreateForm").onsubmit = async (e) => {
  e.preventDefault();
  try {
    const res = await api("/api/streams", {
      method: "POST",
      body: JSON.stringify({
        title: document.getElementById("streamTitle").value.trim(),
        game_tag: document.getElementById("streamGame").value,
      }),
    });
    document.getElementById("streamCreateForm").reset();
    closeSheet("streamCreateSheet");
    await loadStreams();
    openStreamViewer(res.stream.id);
  } catch (err) {
    showToast(err.message);
  }
};

document.getElementById("chatRoomSelect").onchange = (e) => {
  const val = e.target.value;
  const label = e.target.options[e.target.selectedIndex].textContent;
  enterChatRoom(val, label);
};
document.getElementById("railChatForm").onsubmit = (e) => { e.preventDefault(); sendChat("railChatInput"); };
document.getElementById("mainChatForm").onsubmit = (e) => { e.preventDefault(); sendChat("mainChatInput"); };

["plusSheet", "authSheet", "postSheet", "squadSheet", "streamCreateSheet", "streamViewSheet", "profileSheet"].forEach((id) => {
  document.getElementById(id).addEventListener("click", (e) => {
    if (e.target.id === id) closeSheet(id);
  });
});

(async function boot() {
  if (state.token) {
    try {
      const data = await api("/api/auth/me");
      state.user = data.user;
    } catch {
      state.token = "";
      localStorage.removeItem("relay_arcade_token");
    }
  }
  renderAuthUI();
  loadStreams();
  loadFeed();
  loadSquads();
  loadChat();
  connectWS();
})();
