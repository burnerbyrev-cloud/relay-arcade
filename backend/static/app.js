const state = {
  token: localStorage.getItem("relay_arcade_token") || "",
  user: null,
  authMode: "login",
  route: "/",
  feedMode: "all",
  gameFilter: "All",
  chatBox: "messages",
  activeConversation: null,
  activeChannelMembers: [],
  activeStream: null,
  sharePostId: null,
  replyTo: null,
  pendingPostImage: "",
  posts: [],
  postsOffset: 0,
  postsHasMore: false,
  streams: [],
  squads: [],
  inbox: [],
  publicRooms: [],
  messages: [],
  messagesHasMore: false,
  streamMessages: [],
  openComments: {},
  onlineIds: new Set(),
  typingTimers: {},
  lastTypingSentAt: 0,
  ws: null,
  wsTimer: null,
  wsBackoff: 1000,
  pingTimer: null,
  searchAbort: null,
  dmAbort: null,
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

function avatarEl(user, cls = "", linkProfile = true) {
  const name = user?.display_name || user?.username || "?";
  const ini = name.trim().slice(0, 2).toUpperCase();
  const uname = user?.username || "";
  const attr = linkProfile && uname ? `data-nav="/u/${esc(uname)}"` : "";
  if (user?.avatar_url) {
    return `<div class="avatar ${cls}" ${attr}><img src="${esc(user.avatar_url)}" alt="${esc(name)}" /></div>`;
  }
  return `<div class="avatar ${cls}" style="background:${avatarColor(uname || "x")}" ${attr}>${esc(ini)}</div>`;
}

function relTime(iso) {
  if (!iso) return "";
  let raw = String(iso).trim().replace(" ", "T");
  if (!/[zZ]$|[+-]\d{2}:?\d{2}$/.test(raw)) raw += "Z";
  const ts = Date.parse(raw);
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

function copyText(text, label = "Link copied") {
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).then(() => showToast(label)).catch(() => showToast(text));
  } else {
    showToast(text);
  }
}

