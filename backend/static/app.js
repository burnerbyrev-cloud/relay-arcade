const REACTIONS = ["👍", "❤️", "😂", "🔥", "🎮", "😮", "😢"];

const state = {
  token: localStorage.getItem("relay_arcade_token") || "",
  user: null,
  authMode: "login",
  route: "/",
  feedMode: "all",
  gameFilter: "All",
  squadGameFilter: "All",
  squadQuery: "",
  chatQuery: "",
  chatBox: "messages",
  activeConversation: null,
  activeChannelMembers: [],
  activeStream: null,
  hostStream: null,
  sharePostId: null,
  editPostId: null,
  editMsg: null,
  reportTarget: null,
  replyTo: null,
  pendingPostImage: "",
  posts: [],
  postCache: new Map(),
  postsOffset: 0,
  postsHasMore: false,
  profilePostsOffset: 0,
  profilePostsHasMore: false,
  profileUsername: "",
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
  connId: "",
  rtcConfig: null,
  rtcPeers: new Map(),
  localMedia: null,
  localPrimaryStream: null,
  localAudioCtx: null,
  liveMode: "screen",
  liveFacing: "user",
  liveMuted: false,
  thumbTimer: null,
  searchAbort: null,
  dmAbort: null,
  chatAbort: null,
  squadAbort: null,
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

function openEl(id) { document.getElementById(id)?.classList.remove("hidden"); }
function closeEl(id) { document.getElementById(id)?.classList.add("hidden"); }

function copyText(text, label = "Copied") {
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).then(() => showToast(label)).catch(() => showToast(text));
  } else {
    showToast(text);
  }
}

let topLoadDepth = 0;
function setTopLoading(active) {
  topLoadDepth = Math.max(0, topLoadDepth + (active ? 1 : -1));
  document.getElementById("topProgress")?.classList.toggle("hidden", topLoadDepth === 0);
}

function exactTime(iso) {
  if (!iso) return "";
  let raw = String(iso).trim().replace(" ", "T");
  if (!/[zZ]$|[+-]\d{2}:?\d{2}$/.test(raw)) raw += "Z";
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleString();
}

function skeletonPostsHTML(count = 3) {
  return Array.from({ length: count }, (_, i) => `
    <article class="post-card" aria-hidden="true">
      <div class="row between">
        <div class="row" style="flex:1">
          <div class="skel skel-avatar"></div>
          <div style="flex:1;max-width:190px;display:flex;flex-direction:column;gap:6px">
            <div class="skel skel-line" style="width:65%"></div>
            <div class="skel skel-line" style="width:45%;height:10px"></div>
          </div>
        </div>
        <div class="skel skel-chip" style="height:20px;width:58px;border-radius:4px"></div>
      </div>
      <div style="margin:12px 0;display:flex;flex-direction:column;gap:7px">
        <div class="skel skel-line" style="width:94%"></div>
        <div class="skel skel-line" style="width:72%"></div>
      </div>
      ${i === 0 ? `<div class="skel skel-media"></div>` : ""}
      <div class="row" style="margin-top:12px;gap:10px">
        <div class="skel skel-chip"></div>
        <div class="skel skel-chip"></div>
        <div class="skel skel-chip" style="width:46px"></div>
      </div>
    </article>`).join("");
}

function skeletonStreamsHTML(count = 4) {
  return Array.from({ length: count }, () => `
    <div class="stream-tile" aria-hidden="true">
      <div class="skel" style="height:112px;border-radius:0"></div>
      <div style="padding:10px;display:flex;flex-direction:column;gap:7px">
        <div class="skel skel-line" style="width:78%"></div>
        <div class="skel skel-line" style="width:48%;height:10px"></div>
      </div>
    </div>`).join("");
}

function skeletonSquadsHTML(count = 3) {
  return Array.from({ length: count }, () => `
    <div class="card" aria-hidden="true">
      <div class="row between" style="margin-bottom:10px">
        <div style="flex:1;display:flex;flex-direction:column;gap:6px">
          <div class="skel skel-line" style="width:52%"></div>
          <div class="skel skel-line" style="width:36%;height:10px"></div>
        </div>
        <div class="skel" style="height:20px;width:62px;border-radius:4px"></div>
      </div>
      <div class="skel skel-line" style="width:86%;margin-bottom:12px"></div>
      <div class="row"><div class="skel skel-chip" style="height:32px;width:76px;border-radius:8px"></div><div class="skel skel-chip" style="height:32px;width:76px;border-radius:8px"></div></div>
    </div>`).join("");
}

function skeletonChatsHTML(count = 5) {
  return Array.from({ length: count }, () => `
    <div class="chat-item" aria-hidden="true">
      <div class="skel skel-avatar"></div>
      <div class="chat-item-body" style="display:flex;flex-direction:column;gap:7px">
        <div class="skel skel-line" style="width:48%"></div>
        <div class="skel skel-line" style="width:76%;height:10px"></div>
      </div>
    </div>`).join("");
}

function skeletonMessagesHTML() {
  return [false, true, false, false, true].map((me, i) => `
    <div class="skel-msg-row ${me ? "me" : ""}" aria-hidden="true">
      ${!me ? `<div class="skel skel-avatar" style="width:32px;height:32px"></div>` : ""}
      <div class="skel skel-bubble" style="width:${140 + (i % 3) * 55}px;height:${38 + (i % 2) * 16}px"></div>
    </div>`).join("");
}

function skeletonProfileHTML() {
  return `
    <div class="profile-banner" aria-hidden="true"></div>
    <div style="padding:0 16px 14px" aria-hidden="true">
      <div class="row between" style="margin-top:-36px;margin-bottom:12px;align-items:flex-end">
        <div class="skel skel-avatar-lg"></div>
        <div class="row"><div class="skel" style="height:32px;width:82px;border-radius:8px"></div></div>
      </div>
      <div class="skel skel-line" style="width:42%;height:16px;margin-bottom:8px"></div>
      <div class="skel skel-line" style="width:30%;margin-bottom:12px"></div>
      <div class="skel skel-line" style="width:85%;margin-bottom:8px"></div>
      <div class="skel skel-line" style="width:60%;margin-bottom:14px"></div>
    </div>
    <div class="feed-list">${skeletonPostsHTML(2)}</div>`;
}

async function api(path, opts = {}, retries = 2) {
  setTopLoading(true);
  try {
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
  } finally {
    setTopLoading(false);
  }
}

function requireAuth(fn) {
  if (!state.user) {
    openEl("authSheet");
    return false;
  }
  if (fn) fn();
  return true;
}

function cachePosts(list) {
  list.forEach((p) => { if (p && p.id) state.postCache.set(p.id, p); });
}

/* --- SPA URL Router (/channels/:id, /u/:username, /post/:id, /squads/:id, /live/:id, /games/:tag) --- */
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
  ["pageHome", "pageLive", "pageSquads", "pageSquadDetail", "pagePostDetail", "pageProfile", "pageGameHub", "pageBookmarks", "pageSearch", "pageNotifications", "pageStreamDetail"].forEach((id) => {
    document.getElementById(id).classList.add("hidden");
  });
}

function setActiveNav(basePath) {
  document.querySelectorAll(".side-link[data-route]").forEach((el) => el.classList.toggle("active", el.dataset.route === basePath));
  document.querySelectorAll(".nav-tab[data-route]").forEach((el) => el.classList.toggle("active", el.dataset.route === basePath));
}

function updateHostBanner() {
  const banner = document.getElementById("liveHostBanner");
  const onStreamPage = state.hostStream && state.route === `/live/${state.hostStream.id}`;
  if (state.hostStream && !onStreamPage) {
    document.getElementById("liveHostBannerTitle").textContent = state.hostStream.title;
    banner.classList.remove("hidden");
  } else {
    banner.classList.add("hidden");
  }
}

