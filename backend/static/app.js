const state = {
  token: localStorage.getItem("relay_arcade_token") || "",
  user: null,
  authMode: "login",
  tab: "home",
  feedMode: "all",
  gameFilter: "All",
  chatBox: "messages",
  activeConversation: null,
  activeStream: null,
  pendingPostImage: "",
  posts: [],
  streams: [],
  squads: [],
  inbox: [],
  publicRooms: [],
  messages: [],
  streamMessages: [],
  openComments: {},
  onlineIds: new Set(),
  ws: null,
  wsBackoff: 1000,
  pingTimer: null,
};

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function avatarColor(username) {
  let h = 0;
  for (let i = 0; i < username.length; i += 1) h = (h * 31 + username.charCodeAt(i)) % 360;
  return `hsl(${h}, 45%, 32%)`;
}

function avatarEl(user, cls = "", onclick = "") {
  const name = user?.display_name || user?.username || "?";
  const ini = name.trim().slice(0, 2).toUpperCase();
  const clickAttr = onclick ? `onclick="${onclick}"` : "";
  if (user?.avatar_url) {
    return `<div class="avatar ${cls}" ${clickAttr}><img src="${esc(user.avatar_url)}" alt="${esc(name)}" /></div>`;
  }
  return `<div class="avatar ${cls}" style="background:${avatarColor(user?.username || "x")}" ${clickAttr}>${esc(ini)}</div>`;
}

function relTime(iso) {
  if (!iso) return "";
  const ts = Date.parse(String(iso).endsWith("Z") ? iso : `${iso}Z`);
  if (Number.isNaN(ts)) return "";
  const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (sec < 45) return "now";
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
  toastTimer = setTimeout(() => el.classList.add("hidden"), 3200);
}

function openEl(id) { document.getElementById(id).classList.remove("hidden"); }
function closeEl(id) { document.getElementById(id).classList.add("hidden"); }

function openImage(url) {
  document.getElementById("lightboxImg").src = url;
  openEl("imgLightbox");
}

async function api(path, opts = {}) {
  const headers = Object.assign({}, opts.headers || {});
  if (!(opts.body instanceof FormData)) headers["Content-Type"] = "application/json";
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  const res = await fetch(path, Object.assign({}, opts, { headers }));
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.detail || data.error || `HTTP ${res.status}`);
  return data;
}

function requireAuth(fn) {
  if (!state.user) {
    openEl("authSheet");
    return false;
  }
  if (fn) fn();
  return true;
}

function renderTopBarAvatar() {
  const slot = document.getElementById("topAvatarSlot");
  if (state.user) {
    slot.innerHTML = avatarEl(state.user, "avatar-sm", `openProfile('${esc(state.user.username)}')`);
  } else {
    slot.innerHTML = `<button class="btn btn-sm" onclick="openEl('authSheet')" type="button">Sign In</button>`;
  }
}