async function api(path, opts = {}, retries = 1) {
  const headers = Object.assign({}, opts.headers || {});
  if (!(opts.body instanceof FormData)) headers["Content-Type"] = "application/json";
  if (state.token) headers.Authorization = `Bearer ${state.token}`;

  const res = await fetch(path, Object.assign({}, opts, { headers }));
  const data = await res.json().catch(() => ({}));
  if (res.status === 503 && data.waking) {
    document.getElementById("wakeBanner").classList.remove("hidden");
    if (retries > 0) {
      await new Promise((r) => setTimeout(r, 3500));
      return api(path, opts, retries - 1);
    }
    throw new Error("Server is waking up, please try again.");
  }
  document.getElementById("wakeBanner").classList.add("hidden");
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

/* --- SPA URL Router (/channels/:id, /u/:username, /post/:id, /squads/:id, /live/:id) --- */
function navigate(path, replace = false) {
  if (window.location.pathname !== path) {
    if (replace) window.history.replaceState({}, "", path);
    else window.history.pushState({}, "", path);
  }
  renderRoute(path);
}

function renderAuthSlots() {
  const topSlot = document.getElementById("topAvatarSlot");
  const sideSlot = document.getElementById("sideUserSlot");
  if (state.user) {
    topSlot.innerHTML = avatarEl(state.user, "avatar-sm");
    sideSlot.innerHTML = `
      <div class="card" style="padding:10px">
        <div class="row between">
          <div class="row" style="cursor:pointer;min-width:0" data-nav="/u/${esc(state.user.username)}">
            ${avatarEl(state.user, "avatar-sm", false)}
            <div style="min-width:0">
              <div style="font-weight:700;font-size:0.86rem;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(state.user.display_name)}</div>
              <div class="muted">@${esc(state.user.username)} · Lv.${state.user.level}</div>
            </div>
          </div>
          <button class="btn btn-sm btn-secondary" id="sideLogoutBtn" type="button">Out</button>
        </div>
      </div>`;
  } else {
    topSlot.innerHTML = `<button class="btn btn-sm" id="topSignInBtn" type="button">Sign In</button>`;
    sideSlot.innerHTML = `<button class="btn btn-outline btn-full" id="sideSignInBtn" type="button">Sign In / Join</button>`;
  }
}

function hideAllPages() {
  ["pageHome", "pageLive", "pageSquads", "pageSquadDetail", "pagePostDetail", "pageProfile", "pageBookmarks", "pageSearch", "pageNotifications", "pageStreamDetail"].forEach((id) => {
    document.getElementById(id).classList.add("hidden");
  });
}

function setActiveNav(basePath) {
  document.querySelectorAll(".side-link[data-route]").forEach((el) => {
    el.classList.toggle("active", el.dataset.route === basePath);
  });
  document.querySelectorAll(".nav-tab[data-route]").forEach((el) => {
    el.classList.toggle("active", el.dataset.route === basePath);
  });
}

async function renderRoute(path) {
  state.route = path;
  const parts = path.split("/").filter(Boolean);
  const root = parts[0] || "";
  const arg = parts[1] ? decodeURIComponent(parts[1]) : "";

  const isChannels = root === "channels";
  document.getElementById("viewFeedWrap").classList.toggle("hidden", isChannels);
  document.getElementById("pageChannels").classList.toggle("hidden", !isChannels);
  document.getElementById("mainScroll").classList.toggle("chat-mode", isChannels);
  document.getElementById("appBarExtraActions").innerHTML = "";
  document.getElementById("appBarBackBtn").classList.add("hidden");
  document.getElementById("appRoot").classList.remove("hide-bnav");

  if (isChannels) {
    setActiveNav("/channels");
    document.getElementById("appBarTitle").textContent = "Channels";
    await loadChats();
    if (arg) {
      const cid = Number(arg);
      if (Number.isFinite(cid) && cid > 0) {
        await openChatConversation(cid, false);
        return;
      }
    }
    document.getElementById("pageChannels").classList.remove("in-thread");
    state.activeConversation = null;
    return;
  }

  hideAllPages();

  if (!root || root === "following") {
    setActiveNav("/");
    state.feedMode = root === "following" ? "following" : "all";
    document.getElementById("appBarTitle").textContent = state.feedMode === "following" ? "Following" : "Home";
    document.querySelectorAll("[data-feed]").forEach((b) => b.classList.toggle("active", b.dataset.feed === state.feedMode));
    openEl("pageHome");
    loadStreams();
    loadFeed(true);
    loadRightRail();
  } else if (root === "live" && arg) {
    setActiveNav("/live");
    document.getElementById("appBarBackBtn").classList.remove("hidden");
    document.getElementById("appRoot").classList.add("hide-bnav");
    openEl("pageStreamDetail");
    await openStreamDetail(Number(arg));
  } else if (root === "live") {
    setActiveNav("/live");
    document.getElementById("appBarTitle").textContent = "Live";
    openEl("pageLive");
    loadStreams();
  } else if (root === "squads" && arg) {
    setActiveNav("/squads");
    document.getElementById("appBarBackBtn").classList.remove("hidden");
    document.getElementById("appRoot").classList.add("hide-bnav");
    openEl("pageSquadDetail");
    await loadSquadDetail(Number(arg));
  } else if (root === "squads") {
    setActiveNav("/squads");
    document.getElementById("appBarTitle").textContent = "Squads";
    openEl("pageSquads");
    loadSquads();
  } else if (root === "post" && arg) {
    setActiveNav("/");
    document.getElementById("appBarBackBtn").classList.remove("hidden");
    document.getElementById("appRoot").classList.add("hide-bnav");
    openEl("pagePostDetail");
    await loadPostDetail(Number(arg));
  } else if (root === "u" && arg) {
    setActiveNav("");
    document.getElementById("appBarBackBtn").classList.remove("hidden");
    document.getElementById("appRoot").classList.add("hide-bnav");
    openEl("pageProfile");
    await loadProfilePage(arg);
  } else if (root === "bookmarks") {
    setActiveNav("/bookmarks");
    document.getElementById("appBarTitle").textContent = "Saved Posts";
    openEl("pageBookmarks");
    loadBookmarks();
  } else if (root === "search") {
    setActiveNav("/search");
    document.getElementById("appBarTitle").textContent = "Search";
    document.getElementById("appBarBackBtn").classList.remove("hidden");
    openEl("pageSearch");
    runSearch(document.getElementById("globalSearchInput").value);
  } else if (root === "notifications") {
    setActiveNav("/notifications");
    document.getElementById("appBarTitle").textContent = "Notifications";
    document.getElementById("appBarBackBtn").classList.remove("hidden");
    openEl("pageNotifications");
    loadNotificationsPage();
  } else {
    navigate("/", true);
  }
}

/* --- Render Helpers --- */
function streamTileHTML(s) {
  return `
    <div class="stream-tile" data-nav="/live/${s.id}">
      <div class="stream-cover">
        <div class="row between"><span class="live-tag">LIVE</span><span class="game-tag">${esc(s.game_tag)}</span></div>
        <div class="row">${avatarEl(s.host, "avatar-sm", false)}<span style="font-weight:600;font-size:0.84rem">${esc(s.host.display_name)}</span></div>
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
    grid.innerHTML = `<div class="card" style="grid-column:1/-1"><strong>No live broadcasts right now</strong><div class="muted" style="margin:6px 0 10px">Start a live stream room to broadcast and chat with viewers.</div><button class="btn btn-sm" id="emptyGoLiveBtn" type="button">Go Live</button></div>`;
  }
}

function renderPostHTML(p) {
  const isOwner = state.user && state.user.id === p.author.id;
  const comments = state.openComments[p.id];
  const commentsHTML = comments ? `
    <div class="comments-wrap">
      ${comments.length
        ? comments.map((c) => {
            const isCMe = state.user && state.user.id === c.author.id;
            return `
              <div class="comment-line">
                <div class="row" style="align-items:flex-start;flex:1">
                  ${avatarEl(c.author, "avatar-sm")}
                  <div>
                    <strong>${esc(c.author.display_name)}</strong> <span class="muted">${esc(relTime(c.created_at))}</span>
                    <div>${esc(c.content)}</div>
                  </div>
                </div>
                ${isCMe ? `<button class="btn btn-sm btn-danger" data-action="delete-comment" data-id="${c.id}" type="button">×</button>` : ""}
              </div>`;
          }).join("")
        : `<div class="muted">No comments yet.</div>`}
      ${state.user
        ? `<form class="row" data-comment-form="${p.id}">
             <input class="field" name="comment" type="text" maxlength="300" placeholder="Add a comment..." style="flex:1;padding:8px 10px" required />
             <button class="btn btn-sm" type="submit">Send</button>
           </form>`
        : `<div class="muted">Sign in to comment.</div>`}
    </div>` : "";

  return `
    <article class="post-card" data-post-id="${p.id}">
      <div class="row between">
        <div class="row">
          ${avatarEl(p.author)}
          <div>
            <div style="font-weight:700;cursor:pointer" data-nav="/u/${esc(p.author.username)}">${esc(p.author.display_name)}</div>
            <div class="muted" style="cursor:pointer" data-nav="/post/${p.id}">@${esc(p.author.username)} · ${esc(relTime(p.created_at))}${p.edited_at ? " · edited" : ""}</div>
          </div>
        </div>
        <span class="game-tag">${esc(p.game_tag)}</span>
      </div>
      ${p.content ? `<div class="post-text">${esc(p.content)}</div>` : ""}
      ${p.image_url ? `<img class="post-media" src="${esc(p.image_url)}" alt="" data-action="open-image" data-url="${esc(p.image_url)}" />` : ""}
      <div class="post-footer">
        <div class="row" style="gap:4px">
          <button class="post-act ${p.liked_by_me ? "active" : ""}" type="button" data-action="like-post" data-id="${p.id}">
            <svg viewBox="0 0 24 24" fill="${p.liked_by_me ? "currentColor" : "none"}" stroke="currentColor" stroke-width="2"><path d="M12 21s-7-4.35-9.5-8.4C.6 9.5 2.2 5.5 6 5.1c2.1-.2 4 .9 5 2.4 1-1.5 2.9-2.6 5-2.4 3.8.4 5.4 4.4 3.5 7.5C19 16.65 12 21 12 21z"/></svg>
            <span>${p.like_count}</span>
          </button>
          <button class="post-act" type="button" data-action="toggle-comments" data-id="${p.id}">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15a4 4 0 0 1-4 4H8l-5 3V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4z"/></svg>
            <span>${p.comment_count}</span>
          </button>
          <button class="post-act ${p.bookmarked_by_me ? "active" : ""}" type="button" data-action="bookmark-post" data-id="${p.id}" title="Save">
            <svg viewBox="0 0 24 24" fill="${p.bookmarked_by_me ? "currentColor" : "none"}" stroke="currentColor" stroke-width="2"><path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>
          </button>
          <button class="post-act" type="button" data-action="share-post" data-id="${p.id}" title="Share">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8"/><polyline points="16 6 12 2 8 6"/><line x1="12" y1="2" x2="12" y2="15"/></svg>
          </button>
        </div>
        ${isOwner ? `<button class="btn btn-sm btn-danger" type="button" data-action="delete-post" data-id="${p.id}">Delete</button>` : ""}
      </div>
      ${commentsHTML}
    </article>`;
}

function renderActivePostContainers() {
  const feedBox = document.getElementById("feedList");
  if (!document.getElementById("pageHome").classList.contains("hidden")) {
    if (!state.posts.length) {
      feedBox.innerHTML = state.feedMode === "following"
        ? `<div class="card" style="margin:12px 14px;text-align:center"><strong>Your Following feed is empty</strong><div class="muted" style="margin:6px 0 12px">Follow players to see their posts here.</div><div class="row" style="justify-content:center"><button class="btn btn-sm" data-nav="/" type="button">For You</button><button class="btn btn-sm btn-secondary" data-nav="/search" type="button">Find Gamers</button></div></div>`
        : `<div class="card" style="margin:12px 14px;text-align:center"><strong>No posts yet</strong><div class="muted" style="margin:6px 0 12px">Be the first to share a post or screenshot.</div><button class="btn btn-sm" id="emptyPostBtn" type="button">Create Post</button></div>`;
    } else {
      feedBox.innerHTML = state.posts.map(renderPostHTML).join("");
    }
    document.getElementById("feedLoadMoreWrap").classList.toggle("hidden", !state.postsHasMore);
  }
  const bmBox = document.getElementById("bookmarksList");
  if (!document.getElementById("pageBookmarks").classList.contains("hidden")) {
    bmBox.innerHTML = state.posts.length ? state.posts.map(renderPostHTML).join("") : `<div class="card" style="margin:14px">No saved posts yet.</div>`;
  }
}

async function loadRightRail() {
  try {
    const [stRes, sqRes] = await Promise.all([api("/api/streams"), api("/api/squads")]);
    const rl = document.getElementById("rightLiveList");
    rl.innerHTML = stRes.streams.length
      ? stRes.streams.slice(0, 4).map((s) => `<div style="padding:6px 0;cursor:pointer;border-bottom:1px solid var(--border)" data-nav="/live/${s.id}"><strong>${esc(s.title)}</strong><div class="muted">@${esc(s.host.username)} · ${esc(s.game_tag)}</div></div>`).join("")
      : `<div class="muted">No streams live right now.</div>`;

    const rs = document.getElementById("rightSquadList");
    rs.innerHTML = sqRes.squads.length
      ? sqRes.squads.slice(0, 4).map((s) => `<div style="padding:6px 0;cursor:pointer;border-bottom:1px solid var(--border)" data-nav="/squads/${s.id}"><strong>${esc(s.name)}</strong><div class="muted">${s.member_count}/${s.max_members} members · ${esc(s.game_tag)}</div></div>`).join("")
      : `<div class="muted">No squads created yet.</div>`;
  } catch {}
}

/* --- Channels / Messenger UI (Incremental Append + Smart Scroll + Typing + Member Info) --- */
function updateUnreadBadges() {
  let totalUnread = 0;
  state.inbox.forEach((c) => { totalUnread += c.unread_count || 0; });
  ["chatTabBadge", "sideChatBadge"].forEach((id) => {
    const el = document.getElementById(id);
    el.textContent = String(totalUnread);
    el.classList.toggle("hidden", totalUnread === 0);
  });
}

function renderChatInbox() {
  const box = document.getElementById("chatListScroll");
  const items = state.chatBox === "messages" ? state.inbox : state.publicRooms;
  updateUnreadBadges();

  if (state.chatBox === "messages" && !state.user) {
    box.innerHTML = `<div style="padding:24px 16px;text-align:center"><p class="subtext">Sign in for DMs and private group channels.</p><button class="btn" id="inboxSignInBtn" type="button">Sign In</button></div>`;
    return;
  }

  if (!items.length) {
    box.innerHTML = state.chatBox === "messages"
      ? `<div style="padding:20px 14px"><div class="subtext" style="margin-bottom:10px">No DMs or squad channels yet.</div><div class="row"><button class="btn btn-sm" id="emptyNewDmBtn" type="button">Start DM</button><button class="btn btn-sm btn-secondary" data-nav="/squads" type="button">Squads</button></div></div>`
      : `<div style="padding:20px 14px"><div class="subtext" style="margin-bottom:10px">No public channels created yet.</div><button class="btn btn-sm" id="emptyNewPubBtn" type="button">Create Public Channel</button></div>`;
    return;
  }

  box.innerHTML = items.map((c) => {
    const active = state.activeConversation && state.activeConversation.id === c.id ? "active" : "";
    const isPartnerOnline = c.partner && state.onlineIds.has(c.partner.id);
    const av = c.partner
      ? `<div style="position:relative">${avatarEl(c.partner, "", false)}${isPartnerOnline ? `<span class="online-dot"></span>` : ""}</div>`
      : `<div class="avatar" style="background:${avatarColor(c.title)}">${esc(c.title.slice(0, 2).toUpperCase())}</div>`;
    const preview = c.last_message
      ? `${c.kind !== "dm" ? `@${c.last_message.sender_username}: ` : ""}${c.last_message.content}`
      : (c.kind === "public" ? `${c.game_tag} public channel` : "No messages yet");
    const timeStr = c.last_message ? relTime(c.last_message.created_at) : "";
    const unread = c.unread_count > 0 ? `<span class="badge-pill">${c.unread_count}</span>` : "";

    return `
      <div class="chat-item ${active}" data-nav="/channels/${c.id}">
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

function buildMessageEl(m, isPending = false) {
  const isMe = state.user && state.user.id === m.author.id;
  const wrap = document.createElement("div");
  wrap.className = `msg-row ${isMe ? "me" : ""}`;
  if (m.id) wrap.dataset.msgId = String(m.id);
  if (m.client_nonce) wrap.dataset.nonce = m.client_nonce;
  if (isPending) wrap.style.opacity = "0.7";

  const quoteHTML = m.reply_to
    ? `<div class="msg-reply-quote"><strong>@${esc(m.reply_to.username)}</strong> ${esc(m.reply_to.content)}</div>`
    : "";
  const timeTxt = relTime(m.created_at) || (isPending ? "sending" : "");
  const actionsHTML = m.id
    ? `<div class="msg-actions">
         <span>${esc(timeTxt)}${m.edited_at ? " (edited)" : ""}</span>
         <button type="button" data-action="reply-msg" data-id="${m.id}" data-user="${esc(m.author.username)}" data-text="${esc(m.content || "[Image]")}">Reply</button>
         ${isMe ? `<button type="button" data-action="delete-msg" data-id="${m.id}">Delete</button>` : ""}
       </div>`
    : `<div class="msg-actions"><span>sending...</span></div>`;

  wrap.innerHTML = `
    ${!isMe ? avatarEl(m.author, "avatar-sm") : ""}
    <div>
      ${!isMe ? `<div class="muted" style="margin-bottom:2px;margin-left:4px">${esc(m.author.display_name)}</div>` : ""}
      <div class="msg-bubble">
        ${quoteHTML}
        ${m.content ? `<div class="msg-text">${esc(m.content)}</div>` : ""}
        ${m.image_url ? `<img class="msg-img" src="${esc(m.image_url)}" alt="" data-action="open-image" data-url="${esc(m.image_url)}" />` : ""}
      </div>
      ${actionsHTML}
    </div>`;
  return wrap;
}

function isNearBottom(box) {
  return box.scrollHeight - box.scrollTop - box.clientHeight < 90;
}

function renderAllMessages(containerId, list) {
  const box = document.getElementById(containerId);
  box.innerHTML = "";
  if (!list.length) {
    box.innerHTML = `<div class="muted" id="emptyMsgHint" style="text-align:center;margin-top:24px">No messages yet. Say hello.</div>`;
    return;
  }
  const frag = document.createDocumentFragment();
  list.forEach((m) => frag.appendChild(buildMessageEl(m)));
  box.appendChild(frag);
  box.scrollTop = box.scrollHeight;
}

function appendOrReconcileMessage(containerId, list, m) {
  const box = document.getElementById(containerId);
  const emptyHint = box.querySelector("#emptyMsgHint");
  if (emptyHint) emptyHint.remove();

  if (m.client_nonce) {
    const existing = box.querySelector(`[data-nonce="${CSS.escape(m.client_nonce)}"]`);
    if (existing) {
      const idx = list.findIndex((x) => x.client_nonce === m.client_nonce);
      if (idx !== -1) list[idx] = m;
      existing.replaceWith(buildMessageEl(m));
      return;
    }
  }
  if (m.id && list.some((x) => x.id === m.id)) return;
  const nearBottom = isNearBottom(box);
  list.push(m);
  box.appendChild(buildMessageEl(m));
  if (nearBottom) {
    box.scrollTop = box.scrollHeight;
    document.getElementById("jumpLatestBtn").classList.add("hidden");
  } else if (containerId === "threadMessages") {
    document.getElementById("jumpLatestBtn").classList.remove("hidden");
  }
}

async function openChatConversation(conversationId, pushUrl = true) {
  if (pushUrl) {
    navigate(`/channels/${conversationId}`);
    return;
  }
  try {
    const data = await api(`/api/chats/${conversationId}/messages`);
    state.activeConversation = data.conversation;
    state.messages = data.messages;
    state.messagesHasMore = data.has_more;
    state.replyTo = null;
    document.getElementById("replyPreviewBar").classList.add("hidden");

    const conv = data.conversation;
    state.chatBox = conv.kind === "public" ? "public" : "messages";
    document.querySelectorAll("[data-chatbox]").forEach((b) => b.classList.toggle("active", b.dataset.chatbox === state.chatBox));

    document.getElementById("threadTitle").textContent = conv.title;
    if (conv.kind === "dm" && conv.partner) {
      const online = state.onlineIds.has(conv.partner.id) ? "Online" : `@${conv.partner.username}`;
      document.getElementById("threadSubtitle").textContent = online;
      document.getElementById("threadAvatarSlot").innerHTML = avatarEl(conv.partner, "avatar-sm");
    } else {
      document.getElementById("threadSubtitle").textContent = conv.kind === "public" ? `${conv.game_tag} · Public channel` : `${conv.member_count} members`;
      document.getElementById("threadAvatarSlot").innerHTML = `<div class="avatar avatar-sm" style="background:${avatarColor(conv.title)}">${esc(conv.title.slice(0, 2).toUpperCase())}</div>`;
    }

    document.getElementById("copyChannelLinkBtn").classList.remove("hidden");
    document.getElementById("toggleInfoPanelBtn").classList.toggle("hidden", conv.kind === "dm");
    document.getElementById("loadOlderWrap").classList.toggle("hidden", !state.messagesHasMore);
    document.getElementById("pageChannels").classList.add("in-thread");
    if (window.innerWidth < 900) document.getElementById("appRoot").classList.add("hide-bnav");

    renderAllMessages("threadMessages", state.messages);
    renderChatInbox();
  } catch (err) {
    showToast(err.message);
  }
}

async function openChannelInfoPanel() {
  if (!state.activeConversation) return;
  try {
    const data = await api(`/api/chats/${state.activeConversation.id}`);
    state.activeChannelMembers = data.members;
    const conv = data.conversation;
    document.getElementById("channelInviteWrap").classList.toggle("hidden", conv.kind === "dm");
    document.getElementById("leaveChannelWrap").classList.toggle("hidden", conv.kind === "dm" || conv.kind === "public");
    document.getElementById("channelMembersList").innerHTML = data.members.length
      ? data.members.map((m) => `
          <div class="chat-item" style="padding:8px 4px" data-nav="/u/${esc(m.username)}">
            <div style="position:relative">${avatarEl(m, "avatar-sm", false)}${state.onlineIds.has(m.id) ? `<span class="online-dot"></span>` : ""}</div>
            <div class="chat-item-body"><strong>${esc(m.display_name)}</strong><div class="muted">@${esc(m.username)}</div></div>
          </div>`).join("")
      : `<div class="muted">Public channel</div>`;
    openEl("chatInfoPanel");
  } catch (err) {
    showToast(err.message);
  }
}

/* --- Page Loaders --- */
async function loadFeed(reset = true) {
  if (reset) { state.postsOffset = 0; state.posts = []; }
  try {
    const qs = new URLSearchParams({ feed: state.feedMode, limit: "25", offset: String(state.postsOffset) });
    if (state.gameFilter !== "All") qs.set("game", state.gameFilter);
    const data = await api(`/api/posts?${qs.toString()}`);
    if (reset) state.posts = data.posts;
    else state.posts.push(...data.posts);
    state.postsOffset += data.posts.length;
    state.postsHasMore = data.posts.length === 25;
    renderActivePostContainers();
  } catch (err) {
    showToast(err.message);
  }
}

async function loadStreams() {
  try {
    const data = await api("/api/streams");
    state.streams = data.streams;
    renderStreams();
  } catch {}
}

async function loadSquads() {
  try {
    const data = await api("/api/squads");
    state.squads = data.squads;
    const box = document.getElementById("squadsList");
    box.innerHTML = state.squads.length
      ? state.squads.map((s) => `
          <div class="card">
            <div class="row between" style="margin-bottom:6px">
              <div style="cursor:pointer" data-nav="/squads/${s.id}">
                <strong>${esc(s.name)}</strong>
                <div class="muted">${s.member_count}/${s.max_members} members · Host @${esc(s.owner.username)}</div>
              </div>
              <span class="game-tag">${esc(s.game_tag)}</span>
            </div>
            <div class="subtext" style="margin-bottom:10px">${esc(s.description || "Gaming squad")}</div>
            <div class="row">
              <button class="btn btn-sm ${s.joined_by_me ? "btn-secondary" : ""}" type="button" data-action="join-squad" data-id="${s.id}">${s.joined_by_me ? "Joined" : "Join"}</button>
              <button class="btn btn-sm btn-secondary" type="button" data-nav="/squads/${s.id}">Details</button>
              ${s.joined_by_me && s.conversation_id ? `<button class="btn btn-sm btn-outline" type="button" data-nav="/channels/${s.conversation_id}">Open Channel</button>` : ""}
            </div>
          </div>`).join("")
      : `<div class="card"><strong>No squads yet</strong><div class="muted" style="margin:6px 0 10px">Create a squad to group up and open a dedicated channel.</div><button class="btn btn-sm" id="emptySquadBtn" type="button">Create Squad</button></div>`;
  } catch (err) {
    showToast(err.message);
  }
}

async function loadSquadDetail(squadId) {
  try {
    const data = await api(`/api/squads/${squadId}`);
    const s = data.squad;
    document.getElementById("appBarTitle").textContent = s.name;
    document.getElementById("appBarExtraActions").innerHTML = `<button class="btn btn-sm btn-secondary" data-action="copy-url" type="button">Share</button>`;
    document.getElementById("pageSquadDetail").innerHTML = `
      <div class="card" style="margin-bottom:12px">
        <div class="row between" style="margin-bottom:8px">
          <h2 style="margin:0;font-size:1.2rem">${esc(s.name)}</h2>
          <span class="game-tag">${esc(s.game_tag)}</span>
        </div>
        <div class="muted" style="margin-bottom:8px">Host @${esc(s.owner.username)} · ${s.member_count}/${s.max_members} members</div>
        <p class="subtext" style="margin:0 0 10px">${esc(s.description || "No description.")}</p>
        ${s.lobby_info ? `<div class="card" style="background:var(--bg);margin-bottom:10px;padding:10px"><strong>Lobby / Server:</strong> ${esc(s.lobby_info)}</div>` : ""}
        <div class="row">
          <button class="btn btn-sm ${s.joined_by_me ? "btn-secondary" : ""}" type="button" data-action="join-squad" data-id="${s.id}">${s.joined_by_me ? "Leave Squad" : "Join Squad"}</button>
          ${s.joined_by_me && s.conversation_id ? `<button class="btn btn-sm btn-blue" type="button" data-nav="/channels/${s.conversation_id}">Open Squad Channel</button>` : ""}
        </div>
      </div>
      <div class="card">
        <strong style="display:block;margin-bottom:8px">Members (${data.members.length})</strong>
        ${data.members.map((m) => `<div class="chat-item" style="padding:8px 0" data-nav="/u/${esc(m.username)}">${avatarEl(m, "avatar-sm", false)}<div><strong>${esc(m.display_name)}</strong><div class="muted">@${esc(m.username)}</div></div></div>`).join("")}
      </div>`;
  } catch (err) {
    document.getElementById("pageSquadDetail").innerHTML = `<div class="card">${esc(err.message)}</div>`;
  }
}

async function loadPostDetail(postId) {
  try {
    const [pRes, cRes] = await Promise.all([api(`/api/posts/${postId}`), api(`/api/posts/${postId}/comments`)]);
    state.openComments[postId] = cRes.comments;
    state.posts = [pRes.post];
    document.getElementById("appBarTitle").textContent = "Post";
    document.getElementById("pagePostDetail").innerHTML = `<div class="feed-list">${renderPostHTML(pRes.post)}</div>`;
  } catch (err) {
    document.getElementById("pagePostDetail").innerHTML = `<div class="card" style="margin:14px">${esc(err.message)}</div>`;
  }
}

async function loadProfilePage(username) {
  try {
    const [{ profile }, postsRes] = await Promise.all([
      api(`/api/users/${encodeURIComponent(username)}`),
      api(`/api/users/${encodeURIComponent(username)}/posts`),
    ]);
    state.posts = postsRes.posts;
    const isMe = state.user && state.user.id === profile.id;
    document.getElementById("appBarTitle").textContent = `@${profile.username}`;
    document.getElementById("appBarExtraActions").innerHTML = `<button class="btn btn-sm btn-secondary" data-action="copy-url" type="button">Share</button>`;
    document.getElementById("pageProfile").innerHTML = `
      <div class="profile-banner"></div>
      <div style="padding:0 16px 14px">
        <div class="row between" style="margin-top:-36px;margin-bottom:10px;align-items:flex-end">
          ${avatarEl(profile, "avatar-lg", false)}
          <div class="row">
            ${!isMe ? `
              <button id="profFollowBtn" class="btn btn-sm ${profile.is_following ? "btn-secondary" : ""}" type="button" data-action="follow-user" data-username="${esc(profile.username)}">${profile.is_following ? "Following" : "Follow"}</button>
              <button class="btn btn-sm btn-blue" type="button" data-action="dm-user" data-username="${esc(profile.username)}">Message</button>
              <button class="btn btn-sm btn-danger" type="button" data-action="block-user" data-username="${esc(profile.username)}">${profile.is_blocked ? "Unblock" : "Block"}</button>
            ` : `
              <label class="btn btn-sm btn-secondary" style="margin:0"><input id="avatarFileInput" type="file" accept="image/*" class="hidden" /><span>Change Avatar</span></label>
            `}
          </div>
        </div>
        <h2 style="margin:0;font-size:1.2rem">${esc(profile.display_name)}</h2>
        <div class="muted" style="margin-bottom:8px">@${esc(profile.username)} · Level ${profile.level}</div>
        <div class="xp-bar" style="margin-bottom:10px"><div class="xp-bar-fill" style="width:${profile.xp_progress}%"></div></div>
        <p class="subtext" style="margin:0 0 10px">${esc(profile.bio || "No bio yet.")}</p>
        <div class="row" style="gap:16px;margin-bottom:14px">
          <span><strong>${profile.posts_count}</strong> <span class="muted">Posts</span></span>
          <span style="cursor:pointer" data-action="show-follows" data-kind="followers" data-username="${esc(profile.username)}"><strong id="profFollowerCount">${profile.followers_count}</strong> <span class="muted">Followers</span></span>
          <span style="cursor:pointer" data-action="show-follows" data-kind="following" data-username="${esc(profile.username)}"><strong>${profile.following_count}</strong> <span class="muted">Following</span></span>
        </div>
        ${isMe ? `
          <form id="editProfileForm" class="card" style="margin-bottom:14px">
            <strong style="font-size:0.86rem">Edit Profile</strong>
            <input id="editDisplayName" class="field" type="text" value="${esc(profile.display_name)}" placeholder="Display name" style="margin:8px 0" />
            <input id="editBio" class="field" type="text" value="${esc(profile.bio)}" placeholder="Bio" style="margin-bottom:8px" />
            <input id="editGames" class="field" type="text" value="${esc(profile.favorite_games)}" placeholder="Games" style="margin-bottom:10px" />
            <button class="btn btn-sm btn-full" type="submit">Save Changes</button>
          </form>` : ""}
        <div id="profileFollowList" class="hidden card" style="margin-bottom:14px"></div>
        <strong style="display:block;margin-bottom:6px">Posts</strong>
      </div>
      <div class="feed-list">${postsRes.posts.length ? postsRes.posts.map(renderPostHTML).join("") : `<div style="padding:0 16px" class="muted">No posts yet.</div>`}</div>`;
  } catch (err) {
    document.getElementById("pageProfile").innerHTML = `<div class="card" style="margin:14px">${esc(err.message)}</div>`;
  }
}

async function openStreamDetail(streamId) {
  try {
    const data = await api("/api/streams");
    const s = data.streams.find((x) => x.id === streamId);
    if (!s) {
      document.getElementById("streamStageInfo").innerHTML = `<strong>Stream has ended</strong>`;
      return;
    }
    state.activeStream = s;
    document.getElementById("appBarTitle").textContent = s.title;
    const isHost = state.user && state.user.id === s.host.id;
    document.getElementById("streamStageInfo").innerHTML = `
      <div class="row between">
        <div class="row" style="cursor:pointer" data-nav="/u/${esc(s.host.username)}">
          ${avatarEl(s.host, "", false)}
          <div><strong>${esc(s.host.display_name)}</strong><div class="muted">@${esc(s.host.username)} · ${esc(s.game_tag)}</div></div>
        </div>
        <div class="row">
          <button class="btn btn-sm btn-secondary" data-action="copy-url" type="button">Share</button>
          ${isHost ? `<button class="btn btn-sm btn-danger" id="endStreamBtn" data-id="${s.id}" type="button">End</button>` : ""}
        </div>
      </div>`;
    if (s.conversation_id) {
      const mres = await api(`/api/chats/${s.conversation_id}/messages`);
      state.streamMessages = mres.messages;
      renderAllMessages("streamMessages", state.streamMessages);
    }
  } catch (err) {
    showToast(err.message);
  }
}

async function loadBookmarks() {
  if (!state.user) {
    document.getElementById("bookmarksList").innerHTML = `<div class="card" style="margin:14px">Sign in to view saved posts.</div>`;
    return;
  }
  try {
    const data = await api("/api/bookmarks");
    state.posts = data.posts;
    renderActivePostContainers();
  } catch (err) {
    showToast(err.message);
  }
}

async function runSearch(q) {
  if (state.searchAbort) state.searchAbort.abort();
  state.searchAbort = new AbortController();
  try {
    const res = await api(`/api/search?q=${encodeURIComponent(q)}`, { signal: state.searchAbort.signal });
    const box = document.getElementById("searchResults");
    const uHTML = res.users.length ? `<div style="padding:10px 14px 4px" class="muted">USERS</div>${res.users.map((u) => `<div class="chat-item" data-nav="/u/${esc(u.username)}">${avatarEl(u, "", false)}<div class="chat-item-body"><strong>${esc(u.display_name)}</strong><div class="muted">@${esc(u.username)}</div></div><button class="btn btn-sm btn-secondary" type="button" data-action="dm-user" data-username="${esc(u.username)}">Message</button></div>`).join("")}` : "";
    const rHTML = res.rooms.length ? `<div style="padding:10px 14px 4px" class="muted">CHANNELS</div>${res.rooms.map((r) => `<div class="chat-item" data-nav="/channels/${r.id}"><div class="chat-item-body"><strong>${esc(r.title)}</strong><div class="muted">${esc(r.game_tag)}</div></div></div>`).join("")}` : "";
    const sHTML = res.squads.length ? `<div style="padding:10px 14px 4px" class="muted">SQUADS</div>${res.squads.map((s) => `<div class="chat-item" data-nav="/squads/${s.id}"><div class="chat-item-body"><strong>${esc(s.name)}</strong><div class="muted">${s.member_count}/${s.max_members} members</div></div></div>`).join("")}` : "";
    const pHTML = res.posts.length ? `<div style="padding:10px 14px 4px" class="muted">POSTS</div><div class="feed-list">${res.posts.map(renderPostHTML).join("")}</div>` : "";
    box.innerHTML = (uHTML + rHTML + sHTML + pHTML) || `<div style="padding:20px" class="muted">No results found.</div>`;
  } catch (err) {
    if (err.name !== "AbortError") showToast(err.message);
  }
}

async function loadNotificationsPage() {
  if (!state.user) {
    document.getElementById("notifList").innerHTML = `<div class="card" style="margin:14px">Sign in to view notifications.</div>`;
    return;
  }
  try {
    const data = await api("/api/notifications");
    document.getElementById("notifList").innerHTML = data.notifications.length
      ? data.notifications.map((n) => {
          const link = n.kind === "dm" ? `/channels/${n.ref_id}` : (n.kind === "follow" ? "" : `/post/${n.ref_id}`);
          return `<div class="chat-item" ${link ? `data-nav="${link}"` : ""}><div class="chat-item-body"><div style="font-weight:${n.is_read ? 400 : 700}">${esc(n.text)}</div><div class="muted">${esc(relTime(n.created_at))}</div></div></div>`;
        }).join("")
      : `<div style="padding:20px" class="muted">No notifications yet.</div>`;
    await api("/api/notifications/read", { method: "POST" });
    updateNotifBadges(0);
  } catch (err) {
    showToast(err.message);
  }
}

function updateNotifBadges(count) {
  ["notifBadge", "sideNotifBadge"].forEach((id) => {
    const el = document.getElementById(id);
    el.textContent = String(count);
    el.classList.toggle("hidden", count === 0);
  });
}

async function loadChats() {
  try {
    const data = await api("/api/chats");
    state.inbox = data.inbox;
    state.publicRooms = data.public_rooms;
    if (state.route.startsWith("/channels")) renderChatInbox();
    else updateUnreadBadges();
  } catch {}
}

async function loadNotificationsCount() {
  if (!state.user) return updateNotifBadges(0);
  try {
    const data = await api("/api/notifications");
    updateNotifBadges(data.unread_count);
  } catch {}
}

/* --- WebSocket Engine (Reconnect Guarded + Direct Send + Typing + Read Sync) --- */
function connectWS() {
  clearTimeout(state.wsTimer);
  clearInterval(state.pingTimer);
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
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }

    if (msg.type === "presence") {
      state.onlineIds = new Set(msg.data.online_user_ids || []);
      if (state.activeConversation?.partner) {
        document.getElementById("threadSubtitle").textContent = state.onlineIds.has(state.activeConversation.partner.id)
          ? "Online"
          : `@${state.activeConversation.partner.username}`;
      }
      if (state.route.startsWith("/channels")) renderChatInbox();
    } else if (msg.type === "new_post") {
      if (state.route === "/" && (state.gameFilter === "All" || state.gameFilter.toLowerCase() === msg.data.game_tag.toLowerCase())) {
        if (!state.posts.some((p) => p.id === msg.data.id)) {
          state.posts.unshift(msg.data);
          renderActivePostContainers();
        }
      }
    } else if (msg.type === "post_deleted") {
      state.posts = state.posts.filter((p) => p.id !== msg.data.post_id);
      renderActivePostContainers();
    } else if (msg.type === "post_liked") {
      const p = state.posts.find((x) => x.id === msg.data.post_id);
      if (p) { p.like_count = msg.data.like_count; renderActivePostContainers(); }
    } else if (msg.type === "new_comment") {
      const p = state.posts.find((x) => x.id === msg.data.post_id);
      if (p) p.comment_count = msg.data.comment_count;
      if (state.openComments[msg.data.post_id]) state.openComments[msg.data.post_id].push(msg.data.comment);
      renderActivePostContainers();
    } else if (msg.type === "comment_deleted") {
      const p = state.posts.find((x) => x.id === msg.data.post_id);
      if (p) p.comment_count = msg.data.comment_count;
      if (state.openComments[msg.data.post_id]) {
        state.openComments[msg.data.post_id] = state.openComments[msg.data.post_id].filter((c) => c.id !== msg.data.comment_id);
      }
      renderActivePostContainers();
    } else if (msg.type === "stream_started" || msg.type === "stream_ended") {
      loadStreams();
    } else if (msg.type === "chat_message") {
      const m = msg.data;
      const isOpen = state.activeConversation && state.activeConversation.id === m.conversation_id;
      if (isOpen) {
        appendOrReconcileMessage("threadMessages", state.messages, m);
        if (state.user && m.author.id !== state.user.id && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "mark_read", conversation_id: m.conversation_id }));
        }
      }
      if (state.activeStream && state.activeStream.conversation_id === m.conversation_id) {
        appendOrReconcileMessage("streamMessages", state.streamMessages, m);
      }
      // Update cached inbox preview locally instead of triggering N+1 reload storm
      const target = [...state.inbox, ...state.publicRooms].find((c) => c.id === m.conversation_id);
      if (target) {
        target.last_message = { id: m.id, content: m.content || "[Image]", sender_username: m.author.username, created_at: m.created_at };
        if (!isOpen && state.user && m.author.id !== state.user.id && target.kind !== "public") {
          target.unread_count = (target.unread_count || 0) + 1;
        }
        if (state.route.startsWith("/channels")) renderChatInbox();
        else updateUnreadBadges();
      } else {
        loadChats();
      }
    } else if (msg.type === "message_deleted") {
      const { conversation_id, message_id } = msg.data;
      if (state.activeConversation?.id === conversation_id) {
        state.messages = state.messages.filter((x) => x.id !== message_id);
        document.querySelector(`#threadMessages [data-msg-id="${message_id}"]`)?.remove();
      }
    } else if (msg.type === "typing") {
      if (state.activeConversation?.id === msg.data.conversation_id) {
        const bar = document.getElementById("typingBar");
        bar.textContent = `${msg.data.display_name} is typing...`;
        clearTimeout(state.typingTimers[msg.data.conversation_id]);
        state.typingTimers[msg.data.conversation_id] = setTimeout(() => { bar.textContent = ""; }, 2600);
      }
    } else if (msg.type === "read_sync") {
      const c = state.inbox.find((x) => x.id === msg.data.conversation_id);
      if (c) {
        c.unread_count = 0;
        if (state.route.startsWith("/channels")) renderChatInbox();
        else updateUnreadBadges();
      }
    } else if (msg.type === "chat_invited" || msg.type === "public_room_created") {
      loadChats();
    } else if (msg.type === "notification") {
      loadNotificationsCount();
      if (!state.route.startsWith("/channels")) showToast(msg.data.text);
    } else if (msg.type === "error") {
      showToast(msg.data.message);
    }
  };

  ws.onclose = () => {
    clearInterval(state.pingTimer);
    state.wsTimer = setTimeout(connectWS, state.wsBackoff);
    state.wsBackoff = Math.min(state.wsBackoff * 2, 15000);
  };
}

