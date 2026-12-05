const state = {
  token: localStorage.getItem("relay_arcade_token") || "",
  user: null,
  authMode: "login",
  view: "feed",
  sort: "latest",
  searchQuery: "",
  posts: [],
  chatMessages: [],
  openComments: {},
  expandedPosts: {},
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
  for (let i = 0; i < username.length; i += 1) {
    h = (h * 31 + username.charCodeAt(i)) % 360;
  }
  return `background:hsl(${h},42%,22%);color:hsl(${h},85%,82%)`;
}

function initials(name) {
  const clean = String(name || "?").trim();
  return clean.slice(0, 2).toUpperCase();
}

function relTime(iso) {
  const ts = Date.parse(iso.endsWith("Z") ? iso : `${iso}Z`);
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

async function api(path, opts = {}) {
  const headers = Object.assign({ "Content-Type": "application/json" }, opts.headers || {});
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  const res = await fetch(path, Object.assign({}, opts, { headers }));
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 503 && data.waking) {
      showToast("Server is waking up, retry in a few seconds...");
    }
    throw new Error(data.detail || data.error || `HTTP ${res.status}`);
  }
  return data;
}

function renderAuthUI() {
  const railCard = document.getElementById("railUserCard");
  const mobileSlot = document.getElementById("mobileAuthSlot");
  const composer = document.getElementById("inlineComposer");
  const compAvatar = document.getElementById("composerAvatar");

  if (state.user) {
    const style = avatarStyle(state.user.username);
    const ini = initials(state.user.display_name || state.user.username);
    railCard.innerHTML = `
      <div class="row between">
        <button class="author-btn" onclick="openProfile('${esc(state.user.username)}')">
          <span class="avatar avatar-sm" style="${style}">${esc(ini)}</span>
          <div>
            <div style="font-size:0.86rem;font-weight:600">${esc(state.user.display_name)}</div>
            <div class="muted">@${esc(state.user.username)}</div>
          </div>
        </button>
        <button class="btn btn-ghost" style="padding:6px 10px;font-size:0.8rem" onclick="logout()">Out</button>
      </div>`;
    mobileSlot.innerHTML = `
      <button class="author-btn" onclick="openProfile('${esc(state.user.username)}')">
        <span class="avatar avatar-sm" style="${style}">${esc(ini)}</span>
      </button>`;
    compAvatar.setAttribute("style", style);
    compAvatar.textContent = ini;
    composer.classList.remove("hidden");
  } else {
    railCard.innerHTML = `<button class="btn btn-ghost btn-full" onclick="openAuthSheet()">Sign In / Join</button>`;
    mobileSlot.innerHTML = `<button class="btn" style="padding:6px 11px;font-size:0.8rem" onclick="openAuthSheet()">Sign In</button>`;
    composer.classList.add("hidden");
  }
}

function setView(view) {
  state.view = view;
  document.getElementById("feedView").classList.toggle("hidden", view !== "feed");
  document.getElementById("exploreView").classList.toggle("hidden", view !== "explore");
  document.getElementById("loungeView").classList.toggle("hidden", view !== "lounge");

  document.querySelectorAll("[data-view]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.view === view);
  });

  if (view === "explore") renderExplore();
  if (view === "lounge") scrollChats();
}

function getSortedPosts(list) {
  const copy = [...list];
  if (state.sort === "top") {
    copy.sort((a, b) => (b.like_count + b.comment_count) - (a.like_count + a.comment_count) || b.id - a.id);
  } else {
    copy.sort((a, b) => b.id - a.id);
  }
  return copy;
}