async function renderRoute(path) {
  const prevStream = state.activeStream;
  state.route = path;
  const parts = path.split("/").filter(Boolean);
  const root = parts[0] || "";
  const arg = parts[1] ? decodeURIComponent(parts[1]) : "";

  closeEl("chatInfoPanel");
  const isChannels = root === "channels";
  const isStreamDetail = root === "live" && Boolean(arg);

  if (!isChannels) state.activeConversation = null;
  if (!isStreamDetail && prevStream) {
    if (!state.hostStream || prevStream.id !== state.hostStream.id) {
      leaveStreamViewer(prevStream.id);
    }
    state.activeStream = null;
    state.streamMessages = [];
  }

  const wrap = document.getElementById("viewFeedWrap");
  wrap.classList.toggle("hidden", isChannels);
  const showRail = !isChannels && !isStreamDetail && (!root || ["following", "live", "squads", "bookmarks"].includes(root));
  wrap.classList.toggle("with-rail", showRail);
  document.getElementById("pageChannels").classList.toggle("hidden", !isChannels);
  document.getElementById("mainScroll").classList.toggle("chat-mode", isChannels || isStreamDetail);
  document.getElementById("appBarExtraActions").innerHTML = "";
  document.getElementById("appBarBackBtn").classList.add("hidden");
  document.getElementById("appRoot").classList.remove("hide-bnav");

  updateHostBanner();

  if (isChannels) {
    setActiveNav("/channels");
    document.getElementById("appBarTitle").textContent = "Channels";
    await loadChats(state.chatQuery);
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
  } else if (isStreamDetail) {
    setActiveNav("/live");
    document.getElementById("appBarBackBtn").classList.remove("hidden");
    document.getElementById("appRoot").classList.add("hide-bnav");
    openEl("pageStreamDetail");
    await openStreamDetail(Number(arg));
    updateHostBanner();
  } else if (root === "live") {
    setActiveNav("/live");
    document.getElementById("appBarTitle").textContent = "Live";
    openEl("pageLive");
    loadStreams();
    loadRightRail();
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
    loadRightRail();
  } else if (root === "games" && arg) {
    setActiveNav("/");
    document.getElementById("appBarBackBtn").classList.remove("hidden");
    openEl("pageGameHub");
    await loadGameHub(arg);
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
    loadRightRail();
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

/* --- Render Helpers & Unified Post Sync Across All Views --- */
function streamTileHTML(s) {
  const thumbStyle = s.thumbnail_url ? `style="background-image:url('${esc(s.thumbnail_url)}')"` : "";
  const vtxt = s.viewer_count ? ` · ${s.viewer_count} watching` : "";
  return `
    <div class="stream-tile" data-nav="/live/${s.id}">
      <div class="stream-cover" ${thumbStyle}>
        <div class="row between"><span class="live-tag">LIVE</span><span class="game-tag" data-nav="/games/${encodeURIComponent(s.game_tag)}">${esc(s.game_tag)}</span></div>
        <div class="row">${avatarEl(s.host, "avatar-sm", false)}<span style="font-weight:600;font-size:0.84rem">${esc(s.host.display_name)}</span></div>
      </div>
      <div style="padding:10px">
        <div style="font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(s.title)}</div>
        <div class="muted">@${esc(s.host.username)}${vtxt}</div>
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
    grid.innerHTML = `<div class="card" style="grid-column:1/-1"><strong>No live broadcasts right now</strong><div class="muted" style="margin:6px 0 10px">Capture your screen, camera, or voice stage to go live.</div><button class="btn btn-sm" id="emptyGoLiveBtn" type="button">Go Live</button></div>`;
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
            <div class="muted" style="cursor:pointer" data-nav="/post/${p.id}" title="${esc(exactTime(p.created_at))}">@${esc(p.author.username)} · ${esc(relTime(p.created_at))}${p.edited_at ? " · edited" : ""}</div>
          </div>
        </div>
        <span class="game-tag" style="cursor:pointer" data-nav="/games/${encodeURIComponent(p.game_tag)}">${esc(p.game_tag)}</span>
      </div>
      ${p.content ? `<div class="post-text">${esc(p.content)}</div>` : ""}
      ${p.image_url ? `<img class="post-media" loading="lazy" src="${esc(p.image_url)}" alt="" data-action="open-image" data-url="${esc(p.image_url)}" />` : ""}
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
        <div class="row" style="gap:6px">
          ${isOwner ? `
            <button class="btn btn-sm btn-secondary" type="button" data-action="edit-post" data-id="${p.id}">Edit</button>
            <button class="btn btn-sm btn-danger" type="button" data-action="delete-post" data-id="${p.id}">Delete</button>
          ` : `<button class="btn btn-sm btn-secondary" type="button" data-action="report-target" data-type="post" data-id="${p.id}">Report</button>`}
        </div>
      </div>
      ${commentsHTML}
    </article>`;
}

function updatePostLikeInDom(postId, likeCount, likedByMe) {
  const p = state.postCache.get(postId);
  if (p) {
    p.like_count = likeCount;
    if (typeof likedByMe === "boolean") p.liked_by_me = likedByMe;
  }
  document.querySelectorAll(`article.post-card[data-post-id="${postId}"] [data-action="like-post"]`).forEach((btn) => {
    const sp = btn.querySelector("span");
    const svg = btn.querySelector("svg");
    if (sp) sp.textContent = String(likeCount);
    if (typeof likedByMe === "boolean") {
      btn.classList.toggle("active", likedByMe);
      if (svg) svg.setAttribute("fill", likedByMe ? "currentColor" : "none");
    }
  });
}

function syncPostInDom(post) {
  if (!post || !post.id) return;
  state.postCache.set(post.id, post);
  const idx = state.posts.findIndex((x) => x.id === post.id);
  if (idx !== -1) state.posts[idx] = post;

  document.querySelectorAll(`article.post-card[data-post-id="${post.id}"]`).forEach((card) => {
    const draftInp = card.querySelector('input[name="comment"]');
    const draftVal = draftInp ? draftInp.value : "";
    const hadFocus = draftInp && document.activeElement === draftInp;

    const tmp = document.createElement("div");
    tmp.innerHTML = renderPostHTML(post).trim();
    const fresh = tmp.firstElementChild;
    card.replaceWith(fresh);
    if (draftVal) {
      const nextInp = fresh.querySelector('input[name="comment"]');
      if (nextInp) {
        nextInp.value = draftVal;
        if (hadFocus) nextInp.focus();
      }
    }
  });
}

function removePostInDom(postId) {
  state.postCache.delete(postId);
  state.posts = state.posts.filter((p) => p.id !== postId);
  delete state.openComments[postId];
  document.querySelectorAll(`article.post-card[data-post-id="${postId}"]`).forEach((el) => el.remove());
  renderHomeEmptyCheck();
}

function renderHomeEmptyCheck() {
  const feedBox = document.getElementById("feedList");
  if (!document.getElementById("pageHome").classList.contains("hidden") && !state.posts.length) {
    feedBox.innerHTML = state.feedMode === "following"
      ? `<div class="card" style="margin:12px 14px;text-align:center"><strong>Your Following feed is empty</strong><div class="muted" style="margin:6px 0 12px">Follow players to see their posts here.</div><div class="row" style="justify-content:center"><button class="btn btn-sm" data-nav="/" type="button">For You</button><button class="btn btn-sm btn-secondary" data-nav="/search" type="button">Find Gamers</button></div></div>`
      : `<div class="card" style="margin:12px 14px;text-align:center"><strong>No posts yet</strong><div class="muted" style="margin:6px 0 12px">Be the first to share a post or screenshot.</div><button class="btn btn-sm" id="emptyPostBtn" type="button">Create Post</button></div>`;
  }
}

function renderActivePostContainers() {
  const feedBox = document.getElementById("feedList");
  if (!document.getElementById("pageHome").classList.contains("hidden")) {
    if (!state.posts.length) renderHomeEmptyCheck();
    else feedBox.innerHTML = state.posts.map(renderPostHTML).join("");
    document.getElementById("feedLoadMoreWrap").classList.toggle("hidden", !state.postsHasMore);
  }
}

async function loadRightRail() {
  const rl = document.getElementById("rightLiveList");
  const rs = document.getElementById("rightSquadList");
  if (!rl.textContent.trim()) rl.innerHTML = `<div class="skel skel-line" style="width:85%;margin-bottom:8px"></div><div class="skel skel-line" style="width:65%"></div>`;
  if (!rs.textContent.trim()) rs.innerHTML = `<div class="skel skel-line" style="width:80%;margin-bottom:8px"></div><div class="skel skel-line" style="width:60%"></div>`;
  try {
    const [stRes, sqRes] = await Promise.all([api("/api/streams"), api("/api/squads")]);
    rl.innerHTML = stRes.streams.length
      ? stRes.streams.slice(0, 4).map((s) => `<div style="padding:6px 0;cursor:pointer;border-bottom:1px solid var(--border)" data-nav="/live/${s.id}"><strong>${esc(s.title)}</strong><div class="muted">@${esc(s.host.username)} · ${esc(s.game_tag)}</div></div>`).join("")
      : `<div class="muted">No streams live right now.</div>`;

    rs.innerHTML = sqRes.squads.length
      ? sqRes.squads.slice(0, 4).map((s) => `<div style="padding:6px 0;cursor:pointer;border-bottom:1px solid var(--border)" data-nav="/squads/${s.id}"><strong>${esc(s.name)}</strong><div class="muted">${s.member_count}/${s.max_members} members · ${esc(s.game_tag)}</div></div>`).join("")
      : `<div class="muted">No squads created yet.</div>`;
  } catch {
    rl.innerHTML = `<div class="muted">Unable to load streams.</div>`;
    rs.innerHTML = `<div class="muted">Unable to load squads.</div>`;
  }
}

/* --- Channels / Messenger UI (Reactions, Pins, Edit, Rename, Kick) --- */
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
    box.innerHTML = state.chatQuery
      ? `<div style="padding:20px 14px" class="muted">No matching channels.</div>`
      : (state.chatBox === "messages"
          ? `<div style="padding:20px 14px"><div class="subtext" style="margin-bottom:10px">No DMs or squad channels yet.</div><div class="row"><button class="btn btn-sm" id="emptyNewDmBtn" type="button">Start DM</button><button class="btn btn-sm btn-secondary" data-nav="/squads" type="button">Squads</button></div></div>`
          : `<div style="padding:20px 14px"><div class="subtext" style="margin-bottom:10px">No public channels created yet.</div><button class="btn btn-sm" id="emptyNewPubBtn" type="button">Create Public Channel</button></div>`);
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

function renderReactionsHTML(m) {
  const list = m.reactions || [];
  if (!list.length) return "";
  return `<div class="msg-reactions">${list.map((r) => `<button type="button" class="react-pill ${r.reacted_by_me ? "active" : ""}" data-action="react-msg" data-id="${m.id}" data-emoji="${esc(r.emoji)}">${esc(r.emoji)} ${r.count}</button>`).join("")}</div>`;
}

function renderPinnedBanner(conv) {
  const ban = document.getElementById("pinnedMsgBanner");
  if (!conv?.pinned_message) {
    ban.classList.add("hidden");
    return;
  }
  document.getElementById("pinnedMsgText").textContent = `@${conv.pinned_message.username}: ${conv.pinned_message.content}`;
  const canUnpin = state.user && (conv.kind !== "public" || conv.created_by === state.user.id);
  document.getElementById("unpinMsgBtn").classList.toggle("hidden", !canUnpin);
  ban.classList.remove("hidden");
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
  const inMainChannel = state.activeConversation && state.activeConversation.id === m.conversation_id;
  const canPin = inMainChannel && state.user && (state.activeConversation.kind !== "public" || state.activeConversation.created_by === state.user.id);
  const actionsHTML = m.id
    ? `<div class="msg-actions">
         <span title="${esc(exactTime(m.created_at))}">${esc(timeTxt)}${m.edited_at ? " (edited)" : ""}</span>
         <button type="button" data-action="reply-msg" data-id="${m.id}" data-user="${esc(m.author.username)}" data-text="${esc(m.content || "[Image]")}">Reply</button>
         <button type="button" data-action="toggle-react-picker" data-id="${m.id}">React</button>
         ${canPin ? `<button type="button" data-action="pin-msg" data-id="${m.id}">Pin</button>` : ""}
         ${isMe && m.content ? `<button type="button" data-action="edit-msg" data-id="${m.id}">Edit</button>` : ""}
         ${isMe ? `<button type="button" data-action="delete-msg" data-id="${m.id}">Delete</button>` : ""}
       </div>
       <div class="react-picker hidden" data-react-picker="${m.id}">
         ${REACTIONS.map((em) => `<button type="button" data-action="react-msg" data-id="${m.id}" data-emoji="${em}">${em}</button>`).join("")}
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
      ${renderReactionsHTML(m)}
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
    if (containerId === "threadMessages") closeEl("jumpLatestBtn");
  } else if (containerId === "threadMessages") {
    openEl("jumpLatestBtn");
  }
}

async function openChatConversation(conversationId, pushUrl = true) {
  if (pushUrl) {
    navigate(`/channels/${conversationId}`);
    return;
  }
  document.getElementById("pageChannels").classList.add("in-thread");
  if (window.innerWidth < 900) document.getElementById("appRoot").classList.add("hide-bnav");
  document.getElementById("threadMessages").innerHTML = skeletonMessagesHTML();
  try {
    const data = await api(`/api/chats/${conversationId}/messages`);
    state.activeConversation = data.conversation;
    state.messages = data.messages;
    state.messagesHasMore = data.has_more;
    state.replyTo = null;
    closeEl("replyPreviewBar");
    renderPinnedBanner(data.conversation);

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
    document.getElementById("pageChannels").classList.remove("in-thread");
    document.getElementById("appRoot").classList.remove("hide-bnav");
    document.getElementById("threadMessages").innerHTML = `<div class="card" style="margin:14px">${esc(err.message)}</div>`;
    showToast(err.message);
  }
}

async function openChannelInfoPanel() {
  if (!state.activeConversation) return;
  try {
    const data = await api(`/api/chats/${state.activeConversation.id}`);
    state.activeChannelMembers = data.members;
    const conv = data.conversation;
    const isCreator = state.user && conv.created_by === state.user.id;
    document.getElementById("renameChannelForm").classList.toggle("hidden", !isCreator || conv.kind === "dm");
    document.getElementById("renameChannelInput").value = conv.title;
    document.getElementById("channelInviteWrap").classList.toggle("hidden", conv.kind === "dm");
    document.getElementById("leaveChannelWrap").classList.toggle("hidden", conv.kind === "dm" || conv.kind === "public");
    document.getElementById("channelMembersList").innerHTML = data.members.length
      ? data.members.map((m) => `
          <div class="chat-item" style="padding:8px 4px">
            <div style="position:relative" data-nav="/u/${esc(m.username)}">${avatarEl(m, "avatar-sm", false)}${state.onlineIds.has(m.id) ? `<span class="online-dot"></span>` : ""}</div>
            <div class="chat-item-body" data-nav="/u/${esc(m.username)}"><strong>${esc(m.display_name)}</strong><div class="muted">@${esc(m.username)}</div></div>
            ${isCreator && state.user && m.id !== state.user.id ? `<button class="btn btn-sm btn-danger" type="button" data-action="kick-member" data-id="${m.id}">Kick</button>` : ""}
          </div>`).join("")
      : `<div class="muted">Public channel</div>`;
    openEl("chatInfoPanel");
  } catch (err) {
    showToast(err.message);
  }
}

/* --- Page Loaders --- */
async function loadFeed(reset = true) {
  if (reset) {
    state.postsOffset = 0;
    state.posts = [];
    document.getElementById("feedLoadMoreWrap").classList.add("hidden");
    document.getElementById("feedList").innerHTML = skeletonPostsHTML(3);
  }
  try {
    const qs = new URLSearchParams({ feed: state.feedMode, limit: "25", offset: String(state.postsOffset) });
    if (state.gameFilter !== "All") qs.set("game", state.gameFilter);
    const data = await api(`/api/posts?${qs.toString()}`);
    cachePosts(data.posts);
    if (reset) state.posts = data.posts;
    else state.posts.push(...data.posts);
    state.postsOffset += data.posts.length;
    state.postsHasMore = data.posts.length === 25;
    renderActivePostContainers();
  } catch (err) {
    if (reset) {
      document.getElementById("feedList").innerHTML = `<div class="card" style="margin:12px 14px"><strong>Unable to load posts</strong><div class="muted" style="margin:6px 0 10px">${esc(err.message)}</div><button class="btn btn-sm" id="feedRetryBtn" type="button">Retry</button></div>`;
    }
    showToast(err.message);
  }
}

async function loadStreams() {
  const grid = document.getElementById("liveStreamsGrid");
  if (!state.streams.length && !document.getElementById("pageLive").classList.contains("hidden")) {
    grid.innerHTML = skeletonStreamsHTML(4);
  }
  try {
    const data = await api("/api/streams");
    state.streams = data.streams;
    renderStreams();
  } catch {
    if (!state.streams.length) {
      grid.innerHTML = `<div class="card" style="grid-column:1/-1">Unable to load live streams.</div>`;
    }
  }
}

async function loadSquads() {
  if (state.squadAbort) state.squadAbort.abort();
  state.squadAbort = new AbortController();
  document.getElementById("squadsList").innerHTML = skeletonSquadsHTML(3);
  try {
    const qs = new URLSearchParams();
    if (state.squadGameFilter !== "All") qs.set("game", state.squadGameFilter);
    if (state.squadQuery) qs.set("q", state.squadQuery);
    const qstr = qs.toString();
    const data = await api(`/api/squads${qstr ? `?${qstr}` : ""}`, { signal: state.squadAbort.signal });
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
              <span class="game-tag" style="cursor:pointer" data-nav="/games/${encodeURIComponent(s.game_tag)}">${esc(s.game_tag)}</span>
            </div>
            <div class="subtext" style="margin-bottom:10px">${esc(s.description || "Gaming squad")}</div>
            <div class="row">
              <button class="btn btn-sm ${s.joined_by_me ? "btn-secondary" : ""}" type="button" data-action="join-squad" data-id="${s.id}">${s.joined_by_me ? "Joined" : "Join"}</button>
              <button class="btn btn-sm btn-secondary" type="button" data-nav="/squads/${s.id}">Details</button>
              ${s.joined_by_me && s.conversation_id ? `<button class="btn btn-sm btn-outline" type="button" data-nav="/channels/${s.conversation_id}">Open Channel</button>` : ""}
            </div>
          </div>`).join("")
      : `<div class="card"><strong>No matching squads</strong><div class="muted" style="margin:6px 0 10px">Create a squad to group up and open a dedicated channel.</div><button class="btn btn-sm" id="emptySquadBtn" type="button">Create Squad</button></div>`;
  } catch (err) {
    if (err.name !== "AbortError") showToast(err.message);
  }
}