/* --- Delegated Events (XSS-Safe, Zero Inline Onclick) --- */
document.addEventListener("click", async (e) => {
  const closeTarget = e.target.closest("[data-close]");
  if (closeTarget && (e.target === closeTarget || closeTarget.tagName === "BUTTON")) {
    closeEl(closeTarget.dataset.close);
    return;
  }

  const actionEl = e.target.closest("[data-action]");
  if (actionEl) {
    e.stopPropagation();
    const act = actionEl.dataset.action;
    const id = Number(actionEl.dataset.id || 0);
    const uname = actionEl.dataset.username || "";

    if (act === "open-image") {
      document.getElementById("lightboxImg").src = actionEl.dataset.url;
      openEl("imgLightbox");
    } else if (act === "copy-url") {
      copyText(window.location.href);
    } else if (act === "like-post" && requireAuth()) {
      try {
        const res = await api(`/api/posts/${id}/like`, { method: "POST" });
        const p = state.posts.find((x) => x.id === id);
        if (p) { p.liked_by_me = res.liked; p.like_count = res.like_count; renderActivePostContainers(); }
      } catch (err) { showToast(err.message); }
    } else if (act === "bookmark-post" && requireAuth()) {
      try {
        const res = await api(`/api/posts/${id}/bookmark`, { method: "POST" });
        const p = state.posts.find((x) => x.id === id);
        if (p) { p.bookmarked_by_me = res.bookmarked; renderActivePostContainers(); }
        showToast(res.bookmarked ? "Saved to bookmarks" : "Removed from bookmarks");
      } catch (err) { showToast(err.message); }
    } else if (act === "toggle-comments") {
      if (state.openComments[id]) { delete state.openComments[id]; renderActivePostContainers(); }
      else {
        try {
          const res = await api(`/api/posts/${id}/comments`);
          state.openComments[id] = res.comments;
          renderActivePostContainers();
        } catch (err) { showToast(err.message); }
      }
    } else if (act === "delete-post") {
      try {
        await api(`/api/posts/${id}`, { method: "DELETE" });
        state.posts = state.posts.filter((p) => p.id !== id);
        renderActivePostContainers();
      } catch (err) { showToast(err.message); }
    } else if (act === "delete-comment") {
      try {
        await api(`/api/comments/${id}`, { method: "DELETE" });
      } catch (err) { showToast(err.message); }
    } else if (act === "share-post") {
      state.sharePostId = id;
      openShareSheet(id);
    } else if (act === "join-squad" && requireAuth()) {
      try {
        const res = await api(`/api/squads/${id}/join`, { method: "POST" });
        if (state.route.startsWith("/squads/")) loadSquadDetail(id);
        else loadSquads();
        loadChats();
        showToast(res.joined ? "Joined squad" : "Left squad");
      } catch (err) { showToast(err.message); }
    } else if (act === "follow-user" && requireAuth()) {
      try {
        const res = await api(`/api/users/${encodeURIComponent(uname)}/follow`, { method: "POST" });
        document.getElementById("profFollowerCount").textContent = res.followers_count;
        actionEl.textContent = res.following ? "Following" : "Follow";
        actionEl.classList.toggle("btn-secondary", res.following);
      } catch (err) { showToast(err.message); }
    } else if (act === "dm-user" && requireAuth()) {
      try {
        const res = await api("/api/chats/dm", { method: "POST", body: JSON.stringify({ username: uname }) });
        closeEl("newChatSheet");
        navigate(`/channels/${res.conversation.id}`);
      } catch (err) { showToast(err.message); }
    } else if (act === "block-user" && requireAuth()) {
      try {
        const res = await api(`/api/users/${encodeURIComponent(uname)}/block`, { method: "POST" });
        actionEl.textContent = res.blocked ? "Unblock" : "Block";
        showToast(res.blocked ? `Blocked @${uname}` : `Unblocked @${uname}`);
      } catch (err) { showToast(err.message); }
    } else if (act === "show-follows") {
      const kind = actionEl.dataset.kind;
      const res = await api(`/api/users/${encodeURIComponent(uname)}/${kind}`);
      const box = document.getElementById("profileFollowList");
      box.classList.remove("hidden");
      box.innerHTML = `<div class="row between" style="margin-bottom:8px"><strong>${esc(kind)}</strong><button class="btn btn-sm btn-secondary" onclick="this.closest('#profileFollowList').classList.add('hidden')" type="button">Close</button></div>`
        + (res.users.length ? res.users.map((u) => `<div class="chat-item" style="padding:8px 0" data-nav="/u/${esc(u.username)}">${avatarEl(u, "avatar-sm", false)}<div><strong>${esc(u.display_name)}</strong><div class="muted">@${esc(u.username)}</div></div></div>`).join("") : `<div class="muted">None yet.</div>`);
    } else if (act === "reply-msg") {
      state.replyTo = { id, username: actionEl.dataset.user, content: actionEl.dataset.text };
      document.getElementById("replyPreviewText").textContent = `Replying to @${state.replyTo.username}: ${state.replyTo.content.slice(0, 50)}`;
      openEl("replyPreviewBar");
      document.getElementById("threadInput").focus();
    } else if (act === "delete-msg" && state.activeConversation) {
      try {
        await api(`/api/chats/${state.activeConversation.id}/messages/${id}`, { method: "DELETE" });
      } catch (err) { showToast(err.message); }
    } else if (act === "share-to-channel") {
      const postUrl = `${window.location.origin}/post/${state.sharePostId}`;
      try {
        await api(`/api/chats/${id}/messages`, { method: "POST", body: JSON.stringify({ content: postUrl }) });
        closeEl("shareSheet");
        showToast("Shared to channel");
      } catch (err) { showToast(err.message); }
    }
    return;
  }

  const navEl = e.target.closest("[data-nav], [data-route]");
  if (navEl) {
    navigate(navEl.dataset.nav || navEl.dataset.route);
  }
});