function switchTab(tab) {
  state.tab = tab;
  const titles = { home: "Home", live: "Live", games: "Games", chat: "Chats" };
  document.getElementById("appBarTitle").textContent = titles[tab] || "Relay Arcade";

  document.getElementById("tabHome").classList.toggle("hidden", tab !== "home");
  document.getElementById("tabLive").classList.toggle("hidden", tab !== "live");
  document.getElementById("tabGames").classList.toggle("hidden", tab !== "games");
  document.getElementById("tabChat").classList.toggle("hidden", tab !== "chat");

  const mainScroll = document.getElementById("mainScroll");
  mainScroll.classList.toggle("no-pad", tab === "chat");

  document.querySelectorAll(".nav-tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));

  if (tab !== "chat") {
    document.getElementById("appRoot").classList.remove("hide-bnav");
  } else {
    loadChats();
    if (state.activeConversation && window.innerWidth < 860) {
      document.getElementById("appRoot").classList.add("hide-bnav");
    }
  }
  if (tab === "live") loadStreams();
  if (tab === "games") loadSquads();
}

function filterFeedByGame(game) {
  state.gameFilter = game;
  document.querySelectorAll("#gameFilterChips .chip").forEach((c) => c.classList.toggle("active", c.dataset.game === game));
  switchTab("home");
  loadFeed();
}

/* --- Home & Live Rendering --- */
function streamTileHTML(s) {
  return `
    <div class="stream-tile" onclick="openStream(${s.id})">
      <div class="stream-cover">
        <div class="row between"><span class="live-tag">LIVE</span><span class="game-tag">${esc(s.game_tag)}</span></div>
        <div class="row">${avatarEl(s.host, "avatar-sm")}<span style="font-weight:600;font-size:0.84rem">${esc(s.host.display_name)}</span></div>
      </div>
      <div style="padding:10px">
        <div style="font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(s.title)}</div>
        <div class="muted">@${esc(s.host.username)}</div>
      </div>
    </div>`;
}

function renderStreams() {
  const wrap = document.getElementById("homeLiveWrap");
  const row = document.getElementById("homeStreamsRow");
  const grid = document.getElementById("liveStreamsGrid");

  if (state.streams.length) {
    wrap.classList.remove("hidden");
    row.innerHTML = state.streams.map(streamTileHTML).join("");
    grid.innerHTML = state.streams.map(streamTileHTML).join("");
  } else {
    wrap.classList.add("hidden");
    row.innerHTML = "";
    grid.innerHTML = `<div style="padding:18px;grid-column:1/-1" class="subtext">No active streams right now. Tap <strong>Go Live</strong> to start one.</div>`;
  }
}

function renderPostHTML(p) {
  const isOwner = state.user && state.user.id === p.author.id;
  const comments = state.openComments[p.id];
  const commentsHTML = comments ? `
    <div class="comments-wrap">
      ${comments.length
        ? comments.map((c) => `
            <div class="comment-line">
              ${avatarEl(c.author, "avatar-sm", `openProfile('${esc(c.author.username)}')`)}
              <div>
                <strong>${esc(c.author.display_name)}</strong> <span class="muted">${esc(relTime(c.created_at))}</span>
                <div>${esc(c.content)}</div>
              </div>
            </div>`).join("")
        : `<div class="muted">No comments yet.</div>`}
      ${state.user
        ? `<form class="row" onsubmit="submitComment(event, ${p.id})">
             <input id="cinput-${p.id}" class="field" type="text" maxlength="300" placeholder="Add a comment..." style="flex:1;padding:8px 10px" required />
             <button class="btn btn-sm" type="submit">Send</button>
           </form>`
        : `<div class="muted">Sign in to comment.</div>`}
    </div>` : "";

  return `
    <article class="post-card">
      <div class="row between">
        <div class="row">
          ${avatarEl(p.author, "", `openProfile('${esc(p.author.username)}')`)}
          <div>
            <div style="font-weight:700;cursor:pointer" onclick="openProfile('${esc(p.author.username)}')">${esc(p.author.display_name)}</div>
            <div class="muted">@${esc(p.author.username)} · ${esc(relTime(p.created_at))}</div>
          </div>
        </div>
        <span class="game-tag">${esc(p.game_tag)}</span>
      </div>
      <div class="post-text">${esc(p.content)}</div>
      ${p.image_url ? `<img class="post-media" src="${esc(p.image_url)}" alt="" onclick="openImage('${esc(p.image_url)}')" />` : ""}
      <div class="post-footer">
        <div class="row">
          <button class="post-act ${p.liked_by_me ? "liked" : ""}" type="button" onclick="toggleLike(${p.id})">
            <svg viewBox="0 0 24 24" fill="${p.liked_by_me ? "currentColor" : "none"}" stroke="currentColor" stroke-width="2"><path d="M12 21s-7-4.35-9.5-8.4C.6 9.5 2.2 5.5 6 5.1c2.1-.2 4 .9 5 2.4 1-1.5 2.9-2.6 5-2.4 3.8.4 5.4 4.4 3.5 7.5C19 16.65 12 21 12 21z"/></svg>
            <span>${p.like_count}</span>
          </button>
          <button class="post-act" type="button" onclick="toggleComments(${p.id})">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15a4 4 0 0 1-4 4H8l-5 3V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4z"/></svg>
            <span>${p.comment_count}</span>
          </button>
        </div>
        ${isOwner ? `<button class="btn btn-sm btn-danger" type="button" onclick="deletePost(${p.id})">Delete</button>` : ""}
      </div>
      ${commentsHtml}
    </article>`;
}

function renderPosts() {
  const list = document.getElementById("feedList");
  if (!state.posts.length) {
    list.innerHTML = `<div style="padding:24px 16px;text-align:center" class="subtext">No posts here yet. Tap the orange <strong>+</strong> button to create one.</div>`;
    return;
  }
  list.innerHTML = state.posts.map(renderPostHTML).join("");
}

function renderSquads() {
  const box = document.getElementById("squadsList");
  if (!state.squads.length) {
    box.innerHTML = `<div style="padding:14px" class="muted">No squads yet. Create one to team up.</div>`;
    return;
  }
  box.innerHTML = state.squads.map((s) => `
    <div class="squad-card">
      <div class="row between" style="margin-bottom:6px">
        <div>
          <strong>${esc(s.name)}</strong>
          <div class="muted">${s.member_count}/${s.max_members} members · Host @${esc(s.owner.username)}</div>
        </div>
        <span class="game-tag">${esc(s.game_tag)}</span>
      </div>
      <div class="subtext" style="margin-bottom:10px">${esc(s.description || "Open gaming squad")}</div>
      <div class="row">
        <button class="btn btn-sm ${s.joined_by_me ? "btn-secondary" : ""}" type="button" onclick="toggleSquadJoin(${s.id})">
          ${s.joined_by_me ? "Joined" : "Join"}
        </button>
        ${s.joined_by_me && s.conversation_id
          ? `<button class="btn btn-sm btn-outline" type="button" onclick="openChatConversation(${s.conversation_id})">Open Squad Chat</button>`
          : ""}
      </div>
    </div>`).join("");
}

/* --- Multi-Conversation Chat Rendering --- */
function renderChatInbox() {
  const box = document.getElementById("chatListScroll");
  const items = state.chatBox === "messages" ? state.inbox : state.publicRooms;

  let totalUnread = 0;
  state.inbox.forEach((c) => { totalUnread += c.unread_count || 0; });
  const badge = document.getElementById("chatTabBadge");
  badge.textContent = String(totalUnread);
  badge.classList.toggle("hidden", totalUnread === 0);

  if (state.chatBox === "messages" && !state.user) {
    box.innerHTML = `<div style="padding:24px 16px;text-align:center">
      <p class="subtext">Sign in to send Direct Messages and join Squad chats.</p>
      <button class="btn" type="button" onclick="openEl('authSheet')">Sign In</button>
    </div>`;
    return;
  }

  if (!items.length) {
    box.innerHTML = `<div style="padding:20px 14px" class="muted">
      ${state.chatBox === "messages" ? "No direct or squad chats yet. Tap + New Chat or check Public Rooms." : "No public rooms yet."}
    </div>`;
    return;
  }

  box.innerHTML = items.map((c) => {
    const active = state.activeConversation && state.activeConversation.id === c.id ? "active" : "";
    const av = c.partner
      ? avatarEl(c.partner)
      : `<div class="avatar" style="background:${avatarColor(c.title)}">${esc(c.title.slice(0, 2).toUpperCase())}</div>`;
    const preview = c.last_message
      ? `${c.kind !== "dm" ? `@${c.last_message.sender_username}: ` : ""}${c.last_message.content}`
      : (c.kind === "public" ? `${c.game_tag} public room` : "No messages yet");
    const timeStr = c.last_message ? relTime(c.last_message.created_at) : "";
    const unread = c.unread_count > 0 ? `<span class="unread-pill">${c.unread_count}</span>` : "";

    return `
      <div class="chat-item ${active}" onclick="openChatConversation(${c.id})">
        ${av}
        <div class="chat-item-body">
          <div class="row between">
            <strong style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(c.title)}</strong>
            <span class="muted">${esc(timeStr)}</span>
          </div>
          <div class="row between">
            <span class="chat-preview">${esc(preview)}</span>
            ${unread}
          </div>
        </div>
      </div>`;
  }).join("");
}

function renderThreadMessages(containerId, list) {
  const box = document.getElementById(containerId);
  if (!list.length) {
    box.innerHTML = `<div class="muted" style="text-align:center;margin-top:20px">No messages yet. Say hello.</div>`;
    return;
  }
  box.innerHTML = list.map((m) => {
    const isMe = state.user && state.user.id === m.author.id;
    return `
      <div class="msg-row ${isMe ? "me" : ""}">
        ${!isMe ? avatarEl(m.author, "avatar-sm", `openProfile('${esc(m.author.username)}')`) : ""}
        <div>
          ${!isMe ? `<div class="muted" style="margin-bottom:2px;margin-left:4px">${esc(m.author.display_name)}</div>` : ""}
          <div class="msg-bubble">
            ${m.content ? `<div>${esc(m.content)}</div>` : ""}
            ${m.image_url ? `<img class="msg-img" src="${esc(m.image_url)}" alt="" onclick="openImage('${esc(m.image_url)}')" />` : ""}
          </div>
        </div>
      </div>`;
  }).join("");
  box.scrollTop = box.scrollHeight;
}

function closeActiveThread() {
  document.getElementById("tabChat").classList.remove("in-thread");
  document.getElementById("appRoot").classList.remove("hide-bnav");
}

async function openChatConversation(conversationId) {
  if (state.tab !== "chat") switchTab("chat");
  try {
    const data = await api(`/api/chats/${conversationId}/messages`);
    state.activeConversation = data.conversation;
    state.messages = data.messages;

    const conv = data.conversation;
    document.getElementById("threadTitle").textContent = conv.title;
    if (conv.kind === "dm" && conv.partner) {
      const online = state.onlineIds.has(conv.partner.id) ? "Online" : `@${conv.partner.username}`;
      document.getElementById("threadSubtitle").textContent = online;
      document.getElementById("threadAvatarSlot").innerHTML = avatarEl(conv.partner, "avatar-sm", `openProfile('${esc(conv.partner.username)}')`);
    } else {
      document.getElementById("threadSubtitle").textContent = conv.kind === "public" ? `${conv.game_tag} · Public room` : `${conv.member_count} members`;
      document.getElementById("threadAvatarSlot").innerHTML = `<div class="avatar avatar-sm" style="background:${avatarColor(conv.title)}">${esc(conv.title.slice(0, 2).toUpperCase())}</div>`;
    }

    document.getElementById("tabChat").classList.add("in-thread");
    if (window.innerWidth < 860) {
      document.getElementById("appRoot").classList.add("hide-bnav");
    }
    renderThreadMessages("threadMessages", state.messages);
    loadChats();
  } catch (err) {
    showToast(err.message);
  }
}

/* --- API Actions --- */
async function loadFeed() {
  try {
    const qs = new URLSearchParams({ feed: state.feedMode });
    if (state.gameFilter !== "All") qs.set("game", state.gameFilter);
    const data = await api(`/api/posts?${qs.toString()}`);
    state.posts = data.posts;
    renderPosts();
  } catch (err) {
    showToast(err.message);
  }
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

async function loadSquads() {
  try {
    const data = await api("/api/squads");
    state.squads = data.squads;
    renderSquads();
  } catch (err) {
    showToast(err.message);
  }
}

async function loadChats() {
  try {
    const data = await api("/api/chats");
    state.inbox = data.inbox;
    state.publicRooms = data.public_rooms;
    renderChatInbox();
  } catch (err) {
    showToast(err.message);
  }
}

async function loadNotificationsCount() {
  if (!state.user) {
    document.getElementById("notifBadge").classList.add("hidden");
    return;
  }
  try {
    const data = await api("/api/notifications");
    const badge = document.getElementById("notifBadge");
    badge.textContent = String(data.unread_count);
    badge.classList.toggle("hidden", data.unread_count === 0);
  } catch {}
}

async function toggleLike(postId) {
  if (!requireAuth()) return;
  try {
    const res = await api(`/api/posts/${postId}/like`, { method: "POST" });
    const p = state.posts.find((x) => x.id === postId);
    if (p) { p.liked_by_me = res.liked; p.like_count = res.like_count; renderPosts(); }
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
  const inp = document.getElementById(`cinput-${postId}`);
  const content = inp.value.trim();
  if (!content) return;
  try {
    await api(`/api/posts/${postId}/comments`, { method: "POST", body: JSON.stringify({ content }) });
    inp.value = "";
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
  if (!requireAuth()) return;
  try {
    const res = await api(`/api/squads/${squadId}/join`, { method: "POST" });
    const s = state.squads.find((x) => x.id === squadId);
    if (s) {
      s.joined_by_me = res.joined;
      s.member_count = res.member_count;
      s.conversation_id = res.conversation_id;
      renderSquads();
      loadChats();
    }
  } catch (err) {
    showToast(err.message);
  }
}

async function startDMWith(username) {
  if (!requireAuth()) return;
  try {
    const res = await api("/api/chats/dm", { method: "POST", body: JSON.stringify({ username }) });
    closeEl("newChatSheet");
    closeEl("profilePage");
    closeEl("searchPage");
    state.chatBox = "messages";
    document.querySelectorAll("[data-chatbox]").forEach((b) => b.classList.toggle("active", b.dataset.chatbox === "messages"));
    await openChatConversation(res.conversation.id);
  } catch (err) {
    showToast(err.message);
  }
}

async function openStream(streamId) {
  const s = state.streams.find((x) => x.id === streamId);
  if (!s) return;
  state.activeStream = s;
  document.getElementById("streamPageTitle").textContent = s.title;
  const isHost = state.user && state.user.id === s.host.id;
  document.getElementById("streamPageActions").innerHTML = isHost
    ? `<button class="btn btn-sm btn-danger" type="button" onclick="endStream(${s.id})">End Stream</button>`
    : "";
  document.getElementById("streamStageInfo").innerHTML = `
    <div class="row between">
      <div class="row">
        ${avatarEl(s.host, "", `openProfile('${esc(s.host.username)}')`)}
        <div>
          <strong>${esc(s.host.display_name)}</strong>
          <div class="muted">@${esc(s.host.username)} · ${esc(s.game_tag)}</div>
        </div>
      </div>
      <span class="game-tag">${esc(s.game_tag)}</span>
    </div>`;
  openEl("streamPage");
  if (s.conversation_id) {
    try {
      const data = await api(`/api/chats/${s.conversation_id}/messages`);
      state.streamMessages = data.messages;
      renderThreadMessages("streamMessages", state.streamMessages);
    } catch {}
  }
}

async function endStream(streamId) {
  try {
    await api(`/api/streams/${streamId}/end`, { method: "POST" });
    state.activeStream = null;
    closeEl("streamPage");
    loadStreams();
  } catch (err) {
    showToast(err.message);
  }
}

async function openProfile(username) {
  try {
    const [{ profile }, postsRes] = await Promise.all([
      api(`/api/users/${encodeURIComponent(username)}`),
      api(`/api/users/${encodeURIComponent(username)}/posts`),
    ]);
    const isMe = state.user && state.user.id === profile.id;
    document.getElementById("profilePageTitle").textContent = `@${profile.username}`;
    document.getElementById("profileTopActions").innerHTML = isMe
      ? `<button class="btn btn-sm btn-secondary" type="button" onclick="logout()">Log Out</button>`
      : "";

    document.getElementById("profileScroll").innerHTML = `
      <div class="profile-banner"></div>
      <div style="padding:0 16px 16px">
        <div class="row between" style="margin-top:-36px;margin-bottom:10px;align-items:flex-end">
          ${avatarEl(profile, "avatar-lg")}
          <div class="row">
            ${!isMe ? `
              <button id="profFollowBtn" class="btn btn-sm ${profile.is_following ? "btn-secondary" : ""}" type="button" onclick="toggleFollow('${esc(profile.username)}')">
                ${profile.is_following ? "Following" : "Follow"}
              </button>
              <button class="btn btn-sm btn-blue" type="button" onclick="startDMWith('${esc(profile.username)}')">Message</button>
            ` : `
              <label class="btn btn-sm btn-secondary" style="margin:0">
                <input type="file" accept="image/*" class="hidden" onchange="uploadAvatar(event)" />
                <span>Change Avatar</span>
              </label>
            `}
          </div>
        </div>
        <h2 style="margin:0;font-size:1.2rem">${esc(profile.display_name)}</h2>
        <div class="muted" style="margin-bottom:8px">@${esc(profile.username)} · Level ${profile.level}</div>
        <div class="xp-bar" style="margin-bottom:10px"><div class="xp-bar-fill" style="width:${profile.xp_progress}%"></div></div>
        <p style="margin:0 0 10px" class="subtext">${esc(profile.bio || "No bio yet.")}</p>
        <div class="row" style="gap:16px;margin-bottom:14px">
          <span><strong>${profile.posts_count}</strong> <span class="muted">Posts</span></span>
          <span><strong id="profFollowerCount">${profile.followers_count}</strong> <span class="muted">Followers</span></span>
          <span><strong>${profile.following_count}</strong> <span class="muted">Following</span></span>
        </div>
        ${isMe ? `
          <form onsubmit="saveProfile(event)" style="background:var(--surface);border:1px solid var(--border);border-radius:10px;padding:12px;margin-bottom:14px">
            <strong style="font-size:0.86rem">Edit Profile</strong>
            <input id="editDisplayName" class="field" type="text" value="${esc(profile.display_name)}" placeholder="Display name" style="margin:8px 0" />
            <input id="editBio" class="field" type="text" value="${esc(profile.bio)}" placeholder="Bio" style="margin-bottom:8px" />
            <input id="editGames" class="field" type="text" value="${esc(profile.favorite_games)}" placeholder="Favorite games" style="margin-bottom:10px" />
            <button class="btn btn-sm btn-full" type="submit">Save Changes</button>
          </form>` : ""}
        <div style="font-weight:700;margin-bottom:8px">Posts</div>
      </div>
      <div class="feed-list">
        ${postsRes.posts.length ? postsRes.posts.map(renderPostHTML).join("") : `<div style="padding:0 16px" class="muted">No posts yet.</div>`}
      </div>`;
    openEl("profilePage");
  } catch (err) {
    showToast(err.message);
  }
}

async function uploadAvatar(e) {
  const file = e.target.files?.[0];
  if (!file) return;
  try {
    const fd = new FormData();
    fd.append("file", file);
    const up = await api("/api/uploads", { method: "POST", body: fd });
    const res = await api("/api/auth/me", { method: "PATCH", body: JSON.stringify({ avatar_url: up.url }) });
    state.user = res.user;
    renderTopBarAvatar();
    openProfile(state.user.username);
    showToast("Avatar updated");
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
      }),
    });
    state.user = res.user;
    renderTopBarAvatar();
    showToast("Profile saved");
    openProfile(state.user.username);
  } catch (err) {
    showToast(err.message);
  }
}