function renderPostCard(p) {
  const isOwner = state.user && state.user.id === p.author.id;
  const isLong = p.content.length > 260 || p.content.split("\n").length > 5;
  const expanded = Boolean(state.expandedPosts[p.id]);
  const style = avatarStyle(p.author.username);
  const ini = initials(p.author.display_name || p.author.username);
  const comments = state.openComments[p.id];

  const commentsHtml = comments ? `
    <div class="comments-drawer">
      ${comments.length
        ? comments.map((c) => `
            <div class="comment-row">
              <strong>@${esc(c.author.username)}</strong>
              <span class="muted">· ${esc(relTime(c.created_at))}</span>
              <div>${esc(c.content)}</div>
            </div>`).join("")
        : `<div class="muted">No replies yet.</div>`}
      ${state.user
        ? `<form class="row" style="margin-top:8px" onsubmit="submitComment(event, ${p.id})">
             <input id="cinput-${p.id}" class="input" type="text" maxlength="300" placeholder="Write a reply..." required />
             <button class="btn" type="submit">Reply</button>
           </form>`
        : `<div class="muted" style="margin-top:6px"><a href="#" onclick="openAuthSheet();return false;">Sign in</a> to reply.</div>`}
    </div>` : "";

  return `
    <article class="post-card" id="post-${p.id}">
      <div class="avatar" style="${style};cursor:pointer" onclick="openProfile('${esc(p.author.username)}')">${esc(ini)}</div>
      <div class="post-main">
        <div class="post-header">
          <button class="author-btn" type="button" onclick="openProfile('${esc(p.author.username)}')">
            <span class="author-name">${esc(p.author.display_name)}</span>
            <span class="handle">@${esc(p.author.username)}</span>
          </button>
          <span class="time">${esc(relTime(p.created_at))}</span>
        </div>
        <div class="post-body ${isLong && !expanded ? "clamped" : ""}">${esc(p.content)}</div>
        ${isLong ? `<button class="show-more-btn" type="button" onclick="toggleExpand(${p.id})">${expanded ? "Show less" : "Show more"}</button>` : ""}
        <div class="post-actions">
          <div class="row">
            <button class="icon-btn ${p.liked_by_me ? "liked" : ""}" type="button" onclick="toggleLike(${p.id})">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="${p.liked_by_me ? "currentColor" : "none"}" stroke="currentColor" stroke-width="2">
                <path d="M12 21s-7-4.35-9.5-8.4C.6 9.5 2.2 5.5 6 5.1c2.1-.2 4 .9 5 2.4 1-1.5 2.9-2.6 5-2.4 3.8.4 5.4 4.4 3.5 7.5C19 16.65 12 21 12 21z"/>
              </svg>
              <span>${p.like_count}</span>
            </button>
            <button class="icon-btn" type="button" onclick="toggleComments(${p.id})">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M21 15a4 4 0 0 1-4 4H8l-5 3V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4z"/>
              </svg>
              <span>${p.comment_count}</span>
            </button>
          </div>
          ${isOwner ? `<button class="btn btn-danger" style="padding:4px 9px;font-size:0.78rem" type="button" onclick="deletePost(${p.id})">Delete</button>` : ""}
        </div>
        ${commentsHtml}
      </div>
    </article>`;
}

function renderPosts() {
  const list = document.getElementById("postsList");
  const sorted = getSortedPosts(state.posts);
  if (!sorted.length) {
    list.innerHTML = `<div class="post-card muted">No posts yet. Start the conversation!</div>`;
    return;
  }
  list.innerHTML = sorted.map(renderPostCard).join("");
}

function renderExplore() {
  const q = state.searchQuery.trim().toLowerCase();
  const jump = document.getElementById("exploreUserJump");
  if (q.startsWith("@") && q.length > 1) {
    const handle = q.slice(1);
    jump.innerHTML = `<a href="#" onclick="openProfile('${esc(handle)}');return false;">View profile @${esc(handle)}</a>`;
  } else {
    jump.textContent = "";
  }
  const filtered = q
    ? state.posts.filter((p) =>
        p.content.toLowerCase().includes(q.replace(/^@/, "")) ||
        p.author.username.toLowerCase().includes(q.replace(/^@/, "")) ||
        p.author.display_name.toLowerCase().includes(q))
    : getSortedPosts(state.posts);

  const box = document.getElementById("explorePostsList");
  box.innerHTML = filtered.length
    ? filtered.map(renderPostCard).join("")
    : `<div class="post-card muted">No matching posts.</div>`;
}

function toggleExpand(postId) {
  state.expandedPosts[postId] = !state.expandedPosts[postId];
  renderPosts();
  if (state.view === "explore") renderExplore();
}

async function loadFeed() {
  const list = document.getElementById("postsList");
  list.innerHTML = `<div class="skeleton"></div><div class="skeleton"></div><div class="skeleton"></div>`;
  try {
    const data = await api("/api/posts");
    state.posts = data.posts;
    renderPosts();
    if (state.view === "explore") renderExplore();
  } catch (err) {
    list.innerHTML = `<div class="post-card muted">${esc(err.message)}</div>`;
  }
}

async function publishPost(content) {
  await api("/api/posts", { method: "POST", body: JSON.stringify({ content }) });
}

async function toggleLike(postId) {
  if (!state.user) return openAuthSheet();
  try {
    const res = await api(`/api/posts/${postId}/like`, { method: "POST" });
    const post = state.posts.find((p) => p.id === postId);
    if (post) {
      post.liked_by_me = res.liked;
      post.like_count = res.like_count;
      renderPosts();
      if (state.view === "explore") renderExplore();
    }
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
    if (state.view === "explore") renderExplore();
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
    await api(`/api/posts/${postId}/comments`, {
      method: "POST",
      body: JSON.stringify({ content }),
    });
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
    if (state.view === "explore") renderExplore();
  } catch (err) {
    showToast(err.message);
  }
}