document.addEventListener("submit", async (e) => {
  const cForm = e.target.closest("[data-comment-form]");
  if (cForm) {
    e.preventDefault();
    const pid = Number(cForm.dataset.commentForm);
    const inp = cForm.querySelector('input[name="comment"]');
    const content = inp.value.trim();
    if (!content) return;
    try {
      await api(`/api/posts/${pid}/comments`, { method: "POST", body: JSON.stringify({ content }) });
      inp.value = "";
    } catch (err) { showToast(err.message); }
    return;
  }

  if (e.target.id === "editProfileForm") {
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
      renderAuthSlots();
      showToast("Profile saved");
      loadProfilePage(state.user.username);
    } catch (err) { showToast(err.message); }
  }
});

document.addEventListener("change", async (e) => {
  if (e.target.id === "avatarFileInput") {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      const fd = new FormData();
      fd.append("file", file);
      const up = await api("/api/uploads", { method: "POST", body: fd });
      const res = await api("/api/auth/me", { method: "PATCH", body: JSON.stringify({ avatar_url: up.url }) });
      state.user = res.user;
      renderAuthSlots();
      loadProfilePage(state.user.username);
      showToast("Avatar updated");
    } catch (err) { showToast(err.message); }
  }
});

document.addEventListener("click", (e) => {
  if (e.target.id === "topSignInBtn" || e.target.id === "sideSignInBtn" || e.target.id === "inboxSignInBtn") openEl("authSheet");
  if (e.target.id === "sideLogoutBtn") {
    state.token = "";
    state.user = null;
    localStorage.removeItem("relay_arcade_token");
    renderAuthSlots();
    connectWS();
    renderRoute("/");
  }
  if (e.target.id === "emptyGoLiveBtn") requireAuth(() => openEl("liveSheet"));
  if (e.target.id === "emptyPostBtn") requireAuth(() => openEl("postSheet"));
  if (e.target.id === "emptySquadBtn") requireAuth(() => openEl("squadSheet"));
  if (e.target.id === "emptyNewDmBtn") requireAuth(() => openNewChat("dm"));
  if (e.target.id === "emptyNewPubBtn") requireAuth(() => openNewChat("room"));
  if (e.target.id === "endStreamBtn") {
    api(`/api/streams/${e.target.dataset.id}/end`, { method: "POST" }).then(() => navigate("/live")).catch((err) => showToast(err.message));
  }
});