async function toggleFollow(username) {
  if (!requireAuth()) return;
  try {
    const res = await api(`/api/users/${encodeURIComponent(username)}/follow`, { method: "POST" });
    document.getElementById("profFollowerCount").textContent = res.followers_count;
    const btn = document.getElementById("profFollowBtn");
    btn.textContent = res.following ? "Following" : "Follow";
    btn.classList.toggle("btn-secondary", res.following);
  } catch (err) {
    showToast(err.message);
  }
}

function logout() {
  state.token = "";
  state.user = null;
  state.activeConversation = null;
  localStorage.removeItem("relay_arcade_token");
  closeEl("profilePage");
  renderTopBarAvatar();
  connectWS();
  loadFeed();
  loadChats();
  loadNotificationsCount();
}

/* --- WebSocket Real-Time Updates --- */
function connectWS() {
  if (state.pingTimer) clearInterval(state.pingTimer);
  if (state.ws) { state.ws.onclose = null; state.ws.close(); }
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const qs = state.token ? `?token=${encodeURIComponent(state.token)}` : "";
  const ws = new WebSocket(`${proto}//${location.host}/ws${qs}`);
  state.ws = ws;

  ws.onopen = () => {
    state.wsBackoff = 1000;
    state.pingTimer = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "ping" }));
    }, 25000);
  };

  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === "presence") {
      state.onlineIds = new Set(msg.data.online_user_ids || []);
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
    } else if (msg.type === "new_comment") {
      const p = state.posts.find((x) => x.id === msg.data.post_id);
      if (p) p.comment_count = msg.data.comment_count;
      if (state.openComments[msg.data.post_id]) state.openComments[msg.data.post_id].push(msg.data.comment);
      renderPosts();
    } else if (msg.type === "stream_started" || msg.type === "stream_ended") {
      loadStreams();
    } else if (msg.type === "chat_message") {
      const m = msg.data;
      if (state.activeConversation && state.activeConversation.id === m.conversation_id) {
        if (!state.messages.some((x) => x.id === m.id)) {
          state.messages.push(m);
          renderThreadMessages("threadMessages", state.messages);
        }
      }
      if (state.activeStream && state.activeStream.conversation_id === m.conversation_id) {
        if (!state.streamMessages.some((x) => x.id === m.id)) {
          state.streamMessages.push(m);
          renderThreadMessages("streamMessages", state.streamMessages);
        }
      }
      if (state.tab === "chat") loadChats();
    } else if (msg.type === "notification") {
      loadNotificationsCount();
      if (state.tab !== "chat") showToast(msg.data.text);
    }
  };

  ws.onclose = () => {
    if (state.pingTimer) clearInterval(state.pingTimer);
    setTimeout(connectWS, state.wsBackoff);
    state.wsBackoff = Math.min(state.wsBackoff * 2, 15000);
  };
}