async function loadSquadDetail(squadId) {
  document.getElementById("pageSquadDetail").innerHTML = skeletonSquadsHTML(2);
  try {
    const data = await api(`/api/squads/${squadId}`);
    const s = data.squad;
    const isOwner = state.user && state.user.id === s.owner_id;
    document.getElementById("appBarTitle").textContent = s.name;
    document.getElementById("appBarExtraActions").innerHTML = `<button class="btn btn-sm btn-secondary" data-action="copy-url" type="button">Invite</button>`;
    document.getElementById("pageSquadDetail").innerHTML = `
      <div class="card" style="margin-bottom:12px">
        <div class="row between" style="margin-bottom:8px">
          <h2 style="margin:0;font-size:1.2rem">${esc(s.name)}</h2>
          <span class="game-tag" style="cursor:pointer" data-nav="/games/${encodeURIComponent(s.game_tag)}">${esc(s.game_tag)}</span>
        </div>
        <div class="muted" style="margin-bottom:8px">Host @${esc(s.owner.username)} · ${s.member_count}/${s.max_members} members</div>
        <p class="subtext" style="margin:0 0 10px">${esc(s.description || "No description.")}</p>
        ${s.lobby_info ? `
          <div class="card row between" style="background:var(--bg);margin-bottom:10px;padding:10px">
            <div style="min-width:0"><strong>Lobby / Server:</strong> <span class="subtext">${esc(s.lobby_info)}</span></div>
            <button class="btn btn-sm btn-secondary" type="button" data-action="copy-lobby" data-text="${esc(s.lobby_info)}">Copy</button>
          </div>` : ""}
        <div class="row" style="flex-wrap:wrap">
          ${!isOwner ? `<button class="btn btn-sm ${s.joined_by_me ? "btn-secondary" : ""}" type="button" data-action="join-squad" data-id="${s.id}">${s.joined_by_me ? "Leave Squad" : "Join Squad"}</button>` : ""}
          ${s.joined_by_me && s.conversation_id ? `<button class="btn btn-sm btn-blue" type="button" data-nav="/channels/${s.conversation_id}">Open Squad Channel</button>` : ""}
          ${isOwner ? `<button class="btn btn-sm btn-danger" type="button" data-action="delete-squad" data-id="${s.id}">Delete Squad</button>` : ""}
        </div>
      </div>
      ${isOwner ? `
        <form id="editSquadForm" class="card" data-squad-id="${s.id}" style="margin-bottom:12px">
          <strong style="font-size:0.86rem">Squad Settings</strong>
          <input id="editSquadLobby" class="field" type="text" maxlength="120" value="${esc(s.lobby_info)}" placeholder="Server IP / Lobby code" style="margin:8px 0" />
          <textarea id="editSquadDesc" class="field" maxlength="200" placeholder="Description..." style="margin-bottom:10px">${esc(s.description)}</textarea>
          <button class="btn btn-sm btn-full" type="submit">Save Squad Settings</button>
        </form>` : ""}
      <div class="card">
        <strong style="display:block;margin-bottom:8px">Members (${data.members.length})</strong>
        ${data.members.map((m) => `<div class="chat-item" style="padding:8px 0" data-nav="/u/${esc(m.username)}">${avatarEl(m, "avatar-sm", false)}<div><strong>${esc(m.display_name)}</strong><div class="muted">@${esc(m.username)}</div></div></div>`).join("")}
      </div>`;
  } catch (err) {
    document.getElementById("pageSquadDetail").innerHTML = `<div class="card">${esc(err.message)}</div>`;
  }
}

async function loadPostDetail(postId) {
  document.getElementById("pagePostDetail").innerHTML = `<div class="feed-list">${skeletonPostsHTML(1)}</div>`;
  try {
    const [pRes, cRes] = await Promise.all([api(`/api/posts/${postId}`), api(`/api/posts/${postId}/comments`)]);
    state.openComments[postId] = cRes.comments;
    cachePosts([pRes.post]);
    document.getElementById("appBarTitle").textContent = "Post";
    document.getElementById("pagePostDetail").innerHTML = `<div class="feed-list">${renderPostHTML(pRes.post)}</div>`;
  } catch (err) {
    document.getElementById("pagePostDetail").innerHTML = `<div class="card" style="margin:14px">${esc(err.message)}</div>`;
  }
}