async function openShareSheet(postId) {
  const url = `${window.location.origin}/post/${postId}`;
  document.getElementById("shareCopyLinkBtn").onclick = () => { copyText(url); closeEl("shareSheet"); };
  const box = document.getElementById("shareChannelsList");
  const all = [...state.inbox, ...state.publicRooms];
  box.innerHTML = all.length
    ? all.map((c) => `<div class="chat-item" data-action="share-to-channel" data-id="${c.id}"><div class="chat-item-body"><strong>${esc(c.title)}</strong></div><span class="btn btn-sm btn-secondary">Send</span></div>`).join("")
    : `<div class="muted">No channels available.</div>`;
  openEl("shareSheet");
}

function openNewChat(mode = "dm") {
  openEl("newChatSheet");
  if (mode === "room") {
    document.getElementById("ncModeRoom").click();
  } else {
    document.getElementById("ncModeDm").click();
    loadDMUsers("");
  }
}

let dmDebounce = null;
async function loadDMUsers(q) {
  if (state.dmAbort) state.dmAbort.abort();
  state.dmAbort = new AbortController();
  try {
    const data = await api(`/api/users?q=${encodeURIComponent(q)}`, { signal: state.dmAbort.signal });
    const box = document.getElementById("dmUserResults");
    box.innerHTML = data.users.length
      ? data.users.map((u) => `<div class="chat-item" data-action="dm-user" data-username="${esc(u.username)}">${avatarEl(u, "", false)}<div class="chat-item-body"><strong>${esc(u.display_name)}</strong><div class="muted">@${esc(u.username)}</div></div><span class="btn btn-sm btn-secondary">DM</span></div>`).join("")
      : `<div class="muted" style="padding:10px">No matching users found.</div>`;
  } catch (err) {
    if (err.name !== "AbortError") showToast(err.message);
  }
}