/* --- Event Bindings --- */
document.querySelectorAll(".nav-tab").forEach((b) => { b.onclick = () => switchTab(b.dataset.tab); });

document.querySelectorAll("[data-feed]").forEach((b) => {
  b.onclick = () => {
    state.feedMode = b.dataset.feed;
    document.querySelectorAll("[data-feed]").forEach((x) => x.classList.toggle("active", x === b));
    if (state.feedMode === "following" && !state.user) openEl("authSheet");
    loadFeed();
  };
});

document.querySelectorAll("#gameFilterChips .chip").forEach((c) => {
  c.onclick = () => filterFeedByGame(c.dataset.game);
});

document.querySelectorAll("[data-chatbox]").forEach((b) => {
  b.onclick = () => {
    state.chatBox = b.dataset.chatbox;
    document.querySelectorAll("[data-chatbox]").forEach((x) => x.classList.toggle("active", x === b));
    document.getElementById("chatInboxHint").textContent = state.chatBox === "messages"
      ? "Direct messages & squad chats"
      : "Public game chat rooms";
    renderChatInbox();
  };
});

document.getElementById("centerPlusBtn").onclick = () => requireAuth(() => openEl("chooserOverlay"));
document.getElementById("choosePostBtn").onclick = () => { closeEl("chooserOverlay"); openEl("postSheet"); };
document.getElementById("chooseLiveBtn").onclick = () => { closeEl("chooserOverlay"); openEl("liveSheet"); };
document.getElementById("chooseSquadBtn").onclick = () => { closeEl("chooserOverlay"); openEl("squadSheet"); };
document.getElementById("chooseChatBtn").onclick = () => { closeEl("chooserOverlay"); openNewChat(); };