async function loadProfilePage(username, appendPosts = false) {
  try {
    if (!appendPosts) {
      state.profileUsername = username;
      state.profilePostsOffset = 0;
      document.getElementById("pageProfile").innerHTML = skeletonProfileHTML();
    }
    const offset = state.profilePostsOffset;
    const reqs = [api(`/api/users/${encodeURIComponent(username)}/posts?limit=20&offset=${offset}`)];
    if (!appendPosts) reqs.unshift(api(`/api/users/${encodeURIComponent(username)}`));
    const results = await Promise.all(reqs);
    const postsRes = appendPosts ? results[0] : results[1];
    cachePosts(postsRes.posts);
    state.profilePostsOffset += postsRes.posts.length;
    state.profilePostsHasMore = postsRes.posts.length === 20;

    if (appendPosts) {
      const feed = document.getElementById("profilePostsFeed");
      if (feed) feed.insertAdjacentHTML("beforeend", postsRes.posts.map(renderPostHTML).join(""));
      const wrap = document.getElementById("profileLoadMoreWrap");
      if (wrap) wrap.classList.toggle("hidden", !state.profilePostsHasMore);
      return;
    }

    const { profile } = results[0];
    const isMe = state.user && state.user.id === profile.id;
    document.getElementById("appBarTitle").textContent = `@${profile.username}`;
    document.getElementById("appBarExtraActions").innerHTML = `<button class="btn btn-sm btn-secondary" data-action="copy-url" type="button">Share</button>`;
    document.getElementById("pageProfile").innerHTML = `
      <div class="profile-banner"></div>
      <div style="padding:0 16px 14px">
        <div class="row between" style="margin-top:-36px;margin-bottom:10px;align-items:flex-end">
          ${avatarEl(profile, "avatar-lg", false)}
          <div class="row" style="flex-wrap:wrap">
            ${!isMe ? `
              <button id="profFollowBtn" class="btn btn-sm ${profile.is_following ? "btn-secondary" : ""}" type="button" data-action="follow-user" data-username="${esc(profile.username)}">${profile.is_following ? "Following" : "Follow"}</button>
              <button class="btn btn-sm btn-blue" type="button" data-action="dm-user" data-username="${esc(profile.username)}">Message</button>
              <button class="btn btn-sm btn-danger" type="button" data-action="block-user" data-username="${esc(profile.username)}">${profile.is_blocked ? "Unblock" : "Block"}</button>
              <button class="btn btn-sm btn-secondary" type="button" data-action="report-target" data-type="user" data-id="${profile.id}">Report</button>
            ` : `
              <label class="btn btn-sm btn-secondary" style="margin:0"><input id="avatarFileInput" type="file" accept="image/*" class="hidden" /><span>Change Avatar</span></label>
              <button id="profLogoutBtn" class="btn btn-sm btn-danger mobile-only" type="button">Log Out</button>
            `}
          </div>
        </div>
        <h2 style="margin:0;font-size:1.2rem">${esc(profile.display_name)}</h2>
        <div class="muted" style="margin-bottom:8px">@${esc(profile.username)} · Level ${profile.level}</div>
        ${profile.status_text ? `<div style="margin-bottom:8px"><span class="status-pill">${esc(profile.status_text)}</span></div>` : ""}
        <div class="xp-bar" style="margin-bottom:10px"><div class="xp-bar-fill" style="width:${profile.xp_progress}%"></div></div>
        <p class="subtext" style="margin:0 0 10px">${esc(profile.bio || "No bio yet.")}</p>
        ${profile.favorite_games ? `<div class="muted" style="margin-bottom:10px">Games: ${esc(profile.favorite_games)}</div>` : ""}
        <div class="row" style="gap:16px;margin-bottom:14px">
          <span><strong>${profile.posts_count}</strong> <span class="muted">Posts</span></span>
          <span style="cursor:pointer" data-action="show-follows" data-kind="followers" data-username="${esc(profile.username)}"><strong id="profFollowerCount">${profile.followers_count}</strong> <span class="muted">Followers</span></span>
          <span style="cursor:pointer" data-action="show-follows" data-kind="following" data-username="${esc(profile.username)}"><strong>${profile.following_count}</strong> <span class="muted">Following</span></span>
        </div>
        ${isMe ? `
          <form id="editProfileForm" class="card" style="margin-bottom:14px">
            <strong style="font-size:0.86rem">Edit Profile</strong>
            <input id="editDisplayName" class="field" type="text" value="${esc(profile.display_name)}" placeholder="Display name" style="margin:8px 0" />
            <input id="editStatusText" class="field" type="text" maxlength="64" value="${esc(profile.status_text || "")}" placeholder="Playing / LFG status (e.g. Valorant · LFG)" style="margin-bottom:8px" />
            <input id="editBio" class="field" type="text" value="${esc(profile.bio)}" placeholder="Bio" style="margin-bottom:8px" />
            <input id="editGames" class="field" type="text" value="${esc(profile.favorite_games)}" placeholder="Games & In-Game IDs" style="margin-bottom:10px" />
            <button id="editProfileSubmitBtn" class="btn btn-sm btn-full" type="submit">Save Changes</button>
          </form>` : ""}
        <div id="profileFollowList" class="hidden card" style="margin-bottom:14px"></div>
        <strong style="display:block;margin-bottom:6px">Posts</strong>
      </div>
      <div id="profilePostsFeed" class="feed-list">${postsRes.posts.length ? postsRes.posts.map(renderPostHTML).join("") : `<div style="padding:0 16px" class="muted">No posts yet.</div>`}</div>
      <div id="profileLoadMoreWrap" class="${state.profilePostsHasMore ? "" : "hidden"}" style="padding:0 14px 16px">
        <button id="profileLoadMoreBtn" class="btn btn-secondary btn-full" type="button">Load more posts</button>
      </div>`;
  } catch (err) {
    document.getElementById("pageProfile").innerHTML = `<div class="card" style="margin:14px">${esc(err.message)}</div>`;
  }
}

async function loadGameHub(tag) {
  document.getElementById("appBarTitle").textContent = `${tag} Hub`;
  const box = document.getElementById("pageGameHub");
  box.innerHTML = `<div style="padding:14px;display:flex;flex-direction:column;gap:14px">${skeletonSquadsHTML(1)}<div class="streams-grid" style="padding:0">${skeletonStreamsHTML(2)}</div>${skeletonPostsHTML(2)}</div>`;
  try {
    const enc = encodeURIComponent(tag);
    const [stRes, sqRes, pRes, cRes] = await Promise.all([
      api(`/api/streams?game=${enc}`),
      api(`/api/squads?game=${enc}`),
      api(`/api/posts?game=${enc}&limit=25`),
      api("/api/chats"),
    ]);
    cachePosts(pRes.posts);
    const rooms = (cRes.public_rooms || []).filter((r) => (r.game_tag || "").toLowerCase() === tag.toLowerCase());
    box.innerHTML = `
      <div style="padding:14px;display:flex;flex-direction:column;gap:14px">
        <div class="card row between">
          <div><h2 style="margin:0;font-size:1.2rem">${esc(tag)}</h2><div class="muted">${stRes.streams.length} live · ${sqRes.squads.length} squads · ${rooms.length} rooms</div></div>
          <button class="btn btn-sm" id="hubGoLiveBtn" type="button">Go Live</button>
        </div>
        ${stRes.streams.length ? `<div><strong style="display:block;margin-bottom:8px">Live Streams</strong><div class="streams-grid" style="padding:0">${stRes.streams.map(streamTileHTML).join("")}</div></div>` : ""}
        ${sqRes.squads.length ? `<div><strong style="display:block;margin-bottom:8px">Squads</strong>${sqRes.squads.map((s) => `<div class="card" style="margin-bottom:8px;cursor:pointer" data-nav="/squads/${s.id}"><strong>${esc(s.name)}</strong><div class="muted">${s.member_count}/${s.max_members} members</div></div>`).join("")}</div>` : ""}
        ${rooms.length ? `<div><strong style="display:block;margin-bottom:8px">Public Channels</strong>${rooms.map((r) => `<div class="card" style="margin-bottom:8px;cursor:pointer" data-nav="/channels/${r.id}"><strong>${esc(r.title)}</strong></div>`).join("")}</div>` : ""}
        <div><strong style="display:block;margin-bottom:8px">Posts</strong><div class="feed-list" style="padding:0">${pRes.posts.length ? pRes.posts.map(renderPostHTML).join("") : `<div class="muted">No posts tagged ${esc(tag)} yet.</div>`}</div></div>
      </div>`;
  } catch (err) {
    box.innerHTML = `<div class="card" style="margin:14px">${esc(err.message)}</div>`;
  }
}

async function loadBookmarks() {
  if (!state.user) {
    document.getElementById("bookmarksList").innerHTML = `<div class="card" style="margin:14px">Sign in to view saved posts.</div>`;
    return;
  }
  document.getElementById("bookmarksList").innerHTML = skeletonPostsHTML(2);
  try {
    const data = await api("/api/bookmarks");
    cachePosts(data.posts);
    document.getElementById("bookmarksList").innerHTML = data.posts.length
      ? data.posts.map(renderPostHTML).join("")
      : `<div class="card" style="margin:14px">No saved posts yet.</div>`;
  } catch (err) {
    showToast(err.message);
  }
}

async function runSearch(q) {
  if (state.searchAbort) state.searchAbort.abort();
  state.searchAbort = new AbortController();
  document.getElementById("searchResults").innerHTML = skeletonChatsHTML(4);
  try {
    const res = await api(`/api/search?q=${encodeURIComponent(q)}`, { signal: state.searchAbort.signal });
    cachePosts(res.posts);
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
  document.getElementById("notifList").innerHTML = skeletonChatsHTML(4);
  try {
    const data = await api("/api/notifications");
    document.getElementById("notifList").innerHTML = data.notifications.length
      ? data.notifications.map((n) => {
          const link = n.kind === "dm" ? `/channels/${n.ref_id}` : (n.kind === "follow" ? (n.actor_username ? `/u/${encodeURIComponent(n.actor_username)}` : "") : `/post/${n.ref_id}`);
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

async function loadChats(q = "") {
  if (state.chatAbort) state.chatAbort.abort();
  state.chatAbort = new AbortController();
  if (state.route.startsWith("/channels") && !state.inbox.length && !state.publicRooms.length) {
    document.getElementById("chatListScroll").innerHTML = skeletonChatsHTML(5);
  }
  try {
    const qs = q ? `?q=${encodeURIComponent(q)}` : "";
    const data = await api(`/api/chats${qs}`, { signal: state.chatAbort.signal });
    state.inbox = data.inbox;
    state.publicRooms = data.public_rooms;
    if (state.route.startsWith("/channels")) renderChatInbox();
    else updateUnreadBadges();
  } catch (err) {
    if (err.name !== "AbortError" && state.route.startsWith("/channels") && !state.inbox.length && !state.publicRooms.length) {
      document.getElementById("chatListScroll").innerHTML = `<div style="padding:20px 14px" class="muted">Unable to load channels.</div>`;
    }
  }
}

async function loadNotificationsCount() {
  if (!state.user) return updateNotifBadges(0);
  try {
    const data = await api("/api/notifications");
    updateNotifBadges(data.unread_count);
  } catch {}
}

/* --- Real WebRTC Live Capture, Mixing, Streaming & Viewer Playback --- */
async function ensureRtcConfig() {
  if (state.rtcConfig) return state.rtcConfig;
  try {
    state.rtcConfig = await api("/api/rtc-config");
  } catch {
    state.rtcConfig = { iceServers: [{ urls: "stun:stun.l.google.com:19302" }] };
  }
  return state.rtcConfig;
}

function stopCaptureStreamsOnly() {
  clearInterval(state.thumbTimer);
  state.thumbTimer = null;
  if (state.localPrimaryStream) {
    state.localPrimaryStream.getTracks().forEach((t) => { t.onended = null; t.stop(); });
    state.localPrimaryStream = null;
  }
  if (state.localMedia) {
    state.localMedia.getTracks().forEach((t) => { t.onended = null; t.stop(); });
    state.localMedia = null;
  }
  if (state.localAudioCtx) {
    state.localAudioCtx.close().catch(() => {});
    state.localAudioCtx = null;
  }
  const pv = document.getElementById("livePreviewVideo");
  pv.srcObject = null;
  pv.classList.add("hidden");
  document.getElementById("liveCaptureStatus").textContent = "No source captured";
  document.getElementById("liveSubmitBtn").disabled = true;
}

function cleanupStreamPeers() {
  state.rtcPeers.forEach((entry) => {
    try { entry.pc.close(); } catch {}
  });
  state.rtcPeers.clear();
}

function leaveStreamViewer(streamId) {
  cleanupStreamPeers();
  if (state.ws && state.ws.readyState === WebSocket.OPEN && streamId) {
    state.ws.send(JSON.stringify({ type: "stream_leave", stream_id: streamId }));
  }
  const vid = document.getElementById("streamStageVideo");
  if (vid && (!state.localMedia || vid.srcObject !== state.localMedia)) vid.srcObject = null;
}

async function stopHostBroadcast(callApiEnd = true) {
  const hostId = state.hostStream?.id;
  cleanupStreamPeers();
  stopCaptureStreamsOnly();
  state.hostStream = null;
  state.liveMuted = false;
  updateHostBanner();
  const vid = document.getElementById("streamStageVideo");
  if (vid) vid.srcObject = null;
  if (callApiEnd && hostId) {
    try { await api(`/api/streams/${hostId}/end`, { method: "POST" }); } catch {}
  }
}

async function captureLiveSource() {
  if (!state.user) return;
  const includeMic = document.getElementById("liveIncludeMic").checked;
  const st = document.getElementById("liveCaptureStatus");
  st.textContent = "Requesting permission...";

  try {
    let primary;
    if (state.liveMode === "screen") {
      if (!navigator.mediaDevices?.getDisplayMedia) {
        throw new Error("Screen share unsupported on this browser.");
      }
      primary = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 30, max: 30 }, width: { ideal: 1280 } },
        audio: true,
      });
    } else if (state.liveMode === "camera") {
      primary = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: state.liveFacing, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: includeMic,
      });
    } else {
      primary = await navigator.mediaDevices.getUserMedia({ video: false, audio: true });
    }

    let micTracks = [];
    if (state.liveMode === "screen" && includeMic && navigator.mediaDevices?.getUserMedia) {
      try {
        const micStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
        micTracks = micStream.getAudioTracks();
      } catch {
        showToast("Mic access denied; continuing with screen audio only.");
      }
    }

    const out = new MediaStream(primary.getVideoTracks());
    const priAudio = primary.getAudioTracks();
    let newCtx = null;
    if (priAudio.length > 0 && micTracks.length > 0) {
      newCtx = new AudioContext();
      await newCtx.resume();
      const dest = newCtx.createMediaStreamDestination();
      newCtx.createMediaStreamSource(new MediaStream(priAudio)).connect(dest);
      newCtx.createMediaStreamSource(new MediaStream(micTracks)).connect(dest);
      dest.stream.getAudioTracks().forEach((t) => out.addTrack(t));
    } else if (priAudio.length > 0) {
      priAudio.forEach((t) => out.addTrack(t));
    } else if (micTracks.length > 0) {
      micTracks.forEach((t) => out.addTrack(t));
    }

    const oldPrimary = state.localPrimaryStream;
    const oldMedia = state.localMedia;
    const oldCtx = state.localAudioCtx;

    out.getTracks().forEach((t) => {
      t.onended = () => {
        if (state.localMedia === out && state.hostStream) stopHostBroadcast(true);
        else if (state.localMedia === out) stopCaptureStreamsOnly();
      };
    });

    state.localPrimaryStream = primary;
    state.localMedia = out;
    state.localAudioCtx = newCtx;

    if (oldPrimary) oldPrimary.getTracks().forEach((t) => { t.onended = null; t.stop(); });
    if (oldMedia) oldMedia.getTracks().forEach((t) => { t.onended = null; t.stop(); });
    if (oldCtx) oldCtx.close().catch(() => {});

    const pv = document.getElementById("livePreviewVideo");
    if (out.getVideoTracks().length > 0) {
      pv.srcObject = out;
      pv.classList.remove("hidden");
    } else {
      pv.srcObject = null;
      pv.classList.add("hidden");
    }
    st.textContent = `${state.liveMode.toUpperCase()} ready (${out.getVideoTracks().length}v / ${out.getAudioTracks().length}a)`;
    document.getElementById("liveSubmitBtn").disabled = false;
  } catch (err) {
    if (!state.hostStream) {
      stopCaptureStreamsOnly();
      st.textContent = "Capture cancelled";
    }
    showToast(err.message || "Could not capture media source.");
  }
}