document.getElementById("dmSearchUser").addEventListener("input", (e) => {
  clearTimeout(dmDebounce);
  dmDebounce = setTimeout(() => loadDMUsers(e.target.value), 250);
});

let searchDebounce = null;
document.getElementById("globalSearchInput").addEventListener("input", (e) => {
  clearTimeout(searchDebounce);
  searchDebounce = setTimeout(() => runSearch(e.target.value), 250);
});

document.querySelectorAll("[data-feed]").forEach((b) => {
  b.onclick = () => navigate(b.dataset.feed === "following" ? "/following" : "/");
});

document.querySelectorAll("#gameFilterChips .chip").forEach((c) => {
  c.onclick = () => {
    state.gameFilter = c.dataset.game;
    document.querySelectorAll("#gameFilterChips .chip").forEach((x) => x.classList.toggle("active", x === c));
    loadFeed(true);
  };
});

document.querySelectorAll("[data-chatbox]").forEach((b) => {
  b.onclick = () => {
    state.chatBox = b.dataset.chatbox;
    document.querySelectorAll("[data-chatbox]").forEach((x) => x.classList.toggle("active", x === b));
    document.getElementById("chatInboxHint").textContent = state.chatBox === "messages" ? "DMs, groups & squads" : "Public game rooms";
    renderChatInbox();
  };
});