document.getElementById("liveTabStartBtn").onclick = () => requireAuth(() => openEl("liveSheet"));
document.getElementById("newSquadBtn").onclick = () => requireAuth(() => openEl("squadSheet"));
document.getElementById("newChatBtn").onclick = () => requireAuth(openNewChat);
document.getElementById("chatBackBtn").onclick = closeActiveThread;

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
    const res = await api(`/api/auth/${state.authMode}`, { method: "POST", body: JSON.stringify(body) });
    state.token = res.token;
    state.user = res.user;
    localStorage.setItem("relay_arcade_token", res.token);
    closeEl("authSheet");
    renderTopBarAvatar();
    connectWS();
    loadFeed();
    loadChats();
    loadNotificationsCount();
  } catch (err) {
    showToast(err.message);
  }
};

document.getElementById("postImageInput").onchange = async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  const st = document.getElementById("postImageStatus");
  st.textContent = "Uploading...";
  try {
    const fd = new FormData();
    fd.append("file", file);
    const up = await api("/api/uploads", { method: "POST", body: fd });
    state.pendingPostImage = up.url;
    st.textContent = "Image attached";
  } catch (err) {
    st.textContent = "";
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
      body: JSON.stringify({
        content,
        image_url: state.pendingPostImage,
        game_tag: document.getElementById("postGameTag").value,
      }),
    });
    document.getElementById("postForm").reset();
    state.pendingPostImage = "";
    document.getElementById("postImageStatus").textContent = "";
    closeEl("postSheet");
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
        max_members: Number(document.getElementById("squadMax").value || 25),
        description: document.getElementById("squadDesc").value.trim(),
      }),
    });
    document.getElementById("squadForm").reset();
    closeEl("squadSheet");
    switchTab("games");
    loadChats();
  } catch (err) {
    showToast(err.message);
  }
};