async function captureFrameBlobUrl() {
  const vid = state.hostStream ? document.getElementById("streamStageVideo") : document.getElementById("livePreviewVideo");
  if (!vid || !vid.videoWidth || !vid.videoHeight) return "";
  try {
    const c = document.createElement("canvas");
    c.width = 480;
    c.height = Math.max(270, Math.round((480 * vid.videoHeight) / vid.videoWidth));
    c.getContext("2d").drawImage(vid, 0, 0, c.width, c.height);
    const blob = await new Promise((res) => c.toBlob(res, "image/jpeg", 0.72));
    if (!blob) return "";
    const fd = new FormData();
    fd.append("file", blob, "thumb.jpg");
    const headers = state.token ? { Authorization: `Bearer ${state.token}` } : {};
    const res = await fetch("/api/uploads", { method: "POST", headers, body: fd });
    if (!res.ok) return "";
    const up = await res.json().catch(() => ({}));
    return up.url || "";
  } catch {
    return "";
  }
}

async function sendRtcSignal(streamId, targetId, payload) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify({ type: "rtc_signal", stream_id: streamId, target_id: targetId, payload }));
  }
}

async function createHostPeerForViewer(streamId, viewerId) {
  if (!state.localMedia || state.rtcPeers.size >= 16) return;
  const old = state.rtcPeers.get(viewerId);
  if (old) { try { old.pc.close(); } catch {} state.rtcPeers.delete(viewerId); }

  const cfg = await ensureRtcConfig();
  const pc = new RTCPeerConnection(cfg);
  const entry = { pc, pendingIce: [] };
  state.rtcPeers.set(viewerId, entry);

  state.localMedia.getTracks().forEach((track) => {
    const sender = pc.addTrack(track, state.localMedia);
    if (track.kind === "video" && sender.getParameters && sender.setParameters) {
      const p = sender.getParameters();
      p.encodings = p.encodings && p.encodings.length ? p.encodings : [{}];
      p.encodings[0].maxBitrate = state.rtcPeers.size > 4 ? 650_000 : 1_200_000;
      sender.setParameters(p).catch(() => {});
    }
  });

  pc.onicecandidate = (ev) => {
    if (ev.candidate) sendRtcSignal(streamId, viewerId, { ice: ev.candidate });
  };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === "failed" || pc.connectionState === "closed") {
      pc.close();
      state.rtcPeers.delete(viewerId);
    }
  };

  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  await sendRtcSignal(streamId, viewerId, { sdp: pc.localDescription });
}

async function handleIncomingRtcSignal(msgData) {
  const { stream_id, from_id, payload } = msgData;
  if (!state.activeStream || state.activeStream.id !== stream_id) return;
  const isHost = state.hostStream && state.hostStream.id === stream_id;

  let entry = state.rtcPeers.get(from_id);
  if (!entry && !isHost) {
    const cfg = await ensureRtcConfig();
    const pc = new RTCPeerConnection(cfg);
    entry = { pc, pendingIce: [], remoteStream: new MediaStream() };
    state.rtcPeers.set(from_id, entry);

    pc.onicecandidate = (ev) => {
      if (ev.candidate) sendRtcSignal(stream_id, from_id, { ice: ev.candidate });
    };
    pc.ontrack = (ev) => {
      const vid = document.getElementById("streamStageVideo");
      const remoteStream = ev.streams?.[0] || entry.remoteStream;
      if (!ev.streams?.[0] && !entry.remoteStream.getTracks().includes(ev.track)) {
        entry.remoteStream.addTrack(ev.track);
      }
      if (vid.srcObject !== remoteStream) {
        vid.srcObject = remoteStream;
        vid.muted = true;
        vid.play().catch(() => {});
      }
      const ph = document.getElementById("streamStagePlaceholder");
      const phText = document.getElementById("streamStageStatus");
      if (remoteStream.getVideoTracks().length > 0 || ev.track.kind === "video") {
        ph.classList.add("hidden");
      } else {
        phText.textContent = "Voice Stage Live — Audio Active";
        ph.classList.remove("hidden");
      }
      if ((remoteStream.getAudioTracks().length > 0 || ev.track.kind === "audio") && vid.muted) {
        document.getElementById("streamUnmuteBtn").classList.remove("hidden");
      }
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "failed" || pc.connectionState === "closed") {
        pc.close();
        state.rtcPeers.delete(from_id);
      }
    };
  }
  if (!entry) return;
  const { pc } = entry;

  if (payload.sdp) {
    await pc.setRemoteDescription(new RTCSessionDescription(payload.sdp));
    while (entry.pendingIce.length) {
      const cand = entry.pendingIce.shift();
      await pc.addIceCandidate(cand).catch(() => {});
    }
    if (payload.sdp.type === "offer") {
      const ans = await pc.createAnswer();
      await pc.setLocalDescription(ans);
      await sendRtcSignal(stream_id, from_id, { sdp: pc.localDescription });
    }
  } else if (payload.ice && payload.ice.candidate) {
    if (pc.remoteDescription) await pc.addIceCandidate(payload.ice).catch(() => {});
    else entry.pendingIce.push(payload.ice);
  }
}

async function openStreamDetail(streamId) {
  try {
    const data = await api(`/api/streams/${streamId}`);
    const s = data.stream;
    if (!s.is_live) {
      document.getElementById("streamStageStatus").textContent = "Broadcast has ended";
      document.getElementById("streamStagePlaceholder").classList.remove("hidden");
      document.getElementById("streamStageInfo").innerHTML = `<strong>Stream ended</strong>`;
      return;
    }
    state.activeStream = s;
    document.getElementById("appBarTitle").textContent = s.title;
    document.getElementById("streamModePill").textContent = (s.mode || "live").toUpperCase();
    document.getElementById("streamViewerBadge").textContent = `${s.viewer_count || 0} watching`;
    document.getElementById("streamUnmuteBtn").classList.add("hidden");

    const isHost = state.user && state.user.id === s.host.id;
    const vid = document.getElementById("streamStageVideo");
    const ph = document.getElementById("streamStagePlaceholder");
    const phText = document.getElementById("streamStageStatus");

    if (isHost && state.hostStream?.id === s.id && state.localMedia) {
      vid.srcObject = state.localMedia;
      vid.muted = true;
      vid.play().catch(() => {});
      if (state.localMedia.getVideoTracks().length > 0) {
        ph.classList.add("hidden");
      } else {
        phText.textContent = "Voice Stage Live — Audio Active";
        ph.classList.remove("hidden");
      }
    } else if (isHost) {
      vid.srcObject = null;
      phText.textContent = "Host stream interrupted (tab reloaded) — re-attach source or End broadcast.";
      ph.classList.remove("hidden");
    } else {
      vid.srcObject = null;
      phText.textContent = "Connecting WebRTC feed...";
      ph.classList.remove("hidden");
    }

    document.getElementById("streamStageInfo").innerHTML = `
      <div class="row between" style="flex-wrap:wrap">
        <div class="row" style="cursor:pointer" data-nav="/u/${esc(s.host.username)}">
          ${avatarEl(s.host, "", false)}
          <div><strong>${esc(s.host.display_name)}</strong><div class="muted">@${esc(s.host.username)} · ${esc(s.game_tag)}</div></div>
        </div>
        <div class="row" style="gap:6px;flex-wrap:wrap">
          <button class="btn btn-sm btn-secondary" data-action="copy-url" type="button">Share</button>
          ${isHost ? `
            ${state.localMedia ? `<button class="btn btn-sm btn-secondary" id="toggleMicBtn" type="button">${state.liveMuted ? "Unmute Mic" : "Mute Mic"}</button>` : `<button class="btn btn-sm btn-blue" id="reattachSourceBtn" type="button">Attach Source</button>`}
            ${state.localMedia && s.mode === "camera" ? `<button class="btn btn-sm btn-secondary" id="flipCamBtn" type="button">Flip Cam</button>` : ""}
            <button class="btn btn-sm btn-danger" id="endStreamBtn" data-id="${s.id}" type="button">End</button>
          ` : ""}
        </div>
      </div>`;

    cleanupStreamPeers();
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      state.ws.send(JSON.stringify({ type: "stream_join", stream_id: s.id, role: isHost ? "host" : "viewer" }));
    }

    if (s.conversation_id) {
      const mres = await api(`/api/chats/${s.conversation_id}/messages`);
      state.streamMessages = mres.messages;
      renderAllMessages("streamMessages", state.streamMessages);
    }
  } catch (err) {
    showToast(err.message);
  }
}