async function openProfile(username) {
  try {
    const { profile } = await api(`/api/users/${encodeURIComponent(username)}`);
    const canFollow = state.user && state.user.id !== profile.id;
    const isMe = state.user && state.user.id === profile.id;
    const style = avatarStyle(profile.username);
    document.getElementById("profileBody").innerHTML = `
      <div class="row" style="gap:14px;margin-bottom:10px">
        <div class="avatar avatar-lg" style="${style}">${esc(initials(profile.display_name || profile.username))}</div>
        <div>
          <h3 style="margin:0">${esc(profile.display_name)}</h3>
          <div class="muted">@${esc(profile.username)}</div>
        </div>
      </div>
      <p style="margin:8px 0 12px;color:var(--text-2)">${esc(profile.bio || "No bio yet.")}</p>
      <div class="row muted" style="gap:16px;margin-bottom:14px">
        <span><strong style="color:var(--text)">${profile.posts_count}</strong> posts</span>
        <span><strong id="profFollowers" style="color:var(--text)">${profile.followers_count}</strong> followers</span>
        <span><strong style="color:var(--text)">${profile.following_count}</strong> following</span>
      </div>
      ${canFollow ? `<button id="followBtn" class="btn btn-full" type="button" onclick="toggleFollow('${esc(profile.username)}')">${profile.is_following ? "Unfollow" : "Follow"}</button>` : ""}
      ${isMe ? `<button class="btn btn-ghost btn-full" type="button" onclick="logout();closeProfileSheet()">Log Out</button>` : ""}
    `;
    document.getElementById("profileSheet").classList.remove("hidden");
  } catch (err) {
    showToast(err.message);
  }
}

function closeProfileSheet() {
  document.getElementById("profileSheet").classList.add("hidden");
}

async function toggleFollow(username) {
  try {
    const res = await api(`/api/users/${encodeURIComponent(username)}/follow`, { method: "POST" });
    document.getElementById("profFollowers").textContent = res.followers_count;
    document.getElementById("followBtn").textContent = res.following ? "Unfollow" : "Follow";
  } catch (err) {
    showToast(err.message);
  }
}

function renderChatMessageHTML(msg) {
  return `<div class="chat-bubble"><strong>@${esc(msg.author.username)}</strong> ${esc(msg.content)}</div>`;
}

function scrollChats() {
  ["railChatStream", "mobileChatStream"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.scrollTop = el.scrollHeight;
  });
}

function renderAllChat() {
  const html = state.chatMessages.map(renderChatMessageHTML).join("");
  document.getElementById("railChatStream").innerHTML = html;
  document.getElementById("mobileChatStream").innerHTML = html;
  scrollChats();
}

function appendChatMessage(msg) {
  state.chatMessages.push(msg);
  if (state.chatMessages.length > 80) state.chatMessages.shift();
  const frag = renderChatMessageHTML(msg);
  document.getElementById("railChatStream").insertAdjacentHTML("beforeend", frag);
  document.getElementById("mobileChatStream").insertAdjacentHTML("beforeend", frag);
  scrollChats();
}

async function loadChat() {
  try {
    const data = await api("/api/chat");
    state.chatMessages = data.messages;
    renderAllChat();
  } catch (err) {
    showToast(err.message);
  }
}

function connectWS() {
  if (state.pingTimer) clearInterval(state.pingTimer);
  if (state.ws) {
    state.ws.onclose = null;
    state.ws.close();
  }
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const qs = state.token ? `?token=${encodeURIComponent(state.token)}` : "";
  const ws = new WebSocket(`${proto}//${location.host}/ws${qs}`);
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
      document.getElementById("onlineText").textContent = `${msg.data.online} live`;
    } else if (msg.type === "new_post") {
      if (!state.posts.some((p) => p.id === msg.data.id)) {
        state.posts.unshift(msg.data);
        renderPosts();
        if (state.view === "explore") renderExplore();
      }
    } else if (msg.type === "post_deleted") {
      state.posts = state.posts.filter((p) => p.id !== msg.data.post_id);
      renderPosts();
      if (state.view === "explore") renderExplore();
    } else if (msg.type === "post_liked") {
      const p = state.posts.find((x) => x.id === msg.data.post_id);
      if (p) {
        p.like_count = msg.data.like_count;
        renderPosts();
      }
    } else if (msg.type === "new_comment") {
      const p = state.posts.find((x) => x.id === msg.data.post_id);
      if (p) p.comment_count = msg.data.comment_count;
      if (state.openComments[msg.data.post_id]) {
        state.openComments[msg.data.post_id].push(msg.data.comment);
      }
      renderPosts();
    } else if (msg.type === "chat_message") {
      appendChatMessage(msg.data);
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

function openAuthSheet() {
  document.getElementById("authSheet").classList.remove("hidden");
}

function closeAuthSheet() {
  document.getElementById("authSheet").classList.add("hidden");
}

function openComposeSheet() {
  if (!state.user) return openAuthSheet();
  document.getElementById("composeSheet").classList.remove("hidden");
  document.getElementById("sheetPostText").focus();
}

function closeComposeSheet() {
  document.getElementById("composeSheet").classList.add("hidden");
}

function logout() {
  state.token = "";
  state.user = null;
  localStorage.removeItem("relay_arcade_token");
  renderAuthUI();
  connectWS();
  loadFeed();
}

function sendChatFromInput(inputId) {
  if (!state.user) return openAuthSheet();
  const input = document.getElementById(inputId);
  const content = input.value.trim();
  if (!content) return;
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
    showToast("WebSocket reconnecting...");
    return;
  }
  state.ws.send(JSON.stringify({ type: "chat", content }));
  input.value = "";
}