document.getElementById("liveForm").onsubmit = async (e) => {
  e.preventDefault();
  try {
    const res = await api("/api/streams", {
      method: "POST",
      body: JSON.stringify({
        title: document.getElementById("liveTitle").value.trim(),
        game_tag: document.getElementById("liveGame").value,
      }),
    });
    document.getElementById("liveForm").reset();
    closeEl("liveSheet");
    await loadStreams();
    openStream(res.stream.id);
  } catch (err) {
    showToast(err.message);
  }
};

document.getElementById("threadForm").onsubmit = async (e) => {
  e.preventDefault();
  if (!requireAuth()) return;
  if (!state.activeConversation) return showToast("Pick a chat first");
  const inp = document.getElementById("threadInput");
  const content = inp.value.trim();
  if (!content) return;
  try {
    await api(`/api/chats/${state.activeConversation.id}/messages`, {
      method: "POST",
      body: JSON.stringify({ content }),
    });
    inp.value = "";
  } catch (err) {
    showToast(err.message);
  }
};

document.getElementById("chatImageInput").onchange = async (e) => {
  if (!requireAuth() || !state.activeConversation) return;
  const file = e.target.files?.[0];
  if (!file) return;
  try {
    const fd = new FormData();
    fd.append("file", file);
    const up = await api("/api/uploads", { method: "POST", body: fd });
    await api(`/api/chats/${state.activeConversation.id}/messages`, {
      method: "POST",
      body: JSON.stringify({ content: "", image_url: up.url }),
    });
  } catch (err) {
    showToast(err.message);
  }
};