/* --- WebSocket Engine (Reconnect Guarded + Messaging + Reactions + WebRTC Signaling) --- */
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
    if (state.activeStream) {
      const isHost = state.hostStream && state.hostStream.id === state.activeStream.id && Boolean(state.localMedia);
      ws.send(JSON.stringify({ type: "stream_join", stream_id: state.activeStream.id, role: isHost ? "host" : "viewer" }));
    } else if (state.hostStream && state.localMedia) {
      ws.send(JSON.stringify({ type: "stream_join", stream_id: state.hostStream.id, role: "host" }));
    }
  };

  ws.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }

    if (msg.type === "hello") {
      state.connId = msg.data.conn_id;
    } else if (msg.type === "presence") {
      state.onlineIds = new Set(msg.data.online_user_ids || []);
      if (state.activeConversation?.partner) {
        document.getElementById("threadSubtitle").textContent = state.onlineIds.has(state.activeConversation.partner.id)
          ? "Online" : `@${state.activeConversation.partner.username}`;
      }
      if (state.route.startsWith("/channels")) renderChatInbox();
    } else if (msg.type === "new_post") {
      cachePosts([msg.data]);
      if (state.route === "/" && (state.gameFilter === "All" || state.gameFilter.toLowerCase() === msg.data.game_tag.toLowerCase())) {
        if (!state.posts.some((p) => p.id === msg.data.id)) {
          state.posts.unshift(msg.data);
          renderActivePostContainers();
        }
      }
    } else if (msg.type === "post_updated") {
      const old = state.postCache.get(msg.data.id);
      const merged = Object.assign({}, msg.data, old ? { liked_by_me: old.liked_by_me, bookmarked_by_me: old.bookmarked_by_me } : {});
      syncPostInDom(merged);
    } else if (msg.type === "post_deleted") {
      if (state.route === `/post/${msg.data.post_id}`) {
        document.getElementById("pagePostDetail").innerHTML = `<div class="card" style="margin:14px">This post was deleted.</div>`;
      }
      removePostInDom(msg.data.post_id);
    } else if (msg.type === "post_liked") {
      updatePostLikeInDom(msg.data.post_id, msg.data.like_count);
    } else if (msg.type === "new_comment") {
      const p = state.postCache.get(msg.data.post_id);
      if (p) p.comment_count = msg.data.comment_count;
      if (state.openComments[msg.data.post_id] && !state.openComments[msg.data.post_id].some((c) => c.id === msg.data.comment.id)) {
        state.openComments[msg.data.post_id].push(msg.data.comment);
      }
      if (p) syncPostInDom(p);
    } else if (msg.type === "comment_deleted") {
      const p = state.postCache.get(msg.data.post_id);
      if (p) p.comment_count = msg.data.comment_count;
      if (state.openComments[msg.data.post_id]) {
        state.openComments[msg.data.post_id] = state.openComments[msg.data.post_id].filter((c) => c.id !== msg.data.comment_id);
      }
      if (p) syncPostInDom(p);
    } else if (msg.type === "stream_started") {
      loadStreams();
    } else if (msg.type === "stream_ended") {
      loadStreams();
      if (state.hostStream?.id === msg.data.stream_id) stopHostBroadcast(false);
      if (state.activeStream?.id === msg.data.stream_id) {
        cleanupStreamPeers();
        document.getElementById("streamStageStatus").textContent = "Broadcast ended";
        document.getElementById("streamStagePlaceholder").classList.remove("hidden");
        const vid = document.getElementById("streamStageVideo");
        if (vid) vid.srcObject = null;
      }
    } else if (msg.type === "stream_viewers") {
      if (state.activeStream?.id === msg.data.stream_id) {
        document.getElementById("streamViewerBadge").textContent = `${msg.data.viewer_count} watching`;
      }
    } else if (msg.type === "stream_viewer_joined") {
      if (state.hostStream?.id === msg.data.stream_id && state.localMedia) {
        createHostPeerForViewer(msg.data.stream_id, msg.data.viewer_id).catch(() => {});
      }
    } else if (msg.type === "rtc_signal") {
      handleIncomingRtcSignal(msg.data).catch(() => {});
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
      const target = [...state.inbox, ...state.publicRooms].find((c) => c.id === m.conversation_id);
      if (target) {
        target.last_message = { id: m.id, content: m.content || "[Image]", sender_username: m.author.username, created_at: m.created_at };
        if (!isOpen && state.user && m.author.id !== state.user.id && target.kind !== "public") {
          target.unread_count = (target.unread_count || 0) + 1;
        }
        if (state.route.startsWith("/channels")) renderChatInbox();
        else updateUnreadBadges();
      } else {
        loadChats(state.chatQuery);
      }
    } else if (msg.type === "message_edited") {
      const { conversation_id, message_id, content, edited_at } = msg.data;
      const updateMsg = (arr, boxId) => {
        const m = arr.find((x) => x.id === message_id);
        if (m) {
          m.content = content;
          m.edited_at = edited_at;
          document.querySelector(`#${boxId} [data-msg-id="${message_id}"]`)?.replaceWith(buildMessageEl(m));
        }
      };
      if (state.activeConversation?.id === conversation_id) {
        updateMsg(state.messages, "threadMessages");
        if (state.activeConversation.pinned_message?.id === message_id) {
          state.activeConversation.pinned_message.content = content;
          renderPinnedBanner(state.activeConversation);
        }
      }
      if (state.activeStream?.conversation_id === conversation_id) updateMsg(state.streamMessages, "streamMessages");
    } else if (msg.type === "message_deleted") {
      const { conversation_id, message_id } = msg.data;
      if (state.activeConversation?.id === conversation_id) {
        state.messages = state.messages.filter((x) => x.id !== message_id);
        document.querySelector(`#threadMessages [data-msg-id="${message_id}"]`)?.remove();
      }
      if (state.activeStream?.conversation_id === conversation_id) {
        state.streamMessages = state.streamMessages.filter((x) => x.id !== message_id);
        document.querySelector(`#streamMessages [data-msg-id="${message_id}"]`)?.remove();
      }
    } else if (msg.type === "message_reacted") {
      const { conversation_id, message_id, actor_id, emoji, reacted, reactions } = msg.data;
      const syncReact = (arr, boxId) => {
        const m = arr.find((x) => x.id === message_id);
        if (!m) return;
        const oldMine = new Set((m.reactions || []).filter((r) => r.reacted_by_me).map((r) => r.emoji));
        if (state.user && actor_id === state.user.id) {
          if (reacted) oldMine.add(emoji); else oldMine.delete(emoji);
        }
        m.reactions = reactions.map((r) => ({ emoji: r.emoji, count: r.count, reacted_by_me: oldMine.has(r.emoji) }));
        document.querySelector(`#${boxId} [data-msg-id="${message_id}"]`)?.replaceWith(buildMessageEl(m));
      };
      if (state.activeConversation?.id === conversation_id) syncReact(state.messages, "threadMessages");
      if (state.activeStream?.conversation_id === conversation_id) syncReact(state.streamMessages, "streamMessages");
    } else if (msg.type === "channel_pinned") {
      if (state.activeConversation?.id === msg.data.conversation_id) {
        state.activeConversation.pinned_message = msg.data.pinned_message;
        renderPinnedBanner(state.activeConversation);
      }
    } else if (msg.type === "channel_updated") {
      loadChats(state.chatQuery);
      if (state.activeConversation?.id === msg.data.conversation.id) {
        state.activeConversation.title = msg.data.conversation.title;
        document.getElementById("threadTitle").textContent = msg.data.conversation.title;
      }
    } else if (msg.type === "chat_removed") {
      loadChats(state.chatQuery);
      if (state.activeConversation?.id === msg.data.conversation_id) {
        showToast("You were removed from this channel");
        navigate("/channels");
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
      loadChats(state.chatQuery);
    } else if (msg.type === "notification") {
      loadNotificationsCount();
      if (!state.route.startsWith("/channels")) showToast(msg.data.text);
    } else if (msg.type === "error") {
      if (msg.data.client_nonce) {
        const idx = state.messages.findIndex((m) => m.client_nonce === msg.data.client_nonce && !m.id);
        if (idx !== -1) {
          const failed = state.messages.splice(idx, 1)[0];
          const inp = document.getElementById("threadInput");
          if (failed?.content && !inp.value) inp.value = failed.content;
          document.querySelector(`[data-nonce="${CSS.escape(msg.data.client_nonce)}"]`)?.remove();
        }
      }
      showToast(msg.data.message);
    }
  };

  ws.onclose = () => {
    clearInterval(state.pingTimer);
    state.wsTimer = setTimeout(connectWS, state.wsBackoff);
    state.wsBackoff = Math.min(state.wsBackoff * 2, 15000);
  };
}

/* --- Auth Helper --- */
async function doLogout() {
  await stopHostBroadcast(true);
  state.token = "";
  state.user = null;
  state.inbox = [];
  localStorage.removeItem("relay_arcade_token");
  renderAuthSlots();
  updateUnreadBadges();
  updateNotifBadges(0);
  connectWS();
  navigate("/");
}

/* --- Image Upload Helper (Attach, Paste, Drop) --- */
async function uploadChatImageFile(file) {
  const cid = state.activeConversation?.id || state.activeStream?.conversation_id;
  if (!requireAuth() || !cid || !file) return;
  showToast("Uploading image...");
  const replyId = state.activeConversation ? (state.replyTo?.id || null) : null;
  if (state.activeConversation) {
    state.replyTo = null;
    closeEl("replyPreviewBar");
  }
  try {
    const fd = new FormData();
    fd.append("file", file);
    const up = await api("/api/uploads", { method: "POST", body: fd });
    await api(`/api/chats/${cid}/messages`, {
      method: "POST",
      body: JSON.stringify({ content: "", image_url: up.url, reply_to_id: replyId }),
    });
  } catch (err) { showToast(err.message); }
}

async function uploadPostImageFile(file) {
  if (!file) return;
  const st = document.getElementById("postImageStatus");
  st.textContent = "Uploading...";
  try {
    const fd = new FormData();
    fd.append("file", file);
    const up = await api("/api/uploads", { method: "POST", body: fd });
    state.pendingPostImage = up.url;
    st.textContent = "Image attached";
    document.getElementById("postImagePreviewImg").src = up.url;
    openEl("postImagePreviewWrap");
  } catch (err) {
    st.textContent = "";
    showToast(err.message);
  }
}