// Event bindings
document.querySelectorAll("[data-view]").forEach((btn) => {
  btn.onclick = () => setView(btn.dataset.view);
});

document.querySelectorAll("[data-sort]").forEach((btn) => {
  btn.onclick = () => {
    state.sort = btn.dataset.sort;
    document.querySelectorAll("[data-sort]").forEach((b) => b.classList.toggle("active", b === btn));
    renderPosts();
  };
});

document.getElementById("railComposeBtn").onclick = openComposeSheet;
document.getElementById("mobileComposeBtn").onclick = openComposeSheet;
document.getElementById("railProfileBtn").onclick = () => state.user ? openProfile(state.user.username) : openAuthSheet();
document.getElementById("mobileProfileBtn").onclick = () => state.user ? openProfile(state.user.username) : openAuthSheet();

document.getElementById("closeAuthBtn").onclick = closeAuthSheet;
document.getElementById("closeComposeBtn").onclick = closeComposeSheet;
document.getElementById("closeProfileBtn").onclick = closeProfileSheet;

["authSheet", "composeSheet", "profileSheet"].forEach((id) => {
  document.getElementById(id).addEventListener("click", (e) => {
    if (e.target.id === id) e.target.classList.add("hidden");
  });
});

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
  document.getElementById("authSubmitBtn").textContent = "Create Account";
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
    const res = await api(`/api/auth/${state.authMode}`, {
      method: "POST",
      body: JSON.stringify(body),
    });
    state.token = res.token;
    state.user = res.user;
    localStorage.setItem("relay_arcade_token", res.token);
    closeAuthSheet();
    renderAuthUI();
    connectWS();
    loadFeed();
  } catch (err) {
    showToast(err.message);
  }
};

document.getElementById("inlinePostText").addEventListener("input", (e) => {
  document.getElementById("inlineCharCount").textContent = `${e.target.value.length} / 500`;
});

document.getElementById("sheetPostText").addEventListener("input", (e) => {
  document.getElementById("sheetCharCount").textContent = `${e.target.value.length} / 500`;
});

document.getElementById("inlineComposer").onsubmit = async (e) => {
  e.preventDefault();
  const ta = document.getElementById("inlinePostText");
  const content = ta.value.trim();
  if (!content) return;
  try {
    await publishPost(content);
    ta.value = "";
    document.getElementById("inlineCharCount").textContent = "0 / 500";
  } catch (err) {
    showToast(err.message);
  }
};

document.getElementById("sheetComposeForm").onsubmit = async (e) => {
  e.preventDefault();
  const ta = document.getElementById("sheetPostText");
  const content = ta.value.trim();
  if (!content) return;
  try {
    await publishPost(content);
    ta.value = "";
    document.getElementById("sheetCharCount").textContent = "0 / 500";
    closeComposeSheet();
  } catch (err) {
    showToast(err.message);
  }
};

document.getElementById("railChatForm").onsubmit = (e) => {
  e.preventDefault();
  sendChatFromInput("railChatInput");
};

document.getElementById("mobileChatForm").onsubmit = (e) => {
  e.preventDefault();
  sendChatFromInput("mobileChatInput");
};

document.getElementById("exploreSearchInput").addEventListener("input", (e) => {
  state.searchQuery = e.target.value;
  renderExplore();
});

document.getElementById("railSearchInput").addEventListener("keydown", (e) => {
  if (e.key !== "Enter") return;
  e.preventDefault();
  const val = e.target.value.trim();
  if (val.startsWith("@") && val.length > 1) {
    openProfile(val.slice(1));
  } else {
    state.searchQuery = val;
    document.getElementById("exploreSearchInput").value = val;
    setView("explore");
  }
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
  loadFeed();
  loadChat();
  connectWS();
})();