document.getElementById("streamChatForm").onsubmit = async (e) => {
  e.preventDefault();
  if (!requireAuth() || !state.activeStream?.conversation_id) return;
  const inp = document.getElementById("streamChatInput");
  const content = inp.value.trim();
  if (!content) return;
  try {
    await api(`/api/chats/${state.activeStream.conversation_id}/messages`, {
      method: "POST",
      body: JSON.stringify({ content }),
    });
    inp.value = "";
  } catch (err) {
    showToast(err.message);
  }
};

/* --- Search, Notifications, and New Chat Sheets --- */
async function openNewChat() {
  openEl("newChatSheet");
  loadDMUsers("");
}

async function loadDMUsers(q) {
  try {
    const data = await api(`/api/users?q=${encodeURIComponent(q)}`);
    const box = document.getElementById("dmUserResults");
    if (!data.users.length) {
      box.innerHTML = `<div class="muted" style="padding:10px">No matching users found.</div>`;
      return;
    }
    box.innerHTML = data.users.map((u) => `
      <div class="chat-item" onclick="startDMWith('${esc(u.username)}')">
        ${avatarEl(u)}
        <div class="chat-item-body">
          <strong>${esc(u.display_name)}</strong>
          <div class="muted">@${esc(u.username)}</div>
        </div>
        <span class="btn btn-sm btn-secondary">DM</span>
      </div>`).join("");
  } catch {}
}