/* --- Delegated Click & Submit Handlers --- */
document.addEventListener("click", async (e) => {
  document.querySelectorAll(".react-picker:not(.hidden)").forEach((el) => el.classList.add("hidden"));

  const closeTarget = e.target.closest("[data-close]");
  if (closeTarget && (e.target === closeTarget || closeTarget.tagName === "BUTTON")) {
    closeEl(closeTarget.dataset.close);
    return;
  }

  const modeBtn = e.target.closest("[data-live-mode]");
  if (modeBtn) {
    state.liveMode = modeBtn.dataset.liveMode;
    document.querySelectorAll("[data-live-mode]").forEach((b) => b.classList.toggle("active", b === modeBtn));
    document.getElementById("liveIncludeMicWrap")?.classList.toggle("hidden", state.liveMode === "audio");
    if (!state.hostStream) stopCaptureStreamsOnly();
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
    } else if (act === "copy-lobby") {
      copyText(actionEl.dataset.text || "", "Lobby code copied");
    } else if (act === "like-post" && requireAuth()) {
      try {
        const res = await api(`/api/posts/${id}/like`, { method: "POST" });
        updatePostLikeInDom(id, res.like_count, res.liked);
      } catch (err) { showToast(err.message); }
    } else if (act === "bookmark-post" && requireAuth()) {
      try {
        const res = await api(`/api/posts/${id}/bookmark`, { method: "POST" });
        const p = state.postCache.get(id);
        if (p) { p.bookmarked_by_me = res.bookmarked; syncPostInDom(p); }
        if (!res.bookmarked && state.route === "/bookmarks") removePostInDom(id);
        showToast(res.bookmarked ? "Saved to bookmarks" : "Removed from bookmarks");
      } catch (err) { showToast(err.message); }
    } else if (act === "toggle-comments") {
      if (state.openComments[id]) {
        delete state.openComments[id];
        const p = state.postCache.get(id);
        if (p) syncPostInDom(p);
      } else {
        try {
          const res = await api(`/api/posts/${id}/comments`);
          state.openComments[id] = res.comments;
          const p = state.postCache.get(id);
          if (p) syncPostInDom(p);
        } catch (err) { showToast(err.message); }
      }
    } else if (act === "edit-post") {
      const p = state.postCache.get(id);
      if (p) {
        state.editPostId = id;
        document.getElementById("editPostGameTag").value = p.game_tag;
        document.getElementById("editPostContent").value = p.content;
        openEl("editPostSheet");
      }
    } else if (act === "delete-post") {
      if (!window.confirm("Delete this post?")) return;
      try {
        await api(`/api/posts/${id}`, { method: "DELETE" });
        removePostInDom(id);
        if (state.route === `/post/${id}`) navigate("/");
      } catch (err) { showToast(err.message); }
    } else if (act === "delete-comment") {
      try {
        await api(`/api/comments/${id}`, { method: "DELETE" });
      } catch (err) { showToast(err.message); }
    } else if (act === "share-post") {
      state.sharePostId = id;
      openShareSheet(id);
    } else if (act === "report-target" && requireAuth()) {
      state.reportTarget = { target_type: actionEl.dataset.type, target_id: id };
      document.getElementById("reportReason").value = "";
      openEl("reportSheet");
    } else if (act === "join-squad" && requireAuth()) {
      try {
        const res = await api(`/api/squads/${id}/join`, { method: "POST" });
        if (state.route.startsWith("/squads/")) loadSquadDetail(id);
        else loadSquads();
        loadChats(state.chatQuery);
        showToast(res.joined ? "Joined squad" : "Left squad");
      } catch (err) { showToast(err.message); }
    } else if (act === "delete-squad") {
      if (!window.confirm("Delete this squad and its channel?")) return;
      try {
        await api(`/api/squads/${id}`, { method: "DELETE" });
        loadChats(state.chatQuery);
        navigate("/squads");
        showToast("Squad deleted");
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
      try {
        const kind = actionEl.dataset.kind;
        const res = await api(`/api/users/${encodeURIComponent(uname)}/${kind}`);
        const box = document.getElementById("profileFollowList");
        box.classList.remove("hidden");
        box.innerHTML = `<div class="row between" style="margin-bottom:8px"><strong>${esc(kind)}</strong><button class="btn btn-sm btn-secondary" data-close="profileFollowList" type="button">Close</button></div>`
          + (res.users.length ? res.users.map((u) => `<div class="chat-item" style="padding:8px 0" data-nav="/u/${esc(u.username)}">${avatarEl(u, "avatar-sm", false)}<div><strong>${esc(u.display_name)}</strong><div class="muted">@${esc(u.username)}</div></div></div>`).join("") : `<div class="muted">None yet.</div>`);
      } catch (err) { showToast(err.message); }
    } else if (act === "reply-msg") {
      state.replyTo = { id, username: actionEl.dataset.user, content: actionEl.dataset.text };
      document.getElementById("replyPreviewText").textContent = `Replying to @${state.replyTo.username}: ${state.replyTo.content.slice(0, 50)}`;
      openEl("replyPreviewBar");
      document.getElementById("threadInput").focus();
    } else if (act === "edit-msg") {
      const cid = state.activeConversation?.id || state.activeStream?.conversation_id;
      const m = [...state.messages, ...state.streamMessages].find((x) => x.id === id);
      if (cid && m) {
        state.editMsg = { conversation_id: cid, id };
        document.getElementById("editMsgInput").value = m.content;
        openEl("editMsgSheet");
      }
    } else if (act === "toggle-react-picker") {
      const picker = document.querySelector(`[data-react-picker="${id}"]`);
      const wasHidden = picker?.classList.contains("hidden");
      document.querySelectorAll(".react-picker").forEach((el) => el.classList.add("hidden"));
      if (picker && wasHidden) picker.classList.remove("hidden");
    } else if (act === "react-msg" && requireAuth()) {
      const cid = state.activeConversation?.id || state.activeStream?.conversation_id;
      const emoji = actionEl.dataset.emoji;
      if (!cid || !emoji) return;
      document.querySelector(`[data-react-picker="${id}"]`)?.classList.add("hidden");
      try {
        await api(`/api/chats/${cid}/messages/${id}/react`, { method: "POST", body: JSON.stringify({ emoji }) });
      } catch (err) { showToast(err.message); }
    } else if (act === "pin-msg" && state.activeConversation && requireAuth()) {
      try {
        await api(`/api/chats/${state.activeConversation.id}/pin`, { method: "POST", body: JSON.stringify({ message_id: id }) });
        showToast("Message pinned");
      } catch (err) { showToast(err.message); }
    } else if (act === "delete-msg") {
      const cid = state.activeConversation?.id || state.activeStream?.conversation_id;
      if (!cid) return;
      try {
        await api(`/api/chats/${cid}/messages/${id}`, { method: "DELETE" });
      } catch (err) { showToast(err.message); }
    } else if (act === "kick-member" && state.activeConversation) {
      try {
        await api(`/api/chats/${state.activeConversation.id}/members/${id}`, { method: "DELETE" });
        openChannelInfoPanel();
        showToast("Member removed");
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
    e.stopPropagation();
    navigate(navEl.dataset.nav || navEl.dataset.route);
  }
});

document.addEventListener("submit", async (e) => {
  const cForm = e.target.closest("[data-comment-form]");
  if (cForm) {
    e.preventDefault();
    const pid = Number(cForm.dataset.commentForm);
    const inp = cForm.querySelector('input[name="comment"]');
    const btn = cForm.querySelector('button[type="submit"]');
    const content = inp.value.trim();
    if (!content) return;
    btn.disabled = true;
    try {
      const res = await api(`/api/posts/${pid}/comments`, { method: "POST", body: JSON.stringify({ content }) });
      inp.value = "";
      if (!state.openComments[pid]) state.openComments[pid] = [];
      if (!state.openComments[pid].some((c) => c.id === res.comment.id)) {
        state.openComments[pid].push(res.comment);
      }
      const p = state.postCache.get(pid);
      if (p) {
        p.comment_count = Math.max(p.comment_count || 0, state.openComments[pid].length);
        syncPostInDom(p);
      }
    } catch (err) { showToast(err.message); }
    finally { btn.disabled = false; }
    return;
  }

  if (e.target.id === "editProfileForm") {
    e.preventDefault();
    const btn = document.getElementById("editProfileSubmitBtn");
    btn.disabled = true;
    try {
      const res = await api("/api/auth/me", {
        method: "PATCH",
        body: JSON.stringify({
          display_name: document.getElementById("editDisplayName").value,
          status_text: document.getElementById("editStatusText").value,
          bio: document.getElementById("editBio").value,
          favorite_games: document.getElementById("editGames").value,
        }),
      });
      state.user = res.user;
      renderAuthSlots();
      showToast("Profile saved");
      loadProfilePage(state.user.username);
    } catch (err) { showToast(err.message); }
    finally { btn.disabled = false; }
    return;
  }

  if (e.target.id === "editSquadForm") {
    e.preventDefault();
    const sid = Number(e.target.dataset.squadId);
    try {
      await api(`/api/squads/${sid}`, {
        method: "PATCH",
        body: JSON.stringify({
          lobby_info: document.getElementById("editSquadLobby").value,
          description: document.getElementById("editSquadDesc").value,
        }),
      });
      showToast("Squad updated");
      loadSquadDetail(sid);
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
  if (e.target.id === "feedRetryBtn") loadFeed(true);
  if (e.target.id === "topSignInBtn" || e.target.id === "sideSignInBtn" || e.target.id === "inboxSignInBtn") openEl("authSheet");
  if (e.target.id === "sideLogoutBtn" || e.target.id === "profLogoutBtn") doLogout();
  if (e.target.id === "emptyGoLiveBtn" || e.target.id === "hubGoLiveBtn") requireAuth(() => openLiveSheet());
  if (e.target.id === "emptyPostBtn") requireAuth(() => openEl("postSheet"));
  if (e.target.id === "emptySquadBtn") requireAuth(() => openEl("squadSheet"));
  if (e.target.id === "emptyNewDmBtn") requireAuth(() => openNewChat("dm"));
  if (e.target.id === "emptyNewPubBtn") requireAuth(() => openNewChat("room"));
  if (e.target.id === "profileLoadMoreBtn") loadProfilePage(state.profileUsername, true);
  if (e.target.id === "endStreamBtn") {
    if (!window.confirm("End your live broadcast?")) return;
    stopHostBroadcast(true).then(() => navigate("/live"));
  }
  if (e.target.id === "reattachSourceBtn") openLiveSheet();
  if (e.target.id === "toggleMicBtn" && state.localMedia) {
    state.liveMuted = !state.liveMuted;
    state.localMedia.getAudioTracks().forEach((t) => { t.enabled = !state.liveMuted; });
    e.target.textContent = state.liveMuted ? "Unmute Mic" : "Mute Mic";
  }
  if (e.target.id === "flipCamBtn" && state.localMedia) {
    state.liveFacing = state.liveFacing === "user" ? "environment" : "user";
    navigator.mediaDevices.getUserMedia({ video: { facingMode: state.liveFacing, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false }).then((ns) => {
      const nextTrack = ns.getVideoTracks()[0];
      if (!nextTrack) return;
      nextTrack.onended = () => {
        if (state.hostStream) stopHostBroadcast(true);
        else stopCaptureStreamsOnly();
      };
      state.localMedia.getVideoTracks().forEach((oldT) => {
        oldT.onended = null;
        state.rtcPeers.forEach(({ pc }) => {
          pc.getSenders().forEach((sender) => { if (sender.track === oldT) sender.replaceTrack(nextTrack); });
        });
        state.localMedia.removeTrack(oldT);
        oldT.stop();
      });
      state.localMedia.addTrack(nextTrack);
      state.localPrimaryStream = ns;
    }).catch((err) => showToast(err.message));
  }
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    ["imgLightbox", "editPostSheet", "editMsgSheet", "reportSheet", "shareSheet", "postSheet", "squadSheet", "newChatSheet", "authSheet", "chooserOverlay"].forEach(closeEl);
  }
});

function openLiveSheet() {
  const canScreen = Boolean(navigator.mediaDevices?.getDisplayMedia);
  document.getElementById("screenUnsupportedHint").classList.toggle("hidden", canScreen);
  const screenBtn = document.querySelector('[data-live-mode="screen"]');
  if (screenBtn) screenBtn.disabled = !canScreen;
  if (!canScreen && state.liveMode === "screen") {
    state.liveMode = "camera";
    document.querySelectorAll("[data-live-mode]").forEach((b) => b.classList.toggle("active", b.dataset.liveMode === "camera"));
  }
  document.getElementById("liveIncludeMicWrap")?.classList.toggle("hidden", state.liveMode === "audio");
  openEl("liveSheet");
}

async function openShareSheet(postId) {
  const url = `${window.location.origin}/post/${postId}`;
  document.getElementById("shareCopyLinkBtn").onclick = () => { copyText(url); closeEl("shareSheet"); };
  if (!state.inbox.length && !state.publicRooms.length) await loadChats();
  const box = document.getElementById("shareChannelsList");
  const all = [...state.inbox, ...state.publicRooms];
  box.innerHTML = all.length
    ? all.map((c) => `<div class="chat-item" data-action="share-to-channel" data-id="${c.id}"><div class="chat-item-body"><strong>${esc(c.title)}</strong></div><span class="btn btn-sm btn-secondary">Send</span></div>`).join("")
    : `<div class="muted">No channels available.</div>`;
  openEl("shareSheet");
}

function openNewChat(mode = "dm") {
  openEl("newChatSheet");
  if (mode === "room") document.getElementById("ncModeRoom").click();
  else {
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

let chatSearchDebounce = null;
document.getElementById("chatSearchInput").addEventListener("input", (e) => {
  clearTimeout(chatSearchDebounce);
  chatSearchDebounce = setTimeout(() => {
    state.chatQuery = e.target.value.trim();
    loadChats(state.chatQuery);
  }, 250);
});

let squadSearchDebounce = null;
document.getElementById("squadSearchInput").addEventListener("input", (e) => {
  clearTimeout(squadSearchDebounce);
  squadSearchDebounce = setTimeout(() => {
    state.squadQuery = e.target.value.trim();
    loadSquads();
  }, 250);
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

document.querySelectorAll("#squadGameChips .chip").forEach((c) => {
  c.onclick = () => {
    state.squadGameFilter = c.dataset.squadGame;
    document.querySelectorAll("#squadGameChips .chip").forEach((x) => x.classList.toggle("active", x === c));
    loadSquads();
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
document.getElementById("chooseLiveBtn").onclick = () => { closeEl("chooserOverlay"); openLiveSheet(); };
document.getElementById("chooseSquadBtn").onclick = () => { closeEl("chooserOverlay"); openEl("squadSheet"); };
document.getElementById("chooseChatBtn").onclick = () => { closeEl("chooserOverlay"); openNewChat("dm"); };
document.getElementById("livePageGoBtn").onclick = () => requireAuth(() => openLiveSheet());
document.getElementById("squadsPageNewBtn").onclick = () => requireAuth(() => openEl("squadSheet"));
document.getElementById("newChatBtn").onclick = () => requireAuth(() => openNewChat("dm"));
document.getElementById("liveCaptureBtn").onclick = captureLiveSource;
document.getElementById("liveCancelBtn").onclick = () => {
  if (!state.hostStream) stopCaptureStreamsOnly();
  closeEl("liveSheet");
};
document.getElementById("liveHostReturnBtn").onclick = () => {
  if (state.hostStream) navigate(`/live/${state.hostStream.id}`);
};
document.getElementById("liveHostBannerStopBtn").onclick = () => stopHostBroadcast(true);
document.getElementById("streamUnmuteBtn").onclick = (e) => {
  const vid = document.getElementById("streamStageVideo");
  vid.muted = false;
  vid.play().catch(() => {});
  e.target.classList.add("hidden");
};
document.getElementById("streamFsBtn").onclick = () => {
  const box = document.querySelector(".stream-stage-box");
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  else box?.requestFullscreen?.().catch(() => {});
};
document.getElementById("copyChannelLinkBtn").onclick = () => {
  if (state.activeConversation) copyText(`${window.location.origin}/channels/${state.activeConversation.id}`, "Channel URL copied");
};
document.getElementById("toggleInfoPanelBtn").onclick = openChannelInfoPanel;
document.getElementById("closeInfoPanelBtn").onclick = () => closeEl("chatInfoPanel");
document.getElementById("cancelReplyBtn").onclick = () => { state.replyTo = null; closeEl("replyPreviewBar"); };
document.getElementById("unpinMsgBtn").onclick = async () => {
  if (!state.activeConversation) return;
  try {
    await api(`/api/chats/${state.activeConversation.id}/pin`, { method: "POST", body: JSON.stringify({ message_id: null }) });
  } catch (err) { showToast(err.message); }
};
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

document.getElementById("renameChannelForm").onsubmit = async (e) => {
  e.preventDefault();
  if (!state.activeConversation) return;
  const title = document.getElementById("renameChannelInput").value.trim();
  if (!title) return;
  try {
    await api(`/api/chats/${state.activeConversation.id}`, { method: "PATCH", body: JSON.stringify({ title }) });
    showToast("Channel renamed");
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
  if (!window.confirm("Leave this channel?")) return;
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
  openEl("ncDmPane");
  closeEl("ncRoomForm");
};

document.getElementById("ncModeRoom").onclick = () => {
  document.getElementById("ncModeRoom").classList.add("active");
  document.getElementById("ncModeDm").classList.remove("active");
  openEl("ncRoomForm");
  closeEl("ncDmPane");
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
    loadChats(state.chatQuery);
    renderRoute(window.location.pathname);
  } catch (err) { showToast(err.message); }
  finally { btn.disabled = false; }
};

document.getElementById("postImageInput").onchange = async (e) => {
  const file = e.target.files?.[0];
  e.target.value = "";
  await uploadPostImageFile(file);
};

document.getElementById("removePostImgBtn").onclick = () => {
  state.pendingPostImage = "";
  document.getElementById("postImageStatus").textContent = "";
  document.getElementById("postImagePreviewImg").src = "";
  closeEl("postImagePreviewWrap");
};

document.getElementById("postContent").addEventListener("paste", (e) => {
  const f = [...(e.clipboardData?.files || [])].find((x) => x.type.startsWith("image/"));
  if (f) { e.preventDefault(); uploadPostImageFile(f); }
});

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
    document.getElementById("removePostImgBtn").click();
    closeEl("postSheet");
  } catch (err) { showToast(err.message); }
  finally { btn.disabled = false; }
};

document.getElementById("editPostForm").onsubmit = async (e) => {
  e.preventDefault();
  if (!state.editPostId) return;
  const btn = document.getElementById("editPostSubmitBtn");
  btn.disabled = true;
  try {
    const res = await api(`/api/posts/${state.editPostId}`, {
      method: "PATCH",
      body: JSON.stringify({
        content: document.getElementById("editPostContent").value.trim(),
        game_tag: document.getElementById("editPostGameTag").value,
      }),
    });
    syncPostInDom(res.post);
    closeEl("editPostSheet");
    showToast("Post updated");
  } catch (err) { showToast(err.message); }
  finally { btn.disabled = false; }
};

document.getElementById("editMsgForm").onsubmit = async (e) => {
  e.preventDefault();
  if (!state.editMsg) return;
  const btn = document.getElementById("editMsgSubmitBtn");
  btn.disabled = true;
  try {
    await api(`/api/chats/${state.editMsg.conversation_id}/messages/${state.editMsg.id}`, {
      method: "PATCH",
      body: JSON.stringify({ content: document.getElementById("editMsgInput").value.trim() }),
    });
    closeEl("editMsgSheet");
  } catch (err) { showToast(err.message); }
  finally { btn.disabled = false; }
};

document.getElementById("reportForm").onsubmit = async (e) => {
  e.preventDefault();
  if (!state.reportTarget) return;
  const btn = document.getElementById("reportSubmitBtn");
  btn.disabled = true;
  try {
    await api("/api/reports", {
      method: "POST",
      body: JSON.stringify({
        target_type: state.reportTarget.target_type,
        target_id: state.reportTarget.target_id,
        reason: document.getElementById("reportReason").value.trim(),
      }),
    });
    closeEl("reportSheet");
    showToast("Report submitted");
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
  if (!state.localMedia) return showToast("Capture a screen, camera, or audio source first.");
  const btn = document.getElementById("liveSubmitBtn");
  btn.disabled = true;
  try {
    const thumbUrl = await captureFrameBlobUrl();
    const res = await api("/api/streams", {
      method: "POST",
      body: JSON.stringify({
        title: document.getElementById("liveTitle").value.trim(),
        game_tag: document.getElementById("liveGame").value,
        mode: state.liveMode,
        thumbnail_url: thumbUrl,
      }),
    });
    state.hostStream = res.stream;
    document.getElementById("liveForm").reset();
    closeEl("liveSheet");
    if (thumbUrl) {
      state.thumbTimer = setInterval(async () => {
        if (!state.hostStream) return;
        const u = await captureFrameBlobUrl();
        if (u) api(`/api/streams/${state.hostStream.id}`, { method: "PATCH", body: JSON.stringify({ thumbnail_url: u }) }).catch(() => {});
        else { clearInterval(state.thumbTimer); state.thumbTimer = null; }
      }, 25000);
    }
    navigate(`/live/${res.stream.id}`);
  } catch (err) {
    showToast(err.message);
    btn.disabled = false;
  }
};

const threadInputEl = document.getElementById("threadInput");
threadInputEl.addEventListener("input", () => {
  if (!state.user || !state.activeConversation || !state.ws || state.ws.readyState !== WebSocket.OPEN) return;
  const now = Date.now();
  if (now - state.lastTypingSentAt > 1800) {
    state.lastTypingSentAt = now;
    state.ws.send(JSON.stringify({ type: "typing", conversation_id: state.activeConversation.id }));
  }
});
threadInputEl.addEventListener("focus", () => {
  const box = document.getElementById("threadMessages");
  if (isNearBottom(box)) setTimeout(() => { box.scrollTop = box.scrollHeight; }, 180);
});
threadInputEl.addEventListener("paste", (e) => {
  const f = [...(e.clipboardData?.files || [])].find((x) => x.type.startsWith("image/"));
  if (f) { e.preventDefault(); uploadChatImageFile(f); }
});
const threadBoxEl = document.getElementById("threadMessages");
threadBoxEl.addEventListener("dragover", (e) => { e.preventDefault(); });
threadBoxEl.addEventListener("drop", (e) => {
  e.preventDefault();
  const f = [...(e.dataTransfer?.files || [])].find((x) => x.type.startsWith("image/"));
  if (f) uploadChatImageFile(f);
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

  const optimistic = {
    id: null,
    conversation_id: cid,
    content,
    image_url: "",
    reply_to: replyObj,
    reactions: [],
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
  await uploadChatImageFile(file);
};

document.getElementById("streamChatForm").onsubmit = async (e) => {
  e.preventDefault();
  if (!requireAuth() || !state.activeStream?.conversation_id) return;
  const inp = document.getElementById("streamChatInput");
  const content = inp.value.trim();
  if (!content) return;
  inp.value = "";
  try {
    const res = await api(`/api/chats/${state.activeStream.conversation_id}/messages`, { method: "POST", body: JSON.stringify({ content }) });
    appendOrReconcileMessage("streamMessages", state.streamMessages, res.message);
  } catch (err) {
    inp.value = content;
    showToast(err.message);
  }
};

window.addEventListener("popstate", () => renderRoute(window.location.pathname));

(async function boot() {
  if (state.token) {
    try {
      const data = await api("/api/auth/me", {}, 5);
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
  loadChats();
  renderRoute(window.location.pathname || "/");
})();