document.getElementById("appBarBackBtn").onclick = () => window.history.back();
document.getElementById("chatBackBtn").onclick = () => navigate("/channels");
document.getElementById("feedLoadMoreBtn").onclick = () => loadFeed(false);
document.getElementById("centerPlusBtn").onclick = () => requireAuth(() => openEl("chooserOverlay"));
document.getElementById("sideCreateBtn").onclick = () => requireAuth(() => openEl("chooserOverlay"));
document.getElementById("choosePostBtn").onclick = () => { closeEl("chooserOverlay"); openEl("postSheet"); };
document.getElementById("chooseLiveBtn").onclick = () => { closeEl("chooserOverlay"); openEl("liveSheet"); };
document.getElementById("chooseSquadBtn").onclick = () => { closeEl("chooserOverlay"); openEl("squadSheet"); };
document.getElementById("chooseChatBtn").onclick = () => { closeEl("chooserOverlay"); openNewChat("dm"); };
document.getElementById("livePageGoBtn").onclick = () => requireAuth(() => openEl("liveSheet"));
document.getElementById("squadsPageNewBtn").onclick = () => requireAuth(() => openEl("squadSheet"));
document.getElementById("newChatBtn").onclick = () => requireAuth(() => openNewChat("dm"));
document.getElementById("copyChannelLinkBtn").onclick = () => {
  if (state.activeConversation) copyText(`${window.location.origin}/channels/${state.activeConversation.id}`, "Channel URL copied");
};
document.getElementById("toggleInfoPanelBtn").onclick = openChannelInfoPanel;
document.getElementById("closeInfoPanelBtn").onclick = () => closeEl("chatInfoPanel");
document.getElementById("cancelReplyBtn").onclick = () => { state.replyTo = null; closeEl("replyPreviewBar"); };
document.getElementById("jumpLatestBtn").onclick = () => {
  const b = document.getElementById("threadMessages");
  b.scrollTop = b.scrollHeight;
  closeEl("jumpLatestBtn");
};