document.getElementById("dmSearchUser").addEventListener("input", (e) => loadDMUsers(e.target.value));
document.getElementById("ncModeDm").onclick = () => {
  document.getElementById("ncModeDm").classList.add("active");
  document.getElementById("ncModeRoom").classList.remove("active");
  document.getElementById("ncDmPane").classList.remove("hidden");
  document.getElementById("ncRoomForm").classList.add("hidden");
};
document.getElementById("ncModeRoom").onclick = () => {
  document.getElementById("ncModeRoom").classList.add("active");
  document.getElementById("ncModeDm").classList.remove("active");
  document.getElementById("ncRoomForm").classList.remove("hidden");
  document.getElementById("ncDmPane").classList.add("hidden");
};

document.getElementById("ncRoomForm").onsubmit = async (e) => {
  e.preventDefault();
  try {
    const members = document.getElementById("roomMembersInput").value
      .split(",").map((s) => s.trim()).filter(Boolean);
    const kind = document.getElementById("roomKindSelect").value;
    const res = await api("/api/chats", {
      method: "POST",
      body: JSON.stringify({
        title: document.getElementById("roomTitleInput").value.trim(),
        kind,
        game_tag: document.getElementById("roomGameSelect").value,
        members,
      }),
    });
    document.getElementById("ncRoomForm").reset();
    closeEl("newChatSheet");
    state.chatBox = kind === "public" ? "public" : "messages";
    document.querySelectorAll("[data-chatbox]").forEach((b) => b.classList.toggle("active", b.dataset.chatbox === (kind === "public" ? "public" : "messages")));
    await openChatConversation(res.conversation.id);
  } catch (err) {
    showToast(err.message);
  }
};

document.getElementById("openSearchBtn").onclick = () => {
  openEl("searchPage");
  runGlobalSearch("");
};

async function runGlobalSearch(q) {
  try {
    const [uRes, pRes] = await Promise.all([
      api(`/api/users?q=${encodeURIComponent(q)}`),
      api(`/api/posts?q=${encodeURIComponent(q)}`),
    ]);
    const box = document.getElementById("searchResults");
    const usersHTML = uRes.users.length ? `
      <div style="padding:10px 14px 4px" class="muted">GAMERS</div>
      ${uRes.users.map((u) => `
        <div class="chat-item" onclick="openProfile('${esc(u.username)}')">
          ${avatarEl(u)}
          <div class="chat-item-body"><strong>${esc(u.display_name)}</strong><div class="muted">@${esc(u.username)}</div></div>
          <button class="btn btn-sm btn-secondary" type="button" onclick="event.stopPropagation();startDMWith('${esc(u.username)}')">Message</button>
        </div>`).join("")}` : "";
    const postsHTML = pRes.posts.length ? `
      <div style="padding:12px 14px 4px" class="muted">POSTS</div>
      <div class="feed-list">${pRes.posts.map(renderPostHTML).join("")}</div>` : "";
    box.innerHTML = (usersHTML + postsHTML) || `<div style="padding:20px" class="muted">No results found.</div>`;
  } catch {}
}

document.getElementById("globalSearchInput").addEventListener("input", (e) => runGlobalSearch(e.target.value));

document.getElementById("openNotifBtn").onclick = async () => {
  if (!requireAuth()) return;
  openEl("notifPage");
  try {
    const data = await api("/api/notifications");
    const box = document.getElementById("notifList");
    box.innerHTML = data.notifications.length
      ? data.notifications.map((n) => `
          <div class="chat-item">
            <div class="chat-item-body">
              <div style="font-weight:${n.is_read ? 400 : 700}">${esc(n.text)}</div>
              <div class="muted">${esc(relTime(n.created_at))}</div>
            </div>
          </div>`).join("")
      : `<div style="padding:20px" class="muted">No notifications yet.</div>`;
    await api("/api/notifications/read", { method: "POST" });
    document.getElementById("notifBadge").classList.add("hidden");
  } catch (err) {
    showToast(err.message);
  }
};

["authSheet", "postSheet", "newChatSheet", "squadSheet", "liveSheet", "chooserOverlay"].forEach((id) => {
  document.getElementById(id).addEventListener("click", (e) => {
    if (e.target.id === id) closeEl(id);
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
  renderTopBarAvatar();
  loadStreams();
  loadFeed();
  loadChats();
  loadNotificationsCount();
  connectWS();
})();