document.getElementById("loadOlderBtn").onclick = async () => {
  if (!state.activeConversation || !state.messages.length) return;
  const oldestId = state.messages[0].id;
  try {
    const res = await api(`/api/chats/${state.activeConversation.id}/messages?before_id=${oldestId}`);
    state.messages = [...res.messages, ...state.messages];
    state.messagesHasMore = res.has_more;
    document.getElementById("loadOlderWrap").classList.toggle("hidden", !state.messagesHasMore);
    renderAllMessages("threadMessages", state.messages);
  } catch (err) { showToast(err.message); }
};

document.getElementById("inviteMemberForm").onsubmit = async (e) => {
  e.preventDefault();
  if (!state.activeConversation) return;
  const inp = document.getElementById("inviteMemberInput");
  const username = inp.value.trim();
  if (!username) return;
  try {
    await api(`/api/chats/${state.activeConversation.id}/members`, { method: "POST", body: JSON.stringify({ username }) });
    inp.value = "";
    openChannelInfoPanel();
    showToast(`Added @${username}`);
  } catch (err) { showToast(err.message); }
};

document.getElementById("leaveChannelBtn").onclick = async () => {
  if (!state.activeConversation) return;
  try {
    await api(`/api/chats/${state.activeConversation.id}/leave`, { method: "POST" });
    closeEl("chatInfoPanel");
    navigate("/channels");
  } catch (err) { showToast(err.message); }
};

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

document.getElementById("authForm").onsubmit = async (e) => {
  e.preventDefault();
  const btn = document.getElementById("authSubmitBtn");
  btn.disabled = true;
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
    renderAuthSlots();
    connectWS();
    loadNotificationsCount();
    renderRoute(window.location.pathname);
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
  }
};

document.getElementById("postImageInput").onchange = async (e) => {
  const file = e.target.files?.[0];
  e.target.value = "";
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
  if (!content && !state.pendingPostImage) return showToast("Enter text or attach an image");
  const btn = document.getElementById("postSubmitBtn");
  btn.disabled = true;
  try {
    await api("/api/posts", {
      method: "POST",
      body: JSON.stringify({ content, image_url: state.pendingPostImage, game_tag: document.getElementById("postGameTag").value }),
    });
    document.getElementById("postForm").reset();
    state.pendingPostImage = "";
    document.getElementById("postImageStatus").textContent = "";
    closeEl("postSheet");
  } catch (err) { showToast(err.message); }
  finally { btn.disabled = false; }
};

document.getElementById("ncRoomForm").onsubmit = async (e) => {
  e.preventDefault();
  const btn = document.getElementById("ncRoomSubmitBtn");
  btn.disabled = true;
  try {
    const members = document.getElementById("roomMembersInput").value.split(",").map((s) => s.trim()).filter(Boolean);
    const res = await api("/api/chats", {
      method: "POST",
      body: JSON.stringify({
        title: document.getElementById("roomTitleInput").value.trim(),
        kind: document.getElementById("roomKindSelect").value,
        game_tag: document.getElementById("roomGameSelect").value,
        members,
      }),
    });
    document.getElementById("ncRoomForm").reset();
    closeEl("newChatSheet");
    navigate(`/channels/${res.conversation.id}`);
  } catch (err) { showToast(err.message); }
  finally { btn.disabled = false; }
};

document.getElementById("squadForm").onsubmit = async (e) => {
  e.preventDefault();
  const btn = document.getElementById("squadSubmitBtn");
  btn.disabled = true;
  try {
    const res = await api("/api/squads", {
      method: "POST",
      body: JSON.stringify({
        name: document.getElementById("squadName").value.trim(),
        game_tag: document.getElementById("squadGame").value,
        lobby_info: document.getElementById("squadLobby").value.trim(),
        max_members: Number(document.getElementById("squadMax").value || 25),
        description: document.getElementById("squadDesc").value.trim(),
      }),
    });
    document.getElementById("squadForm").reset();
    closeEl("squadSheet");
    navigate(`/squads/${res.squad.id}`);
  } catch (err) { showToast(err.message); }
  finally { btn.disabled = false; }
};

document.getElementById("liveForm").onsubmit = async (e) => {
  e.preventDefault();
  const btn = document.getElementById("liveSubmitBtn");
  btn.disabled = true;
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
    navigate(`/live/${res.stream.id}`);
  } catch (err) { showToast(err.message); }
  finally { btn.disabled = false; }
};

document.getElementById("threadInput").addEventListener("input", () => {
  if (!state.user || !state.activeConversation || !state.ws || state.ws.readyState !== WebSocket.OPEN) return;
  const now = Date.now();
  if (now - state.lastTypingSentAt > 1800) {
    state.lastTypingSentAt = now;
    state.ws.send(JSON.stringify({ type: "typing", conversation_id: state.activeConversation.id }));
  }
});

document.getElementById("threadForm").onsubmit = async (e) => {
  e.preventDefault();
  if (!requireAuth()) return;
  if (!state.activeConversation) return showToast("Pick a channel first");
  const inp = document.getElementById("threadInput");
  const content = inp.value.trim();
  if (!content) return;

  const cid = state.activeConversation.id;
  const replyObj = state.replyTo;
  const nonce = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  inp.value = "";
  state.replyTo = null;
  closeEl("replyPreviewBar");

  // Instant optimistic render
  const optimistic = {
    id: null,
    conversation_id: cid,
    content,
    image_url: "",
    reply_to: replyObj,
    client_nonce: nonce,
    created_at: new Date().toISOString(),
    author: { id: state.user.id, username: state.user.username, display_name: state.user.display_name, avatar_url: state.user.avatar_url },
  };
  const box = document.getElementById("threadMessages");
  const emptyHint = box.querySelector("#emptyMsgHint");
  if (emptyHint) emptyHint.remove();
  state.messages.push(optimistic);
  box.appendChild(buildMessageEl(optimistic, true));
  box.scrollTop = box.scrollHeight;

  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify({
      type: "send_message",
      conversation_id: cid,
      content,
      reply_to_id: replyObj ? replyObj.id : null,
      client_nonce: nonce,
    }));
  } else {
    try {
      const res = await api(`/api/chats/${cid}/messages`, {
        method: "POST",
        body: JSON.stringify({ content, reply_to_id: replyObj ? replyObj.id : null, client_nonce: nonce }),
      });
      appendOrReconcileMessage("threadMessages", state.messages, res.message);
    } catch (err) { showToast(err.message); }
  }
};

document.getElementById("chatImageInput").onchange = async (e) => {
  const file = e.target.files?.[0];
  e.target.value = "";
  if (!requireAuth() || !state.activeConversation || !file) return;
  try {
    const fd = new FormData();
    fd.append("file", file);
    const up = await api("/api/uploads", { method: "POST", body: fd });
    await api(`/api/chats/${state.activeConversation.id}/messages`, {
      method: "POST",
      body: JSON.stringify({ content: "", image_url: up.url }),
    });
  } catch (err) { showToast(err.message); }
};

document.getElementById("streamChatForm").onsubmit = async (e) => {
  e.preventDefault();
  if (!requireAuth() || !state.activeStream?.conversation_id) return;
  const inp = document.getElementById("streamChatInput");
  const content = inp.value.trim();
  if (!content) return;
  inp.value = "";
  try {
    await api(`/api/chats/${state.activeStream.conversation_id}/messages`, { method: "POST", body: JSON.stringify({ content }) });
  } catch (err) { showToast(err.message); }
};

window.addEventListener("popstate", () => renderRoute(window.location.pathname));

(async function boot() {
  if (state.token) {
    try {
      const data = await api("/api/auth/me");
      state.user = data.user;
    } catch (err) {
      if (!String(err.message).includes("waking")) {
        state.token = "";
        localStorage.removeItem("relay_arcade_token");
      }
    }
  }
  renderAuthSlots();
  connectWS();
  loadNotificationsCount();
  renderRoute(window.location.pathname || "/");
})();
