/*
 * ClassChat: a small Discord/WhatsApp-style chat app.
 *
 * How it works:
 *   - The app is plain HTML/CSS/JS. You can open ClassChat.html straight from your computer,
 *     so no website hosting is needed (school networks block a lot of hosts).
 *   - Accounts use Firebase Authentication (username + password).
 *   - Everything else lives in a Firebase Realtime Database, which pushes every change to every
 *     open browser right away. That's what makes it "live".
 *   - database.rules.json is the rulebook the database enforces (who can read/write what).
 *
 * Database layout:
 *   users/{uid}                          { username }
 *   usernames/{username}                 uid                  (look people up by username)
 *   profiles/{uid}                       { username, displayName, status, emoji, photo }
 *   presence/{uid}                       { online: true }     (deleted when you go offline, so no "last seen")
 *   friendRequests/{toUid}/{fromUid}     { username, time }
 *   friends/{uid}/{friendUid}            friend's username
 *   chats/{chatId}                       DM:     { type: "dm", members }
 *                                        group:  { type: "group", name, members }
 *                                        server: { type: "server", name, icon, owner, members, channels }
 *   messages/{chatId}/{msgId}            messages in DMs and groups
 *   channelMessages/{serverId}/{channelId}/{msgId}   messages in server channels
 *       a message = { uid, name, text?, image?, replyTo?, reactions?, edited?, system?, time }
 *   images/{chatId}/{imageId}            { uid, data }        (pictures are stored apart so chats load fast)
 *   typing/{chatId}/{threadId}/{uid}     true while someone is typing
 *   userChats/{uid}/{chatId}             your chat list + what you've already read
 *   meta/latestVersion                   newest version number of this app
 */
import { initializeApp } from "https://www.gstatic.com/firebasejs/12.6.0/firebase-app.js";
import {
  initializeAuth, indexedDBLocalPersistence, browserLocalPersistence,
  onAuthStateChanged, createUserWithEmailAndPassword, signInWithEmailAndPassword, signOut,
  EmailAuthProvider, reauthenticateWithCredential, updatePassword, deleteUser,
} from "https://www.gstatic.com/firebasejs/12.6.0/firebase-auth.js";
import {
  getDatabase, ref, get, set, update, push, remove, onValue, onChildAdded, onChildChanged,
  onChildRemoved, query, limitToLast, serverTimestamp, onDisconnect,
} from "https://www.gstatic.com/firebasejs/12.6.0/firebase-database.js";

// ============================== Settings ==============================
const APP_VERSION = 2;

// GIF search uses GIPHY. Paste a free key from developers.giphy.com here to turn it on.
// Without a key, people can still upload or paste GIF files.
const GIPHY_API_KEY = "";

// These values are public on purpose: the database rules are what keep data safe.
const firebaseConfig = {
  apiKey: "AIzaSyANDMvCfd6QvBQGFGsCU2ht7borhx7Mdiw",
  authDomain: "classchat-9a513.firebaseapp.com",
  databaseURL: "https://classchat-9a513-default-rtdb.firebaseio.com",
  projectId: "classchat-9a513",
  appId: "1:645836900030:web:9d3aa988bf7e9cb18d00ef",
};

// Firebase logins need an email, so each username becomes a made-up address like
// "alex@classchat.example". No email is ever sent. Must match database.rules.json.
const EMAIL_DOMAIN = "classchat.example";
const USERNAME_PATTERN = /^[a-z0-9_]{3,20}$/;

const REACTIONS = { like: "👍", laugh: "😂", heart: "❤️", wow: "😮", sad: "😢", fire: "🔥" };
const AVATAR_EMOJIS = ["😀", "😎", "🤓", "🥳", "🤠", "👻", "🐱", "🐶", "🦊", "🐼", "🐸", "🦄", "🐙", "🌵", "🍕", "⚽", "🎮", "🎧", "🚀", "⭐"];
const SERVER_ICONS = ["🏫", "📚", "🧪", "💻", "🎮", "⚽", "🏀", "🎵", "🎨", "🍕", "🚀", "🌎", "🐱", "🔥", "⭐", "💬"];
const MAX_IMAGE_SIDE = 1280;        // big photos get shrunk to this many pixels on the long side
const MAX_GIF_BYTES = 2_000_000;    // GIFs can't be shrunk without losing animation, so they have a size cap
const MESSAGE_LIMIT = 150;          // how many recent messages to load per chat

// ============================== Firebase setup ==============================
const app = initializeApp(firebaseConfig);
// initializeAuth (instead of getAuth) skips Google-popup login support, which we don't use,
// so the app only needs the servers listed in check.js and also works from a file.
const auth = initializeAuth(app, { persistence: [indexedDBLocalPersistence, browserLocalPersistence] });
const db = getDatabase(app);

// ============================== App state ==============================
let me = null;              // { uid, username } of whoever is logged in
let friends = {};           // uid -> username
let requests = {};          // uid -> { username }  (people who want to be your friend)
let presence = {};          // uid -> { online }
let profiles = {};          // uid -> { username, displayName, status, emoji, photo }
let myChats = {};           // chatId -> your chat-list entry (DMs, groups and servers)
let servers = {};           // serverId -> live server data
let serverStops = {};       // serverId -> function that stops listening to it
let sessionStops = [];      // functions that stop the live listeners when you log out
let view = { mode: "home", serverId: null };  // what the middle column shows
const lastChannel = {};     // serverId -> channel you had open last
let current = null;         // the open conversation: { chatId, channelId, data, stops }
let msgs = new Map();       // messages in the open conversation: id -> message
let replyTo = null;         // { id, m } when replying
let editingId = null;       // id of the message being edited
let pickerOpenFor = null;   // message id with the reaction picker open
let actionsOpenFor = null;  // message id with its toolbar pinned open (phones)
let pendingDelete = null;   // message id waiting for a second click to delete
let flashId = null;         // message id to highlight after jumping to it
let justSent = false;       // scroll to the bottom after you send something
let serverTimeOffset = 0;   // difference between this computer's clock and the server's
let sessionStartedAt = 0;   // server time when you logged in (for notifications)
const imageCache = new Map();   // imageId -> picture data
let imageEls = new Map();       // message id -> its <img>, reused so GIFs don't restart on every redraw
const GIPHY_URL = /^https:\/\/(media[0-9]*|i)\.giphy\.com\//;
const imageLoading = new Set();
const seenActivity = {};    // conversation -> newest message time we've already noticed

const settings = {
  sound: localStorage.getItem("cc.sound") !== "off",
  notify: localStorage.getItem("cc.notify") === "on",
};

// ============================== Small helpers ==============================
const $ = (id) => document.getElementById(id);

function el(tag, className, text) {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text != null) e.textContent = text; // textContent (not innerHTML) so nobody can inject code
  return e;
}

function button(className, text, onClick, title) {
  const b = el("button", className, text);
  b.type = "button";
  if (title) b.title = title;
  if (onClick) b.onclick = (e) => { e.stopPropagation(); onClick(e); };
  return b;
}

function toast(text) {
  const t = $("toast");
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), 3500);
}

// The same name always gets the same color.
function hueFor(name) {
  let h = 0;
  for (const ch of name || "?") h = (h * 31 + ch.charCodeAt(0)) % 360;
  return (h * 137) % 360; // spreads out similar names (like "sam1" and "sam2")
}

const isNarrow = () => matchMedia("(max-width: 760px)").matches;
const serverNow = () => Date.now() + serverTimeOffset;
const isOnline = (uid) => !!(presence[uid] && presence[uid].online);
const profileOf = (uid) => profiles[uid] || {};

// Best name to show for someone: display name, then username.
function nameOf(uid, fallbackUsername) {
  const p = profileOf(uid);
  return p.displayName || p.username || fallbackUsername || friends[uid] || "Someone";
}

function avatarFromProfile(p, name, { size = "", online = false } = {}) {
  const a = el("div", "avatar" + (size ? " " + size : ""));
  const hue = hueFor(p.username || name);
  if (p.photo) {
    const img = el("img");
    img.src = p.photo;
    img.alt = "";
    a.append(img);
  } else if (p.emoji) {
    a.classList.add("emoji");
    a.textContent = p.emoji;
    a.style.background = `hsl(${hue} 35% 28%)`;
  } else {
    a.textContent = (name || "?")[0].toUpperCase();
    a.style.background = `hsl(${hue} 45% 42%)`;
  }
  if (online) a.append(el("span", "dot"));
  return a;
}

function avatarOf(uid, fallbackUsername, opts = {}) {
  const a = avatarFromProfile(profileOf(uid), nameOf(uid, fallbackUsername), opts);
  if (opts.clickable !== false && uid) {
    a.classList.add("clickable");
    a.onclick = (e) => { e.stopPropagation(); showProfileCard(uid, fallbackUsername); };
  }
  return a;
}

function groupAvatar(name, icon) {
  const a = el("div", "avatar" + (icon ? " emoji" : ""), icon || "#");
  a.style.background = `hsl(${hueFor(name)} 40% 32%)`;
  return a;
}

function timeText(ms) {
  return new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function dayText(ms) {
  const d = new Date(ms);
  const today = new Date();
  const yesterday = new Date();
  yesterday.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return "Today";
  if (d.toDateString() === yesterday.toDateString()) return "Yesterday";
  return d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
}

const shortTime = (ms) => (dayText(ms) === "Today" ? timeText(ms) : dayText(ms));

function friendlyError(err) {
  const code = (err && err.code) || "";
  const text = code + " " + ((err && err.message) || "");
  if (code.includes("email-already-in-use")) return "That username is already taken.";
  if (/invalid-credential|wrong-password|user-not-found|invalid-login/.test(code)) return "Wrong username or password.";
  if (code.includes("weak-password")) return "Password needs at least 6 characters.";
  if (code.includes("too-many-requests")) return "Too many tries. Wait a minute and try again.";
  if (code.includes("requires-recent-login")) return "Please type your current password again.";
  if (code.includes("network-request-failed")) return "Can't reach the server. This network might be blocking it.";
  if (/permission/i.test(text)) return "You don't have permission to do that.";
  return (err && err.message) || "Something went wrong.";
}

// Runs an async action and shows any error as a toast instead of crashing.
function safely(action) {
  return (...args) => Promise.resolve().then(() => action(...args)).catch((err) => {
    console.error(err);
    toast(friendlyError(err));
  });
}

// "Click twice to confirm" for dangerous buttons.
function confirmClick(btn, question, action) {
  if (btn.dataset.sure) {
    delete btn.dataset.sure;
    return action();
  }
  const original = btn.textContent;
  btn.dataset.sure = "1";
  btn.textContent = question;
  setTimeout(() => { delete btn.dataset.sure; btn.textContent = original; }, 3500);
}

function showScreen(id) {
  for (const s of ["loadingScreen", "authScreen", "appScreen"]) $(s).hidden = s !== id;
}

const msgPath = (chatId, channelId) => (channelId ? `channelMessages/${chatId}/${channelId}` : `messages/${chatId}`);
const threadKey = (chatId, channelId) => `${chatId}/${channelId || "main"}`;
const isCurrent = (chatId, channelId) => !!current && current.chatId === chatId && current.channelId === channelId;
const sortedChannels = (s) => Object.entries((s && s.channels) || {}).sort((a, b) => (a[1].order || 0) - (b[1].order || 0));

// ============================== Log in / sign up ==============================
let authMode = "login";

function renderAuthMode() {
  const signup = authMode === "signup";
  $("authSubtitle").textContent = signup
    ? "Pick a username and password. Write your password down, because there's no reset!"
    : "Log in to chat with your friends.";
  $("authSubmit").textContent = signup ? "Create account" : "Log in";
  $("authSwitchText").textContent = signup ? "Already have an account?" : "New here?";
  $("authToggle").textContent = signup ? "Log in" : "Create an account";
  $("authPass").autocomplete = signup ? "new-password" : "current-password";
  $("authError").textContent = "";
}

$("authToggle").onclick = () => {
  authMode = authMode === "login" ? "signup" : "login";
  renderAuthMode();
};

$("authForm").onsubmit = async (e) => {
  e.preventDefault();
  const username = $("authUser").value.trim().toLowerCase();
  const password = $("authPass").value;
  if (!USERNAME_PATTERN.test(username)) {
    $("authError").textContent = "Usernames are 3–20 characters: letters, numbers and _ only.";
    return;
  }
  const email = `${username}@${EMAIL_DOMAIN}`;
  $("authSubmit").disabled = true;
  $("authError").textContent = "";
  try {
    if (authMode === "signup") await createUserWithEmailAndPassword(auth, email, password);
    else await signInWithEmailAndPassword(auth, email, password);
    $("authPass").value = "";
  } catch (err) {
    $("authError").textContent = friendlyError(err);
  }
  $("authSubmit").disabled = false;
};

// Firebase tells us whenever someone logs in or out (also right after the page loads).
onAuthStateChanged(auth, async (user) => {
  if (!user) {
    stopSession();
    me = null;
    authMode = "login";
    renderAuthMode();
    showScreen("authScreen");
    return;
  }
  try {
    let profile = await get(ref(db, `users/${user.uid}`));
    if (!profile.exists()) {
      // First login after signing up: save the username so friends can find you.
      const username = user.email.split("@")[0];
      await update(ref(db), {
        [`users/${user.uid}`]: { username, createdAt: serverTimestamp() },
        [`usernames/${username}`]: user.uid,
      });
      profile = await get(ref(db, `users/${user.uid}`));
    }
    me = { uid: user.uid, username: profile.val().username };
    startSession();
  } catch (err) {
    console.error(err);
    showScreen("authScreen");
    $("authError").textContent = "Couldn't load your profile: " + friendlyError(err);
  }
});

$("logoutBtn").onclick = safely(async () => {
  setTyping(false);
  const myPresence = ref(db, `presence/${me.uid}`);
  await onDisconnect(myPresence).cancel();
  await remove(myPresence);
  await signOut(auth);
});

// ============================== Session (while logged in) ==============================
function startSession() {
  stopSession();
  showHome();
  showTab("chats");
  showScreen("appScreen");
  renderMe();

  const listen = (path, callback) => sessionStops.push(onValue(ref(db, path), callback, (err) => console.warn(path, err)));
  sessionStartedAt = 0;

  listen(".info/serverTimeOffset", (snap) => {
    serverTimeOffset = snap.val() || 0;
    if (!sessionStartedAt) sessionStartedAt = serverNow();
  });

  // Online status: online while connected; the entry is deleted when you disconnect.
  const myPresence = ref(db, `presence/${me.uid}`);
  let bannerTimer;
  listen(".info/connected", (snap) => {
    const connected = snap.val() === true;
    clearTimeout(bannerTimer);
    if (connected) {
      $("connBanner").hidden = true;
      onDisconnect(myPresence).remove();
      set(myPresence, { online: true });
    } else {
      bannerTimer = setTimeout(() => ($("connBanner").hidden = false), 2500);
    }
  });

  listen("meta/latestVersion", (snap) => {
    $("updateBanner").hidden = !(snap.val() > APP_VERSION);
  });
  listen("presence", (snap) => {
    presence = snap.val() || {};
    renderAll();
  });
  listen("profiles", (snap) => {
    profiles = snap.val() || {};
    if (!profiles[me.uid] || profiles[me.uid].username !== me.username) {
      update(ref(db, `profiles/${me.uid}`), { username: me.username }).catch(() => {});
    }
    renderMe();
    renderAll();
    scheduleRender();
  });
  listen(`friends/${me.uid}`, (snap) => {
    friends = snap.val() || {};
    renderFriends();
  });
  listen(`friendRequests/${me.uid}`, (snap) => {
    requests = snap.val() || {};
    renderFriends();
    renderRail();
  });
  listen(`userChats/${me.uid}`, (snap) => {
    myChats = snap.val() || {};
    syncServerListeners();
    for (const [id, c] of Object.entries(myChats)) {
      if (c.type === "server" || c.lastSystem) {
        seenActivity[threadKey(id)] = c.lastTime;
        continue;
      }
      const who = nameOf(c.lastFrom, c.lastName);
      const title = c.type === "group" ? `${who} in ${c.name}` : who;
      noticeActivity(threadKey(id), c.lastTime, c.lastFrom, title, c.lastText || "", () => { showHome(); openChat(id); });
    }
    renderAll();
    if (current && !current.channelId && isUnread(myChats[current.chatId])) markRead();
  });

  handleInviteLink();
}

function stopSession() {
  closeChat();
  sessionStops.forEach((stop) => stop());
  sessionStops = [];
  Object.values(serverStops).forEach((stop) => stop());
  serverStops = {};
  friends = {}; requests = {}; presence = {}; profiles = {}; myChats = {}; servers = {};
  document.querySelectorAll("dialog[open]").forEach((d) => d.close());
  updateUnreadIndicators();
}

function renderAll() {
  if (!me) return;
  renderFriends();
  renderChatList();
  renderRail();
  renderServerPanel();
  renderChatHeader();
  if ($("infoDialog").open) renderGroupInfo();
  if ($("serverSettingsDialog").open) renderServerSettings();
}

function renderMe() {
  if (!me) return;
  const p = profileOf(me.uid);
  $("myAvatar").replaceChildren(avatarOf(me.uid, me.username, { size: "sm", clickable: false }));
  $("myName").textContent = nameOf(me.uid, me.username);
  $("myStatus").textContent = p.status || "@" + me.username;
}

// Keep one live listener per server you're in.
function syncServerListeners() {
  const wanted = Object.keys(myChats).filter((id) => myChats[id].type === "server");
  for (const id of wanted) {
    if (serverStops[id]) continue;
    serverStops[id] = onValue(ref(db, `chats/${id}`), (snap) => {
      const s = snap.val();
      if (!s) return serverGone(id);
      servers[id] = s;
      for (const [chId, ch] of sortedChannels(s)) {
        noticeActivity(threadKey(id, chId), ch.lastTime, ch.lastFrom,
          `${nameOf(ch.lastFrom, ch.lastName)} in #${ch.name} (${s.name})`, ch.lastText || "",
          () => openChannel(id, chId));
      }
      if (isCurrent(id, current && current.channelId) && current.channelId) {
        if (!s.channels || !s.channels[current.channelId]) {
          closeChat();
          if (view.serverId === id) autoOpenChannel(id);
        } else if (channelUnread(id, current.channelId, s.channels[current.channelId])) {
          markRead();
        }
      }
      renderAll();
    }, () => serverGone(id));
  }
  for (const id of Object.keys(serverStops)) {
    if (wanted.includes(id)) continue;
    serverStops[id]();
    delete serverStops[id];
    delete servers[id];
    if (current && current.chatId === id) closeChat();
    if (view.mode === "server" && view.serverId === id) showHome();
  }
}

// The server was deleted, or you were removed from it.
function serverGone(id) {
  const name = (servers[id] && servers[id].name) || (myChats[id] && myChats[id].name) || "a server";
  if (serverStops[id]) { serverStops[id](); delete serverStops[id]; }
  delete servers[id];
  if (current && current.chatId === id) closeChat();
  if (view.mode === "server" && view.serverId === id) showHome();
  if (myChats[id]) {
    remove(ref(db, `userChats/${me.uid}/${id}`)).catch(() => {});
    toast(`You're no longer in ${name}.`);
  }
}

// ============================== Home vs. server view ==============================
function showHome() {
  view = { mode: "home", serverId: null };
  $("homePanel").hidden = false;
  $("serverPanel").hidden = true;
  if (current && current.channelId) closeChat();
  renderRail();
}

function showServer(id) {
  if (current && current.chatId !== id) closeChat();
  view = { mode: "server", serverId: id };
  $("homePanel").hidden = true;
  $("serverPanel").hidden = false;
  renderServerPanel();
  renderRail();
  if (!current && !isNarrow()) autoOpenChannel(id);
}

function autoOpenChannel(id) {
  const s = servers[id];
  const channels = sortedChannels(s);
  if (!channels.length) return;
  const chId = channels.some(([c]) => c === lastChannel[id]) ? lastChannel[id] : channels[0][0];
  openChannel(id, chId);
}

$("homeBtn").onclick = () => { if (current && current.channelId) closeChat(); showHome(); };
$("addServerBtn").onclick = () => openNewServerDialog();

function renderRail() {
  if (!me) return;
  const rail = $("serverRail");
  rail.replaceChildren();
  const ids = Object.keys(myChats)
    .filter((id) => myChats[id].type === "server")
    .sort((a, b) => (myChats[a].joinedAt || 0) - (myChats[b].joinedAt || 0));
  for (const id of ids) {
    const s = servers[id] || {};
    const name = s.name || myChats[id].name || "Server";
    const icon = s.icon || myChats[id].icon;
    const active = view.mode === "server" && view.serverId === id;
    const btn = button("rail-btn" + (active ? " active" : "") + (!active && serverUnread(id) ? " unread" : ""),
      icon || name.slice(0, 2).toUpperCase(), () => showServer(id), name);
    if (!icon) { btn.style.background = `hsl(${hueFor(name)} 45% 35%)`; btn.style.fontSize = "16px"; }
    rail.append(btn);
  }
  $("homeBtn").classList.toggle("active", view.mode === "home");
  const homeCount = homeUnreadCount() + Object.keys(requests).length;
  $("homeBadge").hidden = homeCount === 0;
  $("homeBadge").textContent = homeCount > 9 ? "9+" : homeCount;
  updateUnreadIndicators();
}

// ============================== Unread counts, tab icon, notifications ==============================
function isUnread(c) {
  return !!(c && c.lastTime && c.lastFrom !== me.uid && !(c.read >= c.lastTime));
}

function channelUnread(serverId, chId, ch) {
  const read = (myChats[serverId] && myChats[serverId].read) || {};
  return !!(ch && ch.lastTime && ch.lastFrom !== me.uid && !(read[chId] >= ch.lastTime));
}

const lookingAt = (chatId, channelId) => isCurrent(chatId, channelId || null) && !document.hidden;

function serverUnread(id) {
  return sortedChannels(servers[id]).some(([chId, ch]) => channelUnread(id, chId, ch) && !lookingAt(id, chId));
}

function homeUnreadCount() {
  return Object.entries(myChats).filter(([id, c]) => c.type !== "server" && isUnread(c) && !lookingAt(id, null)).length;
}

function totalUnread() {
  const serverCount = Object.keys(myChats).filter((id) => myChats[id].type === "server" && serverUnread(id)).length;
  return homeUnreadCount() + serverCount + Object.keys(requests).length;
}

// Draws the 💬 tab icon, with a red badge when something is unread.
let lastBadge = -1;
function updateUnreadIndicators() {
  const count = me ? totalUnread() : 0;
  document.title = (count ? `(${count}) ` : "") + "ClassChat";
  if (count === lastBadge) return;
  lastBadge = count;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 64;
  const g = canvas.getContext("2d");
  g.textAlign = "center";
  g.textBaseline = "middle";
  g.font = "50px serif";
  g.fillText("💬", 30, 36);
  if (count > 0) {
    g.fillStyle = "#ff3b3b";
    g.beginPath();
    g.arc(45, 19, 18, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = "#fff";
    g.font = `bold ${count > 9 ? 20 : 26}px sans-serif`;
    g.fillText(count > 9 ? "9+" : String(count), 45, 21);
  }
  $("favicon").href = canvas.toDataURL("image/png");
}

// Called whenever a conversation's "newest message" changes. Alerts you if it's new to you.
function noticeActivity(key, lastTime, lastFrom, title, body, open) {
  const before = seenActivity[key];
  seenActivity[key] = lastTime;
  if (!lastTime || !sessionStartedAt) return;
  const isNew = before === undefined ? lastTime > sessionStartedAt : lastTime > before;
  if (!isNew || lastFrom === me.uid) return;
  const [chatId, thread] = key.split("/");
  if (lookingAt(chatId, thread === "main" ? null : thread)) return;
  alertNewMessage(title, body, open, key);
}

function alertNewMessage(title, body, open, tag) {
  if (settings.sound) beep();
  if (settings.notify && document.hidden && "Notification" in window && Notification.permission === "granted") {
    try {
      const n = new Notification(title, { body, tag, icon: $("favicon").href });
      n.onclick = () => { window.focus(); open(); n.close(); };
    } catch { /* some browsers don't allow pop-ups from files */ }
  }
}

// A short two-note "blip", made with code instead of a sound file.
let audioCtx = null;
function beep() {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    const t = audioCtx.currentTime;
    [[880, 0], [1320, 0.09]].forEach(([freq, delay]) => {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, t + delay);
      gain.gain.exponentialRampToValueAtTime(0.15, t + delay + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + delay + 0.18);
      osc.connect(gain).connect(audioCtx.destination);
      osc.start(t + delay);
      osc.stop(t + delay + 0.2);
    });
  } catch { /* no sound available */ }
}
// Browsers only allow sound after you've clicked something on the page.
document.addEventListener("pointerdown", () => {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === "suspended") audioCtx.resume();
  } catch { /* ignore */ }
});

document.addEventListener("visibilitychange", () => {
  if (!document.hidden) markRead();
  updateUnreadIndicators();
});

// ============================== Tabs ==============================
function showTab(name) {
  document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
  $("chatsPanel").hidden = name !== "chats";
  $("friendsPanel").hidden = name !== "friends";
}
document.querySelectorAll(".tab").forEach((b) => (b.onclick = () => showTab(b.dataset.tab)));

// ============================== Chat list (Home) ==============================
function previewText(c) {
  if (!c.lastText) return c.type === "group" ? "Group chat" : "Say hi!";
  if (c.lastSystem) return c.lastText;
  if (c.lastFrom === me.uid) return "You: " + c.lastText;
  return c.type === "group" ? `${nameOf(c.lastFrom, c.lastName)}: ${c.lastText}` : c.lastText;
}

function renderChatList() {
  if (!me) return;
  const list = $("chatList");
  list.replaceChildren();
  const ids = Object.keys(myChats)
    .filter((id) => myChats[id].type !== "server")
    .sort((a, b) => (myChats[b].lastTime || 0) - (myChats[a].lastTime || 0));
  if (!ids.length) list.append(el("p", "empty", "No chats yet. Add a friend and message them, or make a group!"));

  let unreadCount = 0;
  for (const id of ids) {
    const c = myChats[id];
    const open = isCurrent(id, null);
    const unread = isUnread(c) && !lookingAt(id, null);
    if (unread) unreadCount++;
    const row = button("row" + (open ? " active" : "") + (unread ? " unread" : ""), null, () => { showHome(); openChat(id); });
    const main = el("div", "row-main");
    const title = el("div", "row-title");
    const name = c.type === "dm" ? nameOf(c.with, c.name) : c.name || "Group";
    title.append(el("span", "name", name), el("span", "time muted small", c.lastTime ? shortTime(c.lastTime) : ""));
    main.append(title, el("div", "row-sub muted small", previewText(c)));
    const av = c.type === "dm" ? avatarOf(c.with, c.name, { online: isOnline(c.with), clickable: false }) : groupAvatar(name);
    row.append(av, main);
    if (unread) row.append(el("span", "unread-dot"));
    list.append(row);
  }
  $("chatsBadge").hidden = unreadCount === 0;
  $("chatsBadge").textContent = unreadCount;
}

// ============================== Friends ==============================
function renderFriends() {
  if (!me) return;
  const requestIds = Object.keys(requests);
  $("requestsSection").hidden = requestIds.length === 0;
  $("friendsBadge").hidden = requestIds.length === 0;
  $("friendsBadge").textContent = requestIds.length;
  const rl = $("requestList");
  rl.replaceChildren();
  for (const uid of requestIds) {
    const row = el("div", "row");
    row.append(
      avatarOf(uid, requests[uid].username),
      el("div", "row-main", nameOf(uid, requests[uid].username)),
      button("primary small", "Accept", safely(() => acceptRequest(uid))),
      button("ghost small", "Decline", safely(() => remove(ref(db, `friendRequests/${me.uid}/${uid}`)))),
    );
    rl.append(row);
  }

  // Friend list: online friends first, then alphabetical
  const fl = $("friendList");
  fl.replaceChildren();
  const ids = Object.keys(friends).sort((a, b) => isOnline(b) - isOnline(a) || nameOf(a).localeCompare(nameOf(b)));
  if (!ids.length) fl.append(el("p", "empty", "No friends yet. Type someone's username above to add them!"));
  for (const uid of ids) {
    const row = el("div", "row");
    const main = el("div", "row-main");
    const status = profileOf(uid).status;
    main.append(el("div", "name", nameOf(uid, friends[uid])), el("div", "muted small row-sub", status || (isOnline(uid) ? "online" : "offline")));
    const unfriend = button("ghost small", "✕", null, "Remove friend");
    unfriend.onclick = () => confirmClick(unfriend, "Remove?", () => safely(removeFriend)(uid));
    row.append(avatarOf(uid, friends[uid], { online: isOnline(uid) }), main, button("primary small", "Message", safely(() => openDM(uid))), unfriend);
    fl.append(row);
  }
}

$("addFriendForm").onsubmit = (e) => {
  e.preventDefault();
  safely(sendFriendRequest)($("addFriendInput").value);
};

async function sendFriendRequest(input) {
  const name = input.trim().toLowerCase().replace(/^@/, "");
  if (!name) return;
  if (!USERNAME_PATTERN.test(name)) return toast("Usernames only have letters, numbers and _.");
  if (name === me.username) return toast("That's you! 🙂");
  const found = await get(ref(db, `usernames/${name}`));
  if (!found.exists()) return toast(`Nobody is called "${name}". Check the spelling?`);
  const uid = found.val();
  $("addFriendInput").value = "";
  if (friends[uid]) return toast(`You're already friends with ${name}.`);
  if (requests[uid]) return acceptRequest(uid); // they already asked you
  await set(ref(db, `friendRequests/${uid}/${me.uid}`), { username: me.username, time: serverTimestamp() });
  toast(`Friend request sent to ${name}!`);
}

async function acceptRequest(uid) {
  const name = requests[uid].username;
  // One "update" writes all three places at once (both friend lists + delete the request).
  await update(ref(db), {
    [`friends/${me.uid}/${uid}`]: name,
    [`friends/${uid}/${me.uid}`]: me.username,
    [`friendRequests/${me.uid}/${uid}`]: null,
  });
  toast(`You and ${nameOf(uid, name)} are now friends!`);
}

async function removeFriend(uid) {
  await update(ref(db), { [`friends/${me.uid}/${uid}`]: null, [`friends/${uid}/${me.uid}`]: null });
}

// ============================== Profile cards ==============================
function showProfileCard(uid, fallbackUsername) {
  const p = profileOf(uid);
  const username = p.username || fallbackUsername || friends[uid] || "";
  $("pcAvatar").replaceChildren(avatarOf(uid, username, { size: "lg", online: isOnline(uid), clickable: false }));
  $("pcName").textContent = nameOf(uid, username);
  $("pcUsername").textContent = username ? "@" + username : "";
  $("pcStatus").textContent = p.status || "";
  $("pcStatus").hidden = !p.status;
  $("pcOnline").textContent = isOnline(uid) ? "🟢 online" : "offline";
  const action = $("pcActionBtn");
  action.hidden = false;
  if (uid === me.uid) {
    action.textContent = "Edit profile";
    action.onclick = () => { $("profileCardDialog").close(); openProfileDialog(); };
  } else if (friends[uid]) {
    action.textContent = "Message";
    action.onclick = () => { $("profileCardDialog").close(); safely(openDM)(uid); };
  } else if (username) {
    action.textContent = requests[uid] ? "Accept friend request" : "Add friend";
    action.onclick = () => { $("profileCardDialog").close(); safely(sendFriendRequest)(username); };
  } else {
    action.hidden = true;
  }
  $("profileCardDialog").showModal();
}

// ============================== DMs and groups ==============================
async function openDM(friendUid) {
  // A DM's id is both user ids in alphabetical order, so the two of you always share one DM.
  const id = "dm_" + [me.uid, friendUid].sort().join("_");
  if (!myChats[id]) {
    let exists = false;
    try { exists = (await get(ref(db, `chats/${id}`))).exists(); } catch { /* doesn't exist yet */ }
    if (!exists) {
      await set(ref(db, `chats/${id}`), {
        type: "dm",
        members: { [me.uid]: me.username, [friendUid]: friends[friendUid] },
        createdAt: serverTimestamp(),
      });
    }
    await update(ref(db, `userChats/${me.uid}/${id}`), {
      type: "dm", name: friends[friendUid], with: friendUid, lastTime: serverTimestamp(), lastFrom: me.uid,
    });
  }
  showHome();
  openChat(id);
}

async function createGroup(name, friendUids) {
  const id = push(ref(db, "chats")).key; // a new random id
  const members = { [me.uid]: me.username };
  for (const uid of friendUids) members[uid] = friends[uid];
  const chat = { type: "group", name, members, createdBy: me.uid, createdAt: serverTimestamp() };
  await set(ref(db, `chats/${id}`), chat);
  await postSystem(id, null, chat, "created the group");
  showHome();
  openChat(id);
}

// Invite codes work for both groups and servers.
async function joinWithCode(input) {
  const match = input.match(/join=([\w-]+)/);
  const code = (match ? match[1] : input).trim();
  if (!/^[\w-]{10,40}$/.test(code)) return toast("That doesn't look like an invite code.");

  let alreadyIn = false;
  try {
    alreadyIn = (await get(ref(db, `chats/${code}/members/${me.uid}`))).exists();
  } catch { /* not a member yet, so we can't read it */ }
  if (!alreadyIn) {
    try {
      await set(ref(db, `chats/${code}/members/${me.uid}`), me.username);
    } catch {
      return toast("That invite code doesn't work. Ask for a new one?");
    }
  }
  const chat = (await get(ref(db, `chats/${code}`))).val();
  if (chat.type === "server") {
    if (!myChats[code]) {
      await update(ref(db, `userChats/${me.uid}/${code}`), { type: "server", name: chat.name, icon: chat.icon || null, joinedAt: serverTimestamp() });
    }
    servers[code] = chat;
    const first = sortedChannels(chat)[0];
    if (!alreadyIn && first) await postSystem(code, first[0], chat, "joined the server");
    showServer(code);
    if (first && !current) openChannel(code, first[0]);
  } else {
    if (!alreadyIn) await postSystem(code, null, chat, "joined the group");
    showHome();
    openChat(code);
  }
}

async function addToGroup(uid) {
  const { chatId, data } = current;
  await set(ref(db, `chats/${chatId}/members/${uid}`), friends[uid]);
  const updated = { ...data, members: { ...data.members, [uid]: friends[uid] } };
  await postSystem(chatId, null, updated, `added ${nameOf(uid, friends[uid])}`);
}

async function leaveGroup() {
  const { chatId, data } = current;
  $("infoDialog").close();
  closeChat();
  await postSystem(chatId, null, data, "left the group");
  await remove(ref(db, `chats/${chatId}/members/${me.uid}`));
  await remove(ref(db, `userChats/${me.uid}/${chatId}`));
  toast(`You left ${data.name}.`);
}

// If the page was opened with an invite link (#join=...), join that group or server.
function handleInviteLink() {
  const match = location.hash.match(/join=([\w-]+)/);
  if (!match || !me) return;
  history.replaceState(null, "", location.pathname);
  safely(joinWithCode)(match[1]);
}
window.addEventListener("hashchange", handleInviteLink);

// ============================== Servers ==============================
async function createServer(name, icon) {
  const id = push(ref(db, "chats")).key;
  const generalId = push(ref(db, "chats")).key;
  const server = {
    type: "server", name, icon, owner: me.uid,
    members: { [me.uid]: me.username },
    channels: { [generalId]: { name: "general", order: 1 } },
    createdAt: serverTimestamp(),
  };
  await set(ref(db, `chats/${id}`), server);
  await update(ref(db, `userChats/${me.uid}/${id}`), { type: "server", name, icon, joinedAt: serverTimestamp() });
  servers[id] = server;
  await postSystem(id, generalId, server, "created the server");
  showServer(id);
  openChannel(id, generalId);
}

function slugify(text) {
  return text.toLowerCase().trim().replace(/\s+/g, "-").replace(/[^a-z0-9_-]/g, "").replace(/-+/g, "-").slice(0, 30);
}

async function saveChannel(serverId, channelId, rawName) {
  const name = slugify(rawName);
  if (!name) return toast("Channel names can use letters, numbers and dashes.");
  if (channelId) {
    await update(ref(db, `chats/${serverId}/channels/${channelId}`), { name });
  } else {
    const newId = push(ref(db, "chats")).key;
    await set(ref(db, `chats/${serverId}/channels/${newId}`), { name, order: Date.now() });
    openChannel(serverId, newId);
  }
}

async function deleteChannel(serverId, channelId) {
  if (sortedChannels(servers[serverId]).length <= 1) return toast("A server needs at least one channel.");
  await remove(ref(db, `channelMessages/${serverId}/${channelId}`));
  await remove(ref(db, `chats/${serverId}/channels/${channelId}`));
}

async function deleteServer(id, s) {
  // Remove it from everyone's list first, while you're still its owner.
  const updates = {};
  for (const uid of Object.keys(s.members || {})) updates[`userChats/${uid}/${id}`] = null;
  await update(ref(db), updates);
  await remove(ref(db, `channelMessages/${id}`));
  await remove(ref(db, `images/${id}`));
  await remove(ref(db, `chats/${id}`));
}

async function kickMember(serverId, uid) {
  const s = servers[serverId];
  await remove(ref(db, `chats/${serverId}/members/${uid}`));
  await remove(ref(db, `userChats/${uid}/${serverId}`));
  const first = sortedChannels(s)[0];
  if (first) await postSystem(serverId, first[0], servers[serverId] || s, `removed ${nameOf(uid, s.members[uid])}`);
}

async function leaveServer(id) {
  const s = servers[id];
  const first = sortedChannels(s)[0];
  $("serverSettingsDialog").close();
  closeChat();
  showHome();
  if (first) await postSystem(id, first[0], s, "left the server");
  await remove(ref(db, `chats/${id}/members/${me.uid}`));
  await remove(ref(db, `userChats/${me.uid}/${id}`));
  toast(`You left ${s.name}.`);
}

function renderServerPanel() {
  if (view.mode !== "server" || !me) return;
  const id = view.serverId;
  const s = servers[id];
  const entry = myChats[id] || {};
  $("serverName").textContent = `${(s && s.icon) || entry.icon || ""} ${(s && s.name) || entry.name || "Server"}`.trim();
  $("addChannelBtn").hidden = !(s && s.owner === me.uid);
  const list = $("channelList");
  list.replaceChildren();
  if (!s) return list.append(el("p", "empty", "Loading…"));
  for (const [chId, ch] of sortedChannels(s)) {
    const open = isCurrent(id, chId);
    const unread = channelUnread(id, chId, ch) && !lookingAt(id, chId);
    const b = button("channel" + (open ? " active" : "") + (unread ? " unread" : ""), null, () => openChannel(id, chId));
    b.append(el("span", "hash", "#"), el("span", "", ch.name));
    if (unread) b.append(el("span", "unread-dot"));
    list.append(b);
  }
}

$("addChannelBtn").onclick = () => openChannelDialog(view.serverId, null);
$("serverSettingsBtn").onclick = () => {
  renderServerSettings();
  $("serverSettingsDialog").showModal();
};

let channelDialogTarget = null;
function openChannelDialog(serverId, channelId) {
  channelDialogTarget = { serverId, channelId };
  const ch = channelId && servers[serverId] && servers[serverId].channels[channelId];
  $("channelDialogTitle").textContent = channelId ? "Rename channel" : "New channel";
  $("channelNameInput").value = ch ? ch.name : "";
  $("channelDialog").showModal();
}
$("channelForm").onsubmit = (e) => {
  e.preventDefault();
  $("channelDialog").close();
  const { serverId, channelId } = channelDialogTarget;
  safely(saveChannel)(serverId, channelId, $("channelNameInput").value);
};

function renderServerSettings() {
  const id = view.serverId;
  const s = servers[id];
  if (!s) return;
  const owner = s.owner === me.uid;
  $("ssName").textContent = `${s.icon || ""} ${s.name}`.trim();
  $("ssInvite").textContent = id;
  $("ssOwnerSection").hidden = !owner;

  if (owner) {
    if (document.activeElement !== $("ssRenameInput")) $("ssRenameInput").value = s.name;
    const picker = $("ssIconPicker");
    picker.replaceChildren();
    for (const icon of SERVER_ICONS) {
      picker.append(button(icon === s.icon ? "selected" : "", icon,
        safely(() => set(ref(db, `chats/${id}/icon`), icon)), "Use this icon"));
    }
    const cl = $("ssChannelList");
    cl.replaceChildren();
    for (const [chId, ch] of sortedChannels(s)) {
      const row = el("div", "row");
      const del = button("ghost small", "🗑", null, "Delete channel");
      del.onclick = () => confirmClick(del, "Delete?", () => safely(deleteChannel)(id, chId));
      row.append(el("div", "row-main", "# " + ch.name), button("ghost small", "✏️", () => openChannelDialog(id, chId), "Rename"), del);
      cl.append(row);
    }
    const addRow = el("div", "row");
    addRow.append(button("ghost small", "+ Add channel", () => openChannelDialog(id, null)));
    cl.append(addRow);
  }

  const ml = $("ssMemberList");
  ml.replaceChildren();
  const memberIds = Object.keys(s.members || {}).sort((a, b) => isOnline(b) - isOnline(a));
  for (const uid of memberIds) {
    const row = el("div", "row");
    const main = el("div", "row-main");
    const label = nameOf(uid, s.members[uid]) + (uid === me.uid ? " (you)" : "") + (uid === s.owner ? " 👑" : "");
    main.append(el("div", "name", label), el("div", "muted small", isOnline(uid) ? "online" : "offline"));
    row.append(avatarOf(uid, s.members[uid], { online: isOnline(uid) }), main);
    if (owner && uid !== me.uid) {
      const kick = button("ghost small", "Remove", null, "Remove from server");
      kick.onclick = () => confirmClick(kick, "Sure?", () => safely(kickMember)(id, uid));
      row.append(kick);
    }
    ml.append(row);
  }

  const al = $("ssAddList");
  al.replaceChildren();
  const addable = Object.keys(friends).filter((uid) => !s.members[uid]);
  $("ssAddSection").hidden = addable.length === 0;
  for (const uid of addable) {
    const row = el("div", "row");
    row.append(avatarOf(uid, friends[uid]), el("div", "row-main", nameOf(uid, friends[uid])),
      button("primary small", "Add", safely(async () => {
        await set(ref(db, `chats/${id}/members/${uid}`), friends[uid]);
        await update(ref(db, `userChats/${uid}/${id}`), { type: "server", name: s.name, icon: s.icon || null, joinedAt: serverTimestamp() });
        const first = sortedChannels(s)[0];
        if (first) await postSystem(id, first[0], servers[id], `added ${nameOf(uid, friends[uid])}`);
      })));
    al.append(row);
  }

  const leave = $("ssLeaveBtn");
  leave.textContent = owner ? "Delete server" : "Leave server";
  delete leave.dataset.sure;
  leave.onclick = () => confirmClick(leave, owner ? "Click again to delete it forever" : "Click again to leave",
    owner
      ? () => safely(async () => { $("serverSettingsDialog").close(); closeChat(); showHome(); await deleteServer(id, s); toast(`Deleted ${s.name}.`); })()
      : () => safely(leaveServer)(id));
}

$("ssRenameForm").onsubmit = (e) => {
  e.preventDefault();
  const name = $("ssRenameInput").value.trim();
  if (name) safely(() => set(ref(db, `chats/${view.serverId}/name`), name).then(() => toast("Server renamed!")))();
};
$("ssCopyBtn").onclick = () => copyText($("ssInvite").textContent, "Invite code copied! Send it to your friends.");

// ============================== The open conversation ==============================
function openChat(id) {
  openThread(id, null);
}

function openChannel(serverId, channelId) {
  lastChannel[serverId] = channelId;
  if (view.mode !== "server" || view.serverId !== serverId) {
    view = { mode: "server", serverId };
    $("homePanel").hidden = true;
    $("serverPanel").hidden = false;
  }
  openThread(serverId, channelId);
}

function openThread(chatId, channelId) {
  closeChat();
  current = { chatId, channelId, data: channelId ? servers[chatId] : null, stops: [] };
  msgs = new Map();
  imageEls = new Map();
  replyTo = null; editingId = null; pickerOpenFor = null; actionsOpenFor = null;
  updateComposeBar();
  $("messages").replaceChildren();
  $("typingLine").textContent = "";
  $("emptyState").hidden = true;
  $("chatView").hidden = false;
  $("chatPane").classList.add("open");
  renderChatHeader();

  if (!channelId) {
    current.stops.push(onValue(ref(db, `chats/${chatId}`), (snap) => {
      if (!isCurrent(chatId, null)) return;
      current.data = snap.val();
      renderChatHeader();
      scheduleRender();
      if ($("infoDialog").open) renderGroupInfo();
    }, () => {
      toast("You're not in that chat anymore.");
      closeChat();
    }));
  }

  // Messages: load the newest ones, then hear about every new, edited or deleted message.
  const q = query(ref(db, msgPath(chatId, channelId)), limitToLast(MESSAGE_LIMIT));
  const mine = () => isCurrent(chatId, channelId);
  current.stops.push(onChildAdded(q, (snap) => { if (!mine()) return; msgs.set(snap.key, snap.val()); scheduleRender(); markRead(); }, () => {}));
  current.stops.push(onChildChanged(q, (snap) => { if (!mine()) return; msgs.set(snap.key, snap.val()); scheduleRender(); }, () => {}));
  current.stops.push(onChildRemoved(q, (snap) => { if (!mine()) return; msgs.delete(snap.key); scheduleRender(); }, () => {}));
  current.stops.push(onValue(ref(db, `typing/${chatId}/${channelId || "main"}`), (snap) => {
    if (mine()) renderTyping(snap.val() || {});
  }, () => {}));

  scheduleRender();
  markRead();
  renderChatList();
  renderServerPanel();
  renderRail();
  if (!isNarrow()) $("msgInput").focus();
}

function closeChat() {
  if (!current) return;
  setTyping(false);
  current.stops.forEach((stop) => stop());
  current = null;
  msgs = new Map();
  $("chatView").hidden = true;
  $("emptyState").hidden = false;
  $("chatPane").classList.remove("open");
  if (me) { renderChatList(); renderServerPanel(); renderRail(); }
}
$("backBtn").onclick = closeChat;

function chatType() {
  if (!current) return null;
  if (current.channelId) return "channel";
  return (current.data && current.data.type) || (myChats[current.chatId] && myChats[current.chatId].type);
}

function renderChatHeader() {
  if (!current || !me) return;
  const type = chatType();
  const info = $("chatInfoBtn");
  info.hidden = false;
  if (type === "channel") {
    const s = servers[current.chatId] || {};
    const ch = (s.channels && s.channels[current.channelId]) || {};
    $("chatName").textContent = "# " + (ch.name || "");
    $("chatSub").textContent = s.name || "";
    $("chatAvatar").replaceChildren(el("div", "channel-avatar", "#"));
    info.textContent = "Server";
    info.onclick = () => { renderServerSettings(); $("serverSettingsDialog").showModal(); };
  } else if (type === "group") {
    const entry = myChats[current.chatId] || {};
    const data = current.data || {};
    const name = data.name || entry.name || "Group";
    const memberIds = Object.keys(data.members || {});
    const count = memberIds.length;
    $("chatName").textContent = name;
    $("chatSub").textContent = count ? `${count} member${count === 1 ? "" : "s"} · ${memberIds.filter(isOnline).length} online` : "";
    $("chatAvatar").replaceChildren(groupAvatar(name));
    info.textContent = "Group info";
    info.onclick = () => { renderGroupInfo(); $("infoDialog").showModal(); };
  } else {
    const entry = myChats[current.chatId] || {};
    const data = current.data;
    const other = entry.with || (data && Object.keys(data.members || {}).find((u) => u !== me.uid));
    const fallback = entry.name || (data && data.members && data.members[other]);
    $("chatName").textContent = nameOf(other, fallback);
    const status = profileOf(other).status;
    $("chatSub").textContent = [isOnline(other) ? "online" : "offline", status].filter(Boolean).join(" · ");
    $("chatAvatar").replaceChildren(avatarOf(other, fallback, { online: isOnline(other) }));
    info.textContent = "Profile";
    info.onclick = () => showProfileCard(other, fallback);
  }
}

// ---------- drawing the messages ----------
let renderQueued = false;
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; renderMessages(); });
}

function renderMessages() {
  if (!current || !me) return;
  const box = $("messages");
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 150;
  const oldScroll = box.scrollTop;
  const type = chatType();
  const showNames = type === "group" || type === "channel";
  const frag = document.createDocumentFragment();
  const ids = [...msgs.keys()].sort(); // message ids sort in the order they were sent

  if (!ids.length) {
    const ch = type === "channel" && servers[current.chatId] && servers[current.chatId].channels[current.channelId];
    frag.append(el("div", "system-msg", ch ? `This is the start of #${ch.name}. Say hi! 👋` : "No messages yet. Say hi! 👋"));
  }
  let lastDay = null, lastSender = null, lastTime = 0;
  for (const id of ids) {
    const m = msgs.get(id);
    if (!m || !m.uid) continue;
    const time = typeof m.time === "number" ? m.time : Date.now();
    const day = dayText(time);
    if (day !== lastDay) {
      frag.append(el("div", "day-sep", day));
      lastDay = day;
      lastSender = null;
    }
    if (m.system) {
      frag.append(el("div", "system-msg", `${m.uid === me.uid ? "You" : nameOf(m.uid, m.name)} ${m.text}`));
      lastSender = null;
      continue;
    }
    // Messages from the same person within 5 minutes stack together.
    const continued = lastSender === m.uid && time - lastTime < 5 * 60 * 1000 && !m.replyTo;
    frag.append(buildMessage(id, m, time, continued, showNames));
    lastSender = m.uid;
    lastTime = time;
  }
  box.replaceChildren(frag);
  box.scrollTop = nearBottom || justSent ? box.scrollHeight : oldScroll;
  justSent = false;
}

function buildMessage(id, m, time, continued, showNames) {
  const mine = m.uid === me.uid;
  const row = el("div", "msg" + (mine ? " mine" : "") + (continued ? " continued" : "") + (showNames ? " has-avatar" : "")
    + (actionsOpenFor === id ? " show-actions" : "") + (flashId === id ? " flash" : ""));
  row.dataset.id = id;

  if (showNames) {
    const slot = el("div", "avatar-slot");
    if (!mine && !continued) slot.append(avatarOf(m.uid, m.name, { size: "sm" }));
    row.append(slot);
  }

  const body = el("div", "msg-body");
  const bubble = el("div", "bubble" + (m.image ? " has-image" : ""));
  if (showNames && !mine && !continued) {
    const sender = el("div", "sender", nameOf(m.uid, m.name));
    sender.style.color = `hsl(${hueFor(profileOf(m.uid).username || m.name)} 75% 68%)`;
    sender.onclick = (e) => { e.stopPropagation(); showProfileCard(m.uid, m.name); };
    bubble.append(sender);
  }
  if (m.replyTo) {
    const quote = el("div", "quote");
    quote.append(el("div", "quote-name", nameOf(m.replyTo.uid, m.replyTo.name)), el("div", "quote-text", m.replyTo.text || ""));
    quote.onclick = (e) => { e.stopPropagation(); jumpTo(m.replyTo.id); };
    bubble.append(quote);
  }
  if (m.image) bubble.append(imageElement(id, m.image));
  if (m.text) bubble.append(el("span", "text", m.text));
  if (m.edited) bubble.append(el("span", "edited", "(edited)"));
  bubble.append(el("span", "stamp", timeText(time)));
  body.append(bubble);

  // Reaction chips: 👍 2
  const reactions = m.reactions || {};
  const used = Object.keys(REACTIONS).filter((k) => reactions[k] && Object.keys(reactions[k]).length);
  if (used.length) {
    const wrap = el("div", "reactions");
    for (const key of used) {
      const uids = Object.keys(reactions[key]);
      const chip = button("reaction" + (reactions[key][me.uid] ? " mine" : ""), `${REACTIONS[key]} ${uids.length}`,
        () => toggleReaction(id, key), uids.map((u) => nameOf(u)).join(", "));
      wrap.append(chip);
    }
    body.append(wrap);
  }
  row.append(body);

  // Hover toolbar: react, reply, edit, delete
  const bar = el("div", "msg-actions");
  bar.append(button("", "😀", () => { pickerOpenFor = pickerOpenFor === id ? null : id; scheduleRender(); }, "React"));
  bar.append(button("", "↩️", () => startReply(id), "Reply"));
  if (mine && m.text) bar.append(button("", "✏️", () => startEdit(id), "Edit"));
  const server = current.channelId && servers[current.chatId];
  if (mine || (server && server.owner === me.uid)) {
    bar.append(button("", pendingDelete === id ? "Delete?" : "🗑️", () => {
      if (pendingDelete === id) { pendingDelete = null; safely(deleteMessage)(id); return; }
      pendingDelete = id;
      scheduleRender();
      setTimeout(() => { if (pendingDelete === id) { pendingDelete = null; scheduleRender(); } }, 3000);
    }, "Delete"));
  }
  body.append(bar);

  if (pickerOpenFor === id) {
    const picker = el("div", "react-picker");
    for (const [key, emoji] of Object.entries(REACTIONS)) {
      picker.append(button("", emoji, () => { pickerOpenFor = null; toggleReaction(id, key); }, key));
    }
    row.append(picker);
  }

  // On phones there's no hover, so tapping a message shows its toolbar.
  row.addEventListener("click", (e) => {
    if (!isNarrow() || e.target.closest("button, .quote, img, .sender, .avatar")) return;
    actionsOpenFor = actionsOpenFor === id ? null : id;
    scheduleRender();
  });
  return row;
}

// Close the reaction picker when clicking anywhere else.
document.addEventListener("click", (e) => {
  if (pickerOpenFor && !e.target.closest(".react-picker, .msg-actions")) {
    pickerOpenFor = null;
    scheduleRender();
  }
});

function jumpTo(id) {
  const target = $("messages").querySelector(`[data-id="${CSS.escape(id)}"]`);
  if (!target) return toast("That message is too old to show.");
  target.scrollIntoView({ block: "center", behavior: "smooth" });
  flashId = id;
  scheduleRender();
  setTimeout(() => { flashId = null; scheduleRender(); }, 1500);
}

function renderTyping(typers) {
  const names = Object.keys(typers).filter((uid) => uid !== me.uid).map((uid) => nameOf(uid));
  $("typingLine").textContent =
    names.length === 0 ? "" :
    names.length === 1 ? `${names[0]} is typing…` :
    names.length === 2 ? `${names[0]} and ${names[1]} are typing…` :
    "Several people are typing…";
}

// ---------- sending ----------
function previewOf(m) {
  return (m.text || (m.image ? (m.image.gif ? "GIF" : "📷 Photo") : "")).slice(0, 100);
}

function chatDataFor(chatId, channelId) {
  return channelId ? servers[chatId] : (isCurrent(chatId, null) && current.data) || null;
}

async function sendMessage(fields, thread = current) {
  const { chatId, channelId } = thread;
  const chat = chatDataFor(chatId, channelId);
  if (!chat) throw new Error("This chat is still loading. Try again in a second.");
  const message = { uid: me.uid, name: me.username, time: serverTimestamp() };
  for (const key of ["text", "image", "replyTo"]) if (fields[key]) message[key] = fields[key];
  await push(ref(db, msgPath(chatId, channelId)), message);
  await updatePreviews(chatId, channelId, chat, previewOf(message), false);
}

async function postSystem(chatId, channelId, chat, text) {
  await push(ref(db, msgPath(chatId, channelId)), { uid: me.uid, name: me.username, text, system: true, time: serverTimestamp() });
  await updatePreviews(chatId, channelId, chat, `${nameOf(me.uid, me.username)} ${text}`, true);
}

// Update the "newest message" info that chat lists, unread dots and notifications use.
async function updatePreviews(chatId, channelId, chat, preview, system) {
  const myName = nameOf(me.uid, me.username).slice(0, 40);
  if (channelId) {
    await update(ref(db, `chats/${chatId}/channels/${channelId}`), {
      lastTime: serverTimestamp(), lastFrom: me.uid, lastName: myName, lastText: preview.slice(0, 120),
    });
    return;
  }
  const updates = {};
  const memberIds = Object.keys(chat.members || {});
  for (const uid of memberIds) {
    const base = `userChats/${uid}/${chatId}/`;
    if (chat.type === "dm") {
      const other = memberIds.find((m) => m !== uid);
      updates[base + "name"] = chat.members[other];
      updates[base + "with"] = other;
    } else {
      updates[base + "name"] = chat.name;
    }
    updates[base + "type"] = chat.type;
    updates[base + "lastText"] = preview.slice(0, 120);
    updates[base + "lastFrom"] = me.uid;
    updates[base + "lastName"] = myName;
    updates[base + "lastSystem"] = system;
    updates[base + "lastTime"] = serverTimestamp();
  }
  await update(ref(db), updates);
}

$("composer").onsubmit = (e) => {
  e.preventDefault();
  if (!current) return;
  const text = $("msgInput").value.trim();
  if (editingId) {
    const id = editingId;
    cancelCompose();
    $("msgInput").value = "";
    if (text && text !== (msgs.get(id) || {}).text) safely(editMessage)(id, text);
    return;
  }
  if (!text) return;
  const reply = replyTo ? replyFields(replyTo) : null;
  $("msgInput").value = "";
  cancelCompose();
  setTyping(false);
  justSent = true;
  safely(sendMessage)({ text, replyTo: reply });
};

$("msgInput").addEventListener("input", () => setTyping(!editingId && $("msgInput").value.length > 0));
$("msgInput").addEventListener("keydown", (e) => {
  if (e.key === "Escape" && (replyTo || editingId)) {
    if (editingId) $("msgInput").value = "";
    cancelCompose();
  }
});

// ---------- typing indicator ----------
let typingTimer = null;
let typingPath = null; // where we last said "I'm typing"
function setTyping(on) {
  clearTimeout(typingTimer);
  if (on && current) {
    const path = `typing/${current.chatId}/${current.channelId || "main"}/${me.uid}`;
    typingTimer = setTimeout(() => setTyping(false), 3000);
    if (typingPath === path) return;
    if (typingPath) setTyping(false);
    typingPath = path;
    onDisconnect(ref(db, path)).remove().catch(() => {});
    set(ref(db, path), true).catch(() => {});
  } else if (typingPath) {
    const path = typingPath;
    typingPath = null;
    remove(ref(db, path)).catch(() => {});
    onDisconnect(ref(db, path)).cancel().catch(() => {});
  }
}

// ---------- replies, edits, deletes, reactions ----------
function replyFields({ id, m }) {
  return { id, uid: m.uid, name: m.name, text: previewOf(m) || "message" };
}

function startReply(id) {
  const m = msgs.get(id);
  if (!m) return;
  editingId = null;
  replyTo = { id, m };
  updateComposeBar();
  $("msgInput").focus();
}

function startEdit(id) {
  const m = msgs.get(id);
  if (!m) return;
  replyTo = null;
  editingId = id;
  $("msgInput").value = m.text || "";
  updateComposeBar();
  $("msgInput").focus();
}

function cancelCompose() {
  replyTo = null;
  editingId = null;
  updateComposeBar();
}
$("composeBarCancel").onclick = () => {
  if (editingId) $("msgInput").value = "";
  cancelCompose();
};

function updateComposeBar() {
  const bar = $("composeBar");
  if (editingId) {
    bar.hidden = false;
    $("composeBarTitle").textContent = "Editing your message";
    $("composeBarSnippet").textContent = "Press Enter to save, Esc to cancel";
  } else if (replyTo) {
    bar.hidden = false;
    $("composeBarTitle").textContent = `Replying to ${nameOf(replyTo.m.uid, replyTo.m.name)}`;
    $("composeBarSnippet").textContent = previewOf(replyTo.m);
  } else {
    bar.hidden = true;
  }
}

async function editMessage(id, text) {
  await update(ref(db, `${msgPath(current.chatId, current.channelId)}/${id}`), { text, edited: true });
}

async function deleteMessage(id) {
  const m = msgs.get(id);
  const { chatId, channelId } = current;
  await remove(ref(db, `${msgPath(chatId, channelId)}/${id}`));
  if (m && m.image && m.image.id) await remove(ref(db, `images/${chatId}/${m.image.id}`)).catch(() => {});
}

function toggleReaction(id, key) {
  const m = msgs.get(id);
  const already = !!(m && m.reactions && m.reactions[key] && m.reactions[key][me.uid]);
  const path = `${msgPath(current.chatId, current.channelId)}/${id}/reactions/${key}/${me.uid}`;
  safely(() => set(ref(db, path), already ? null : true))();
}

// ============================== Images and GIFs ==============================
function readAsDataURL(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error("Couldn't read that file."));
    reader.readAsDataURL(file);
  });
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("That image couldn't be opened."));
    img.src = src;
  });
}

// Shrinks photos so they upload fast. GIFs are sent as-is so they keep moving.
async function prepareImage(file) {
  const dataUrl = await readAsDataURL(file);
  const img = await loadImage(dataUrl);
  const w = img.naturalWidth, h = img.naturalHeight;
  if (file.type === "image/gif") {
    if (file.size > MAX_GIF_BYTES) throw new Error("That GIF is too big (the limit is 2 MB).");
    return { data: dataUrl, w, h, gif: true };
  }
  const scale = Math.min(1, MAX_IMAGE_SIDE / Math.max(w, h));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(w * scale);
  canvas.height = Math.round(h * scale);
  canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
  let out = canvas.toDataURL("image/webp", 0.82);
  if (!out.startsWith("data:image/webp")) out = canvas.toDataURL("image/jpeg", 0.82);
  return { data: out, w: canvas.width, h: canvas.height, gif: false };
}

async function sendImageFile(file) {
  if (!current) return;
  if (!file.type.startsWith("image/")) return toast("That isn't an image.");
  const thread = { chatId: current.chatId, channelId: current.channelId };
  toast(file.type === "image/gif" ? "Sending GIF…" : "Sending image…");
  const picture = await prepareImage(file);
  const imageId = push(ref(db, `images/${thread.chatId}`)).key;
  await set(ref(db, `images/${thread.chatId}/${imageId}`), { uid: me.uid, data: picture.data });
  imageCache.set(imageId, picture.data);
  const caption = isCurrent(thread.chatId, thread.channelId) ? $("msgInput").value.trim() : "";
  if (caption) $("msgInput").value = "";
  const reply = replyTo ? replyFields(replyTo) : null;
  cancelCompose();
  justSent = true;
  await sendMessage({ text: caption, image: { id: imageId, w: picture.w, h: picture.h, gif: picture.gif }, replyTo: reply }, thread);
  $("toast").hidden = true;
}

function imageElement(msgId, image) {
  const src = image.url ? (GIPHY_URL.test(image.url) ? image.url : "") : imageCache.get(image.id) || "";
  const cached = imageEls.get(msgId);
  if (cached && cached.shownSrc === src) return cached;
  const img = el("img", "msg-image");
  img.shownSrc = src;
  imageEls.set(msgId, img);
  img.alt = image.gif ? "GIF" : "Photo";
  if (image.w && image.h) {
    const s = Math.min(1, 280 / image.w, 320 / image.h); // reserve space so the chat doesn't jump
    img.width = Math.round(image.w * s);
    img.height = Math.round(image.h * s);
  }
  if (src) img.src = src;
  else if (image.id) { img.classList.add("loading"); loadImageData(current.chatId, image.id); }
  img.onclick = (e) => {
    e.stopPropagation();
    if (!img.src) return;
    $("imageViewerImg").src = img.src;
    $("imageViewer").showModal();
  };
  return img;
}

async function loadImageData(chatId, imageId) {
  if (imageLoading.has(imageId)) return;
  imageLoading.add(imageId);
  try {
    const snap = await get(ref(db, `images/${chatId}/${imageId}`));
    if (snap.exists()) {
      imageCache.set(imageId, snap.val().data);
      if (current && current.chatId === chatId) scheduleRender();
    }
  } catch { /* image was deleted */ }
}

$("imageViewer").onclick = () => $("imageViewer").close();
$("imageBtn").onclick = () => $("imageInput").click();
$("imageInput").onchange = () => {
  const file = $("imageInput").files[0];
  $("imageInput").value = "";
  if (file) safely(sendImageFile)(file);
};

// Paste a picture into the message box to send it.
$("msgInput").addEventListener("paste", (e) => {
  const file = [...((e.clipboardData && e.clipboardData.files) || [])].find((f) => f.type.startsWith("image/"));
  if (file) {
    e.preventDefault();
    safely(sendImageFile)(file);
  }
});

// Drag and drop a picture onto the chat to send it.
let dragDepth = 0;
$("chatPane").addEventListener("dragenter", (e) => {
  if (!current || !e.dataTransfer.types.includes("Files")) return;
  dragDepth++;
  $("dropHint").hidden = false;
});
$("chatPane").addEventListener("dragleave", () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) $("dropHint").hidden = true;
});
$("chatPane").addEventListener("dragover", (e) => { if (current) e.preventDefault(); });
$("chatPane").addEventListener("drop", (e) => {
  e.preventDefault();
  dragDepth = 0;
  $("dropHint").hidden = true;
  const file = [...e.dataTransfer.files].find((f) => f.type.startsWith("image/"));
  if (file) safely(sendImageFile)(file);
});

// ---------- GIF search (GIPHY) ----------
let gifSearchTimer = null;
$("gifBtn").onclick = () => {
  $("gifSearch").value = "";
  $("gifSearch").hidden = !GIPHY_API_KEY;
  $("gifDialog").showModal();
  loadGifs("");
  if (GIPHY_API_KEY) $("gifSearch").focus();
};
$("gifUploadBtn").onclick = () => {
  $("gifDialog").close();
  $("imageInput").click();
};
$("gifSearch").addEventListener("input", () => {
  clearTimeout(gifSearchTimer);
  gifSearchTimer = setTimeout(() => loadGifs($("gifSearch").value.trim()), 350);
});

async function loadGifs(q) {
  const box = $("gifResults");
  if (!GIPHY_API_KEY) {
    box.replaceChildren(el("p", "empty", "GIF search isn't turned on yet. You can still upload a GIF file from your computer, or paste one into the message box."));
    return;
  }
  box.replaceChildren(el("p", "empty", "Loading…"));
  try {
    const endpoint = q ? "search" : "trending";
    const url = `https://api.giphy.com/v1/gifs/${endpoint}?api_key=${GIPHY_API_KEY}&limit=24&rating=pg${q ? "&q=" + encodeURIComponent(q) : ""}`;
    const json = await (await fetch(url)).json();
    if ($("gifSearch").value.trim() !== q) return; // a newer search started
    box.replaceChildren();
    const results = (json.data || []).map((g) => g.images && g.images.fixed_width).filter((i) => i && i.url);
    if (!results.length) box.append(el("p", "empty", "No GIFs found."));
    for (const gif of results) {
      const img = el("img");
      img.src = gif.url;
      img.loading = "lazy";
      img.onclick = () => {
        $("gifDialog").close();
        const reply = replyTo ? replyFields(replyTo) : null;
        cancelCompose();
        justSent = true;
        safely(sendMessage)({ image: { url: gif.url, w: Number(gif.width), h: Number(gif.height), gif: true }, replyTo: reply });
      };
      box.append(img);
    }
  } catch {
    box.replaceChildren(el("p", "empty", "Couldn't load GIFs. GIPHY might be blocked on this network, but you can still upload a GIF file."));
  }
}

// ============================== Group info pop-up ==============================
function inviteCodeFor(id) {
  return id;
}

async function copyText(text, message) {
  try {
    await navigator.clipboard.writeText(text);
    toast(message);
  } catch {
    toast(text);
  }
}

function renderGroupInfo() {
  const data = current && current.data;
  if (!data) return;
  $("infoName").textContent = data.name;
  $("inviteLink").textContent = inviteCodeFor(current.chatId);
  $("inviteHint").textContent = "To invite people, send them this code. They click \"Join with code\" and paste it:";

  const ml = $("memberList");
  ml.replaceChildren();
  const memberIds = Object.keys(data.members || {}).sort((a, b) => isOnline(b) - isOnline(a));
  for (const uid of memberIds) {
    const row = el("div", "row");
    const main = el("div", "row-main");
    main.append(
      el("div", "name", nameOf(uid, data.members[uid]) + (uid === me.uid ? " (you)" : "")),
      el("div", "muted small", isOnline(uid) ? "online" : "offline"),
    );
    row.append(avatarOf(uid, data.members[uid], { online: isOnline(uid) }), main);
    ml.append(row);
  }

  const al = $("addList");
  al.replaceChildren();
  const addable = Object.keys(friends).filter((uid) => !data.members[uid]);
  $("addSection").hidden = addable.length === 0;
  for (const uid of addable) {
    const row = el("div", "row");
    row.append(avatarOf(uid, friends[uid]), el("div", "row-main", nameOf(uid, friends[uid])),
      button("primary small", "Add", safely(() => addToGroup(uid))));
    al.append(row);
  }
}

$("copyInviteBtn").onclick = () => copyText(inviteCodeFor(current.chatId), "Invite code copied! Send it to your friends.");
$("leaveBtn").onclick = () => confirmClick($("leaveBtn"), "Click again to leave", () => safely(leaveGroup)());

// Remember when you last looked at this conversation (that's how unread dots work).
let readTimer;
function markRead() {
  clearTimeout(readTimer);
  readTimer = setTimeout(() => {
    if (!current || document.hidden || !myChats[current.chatId]) return;
    const { chatId, channelId } = current;
    const path = channelId ? `userChats/${me.uid}/${chatId}/read/${channelId}` : `userChats/${me.uid}/${chatId}/read`;
    set(ref(db, path), serverTimestamp()).catch(() => {});
  }, 400);
}

// ============================== Profile and settings ==============================
let draft = { emoji: "", photo: "" };

$("meBtn").onclick = () => openProfileDialog();

function openProfileDialog() {
  const p = profileOf(me.uid);
  draft = { emoji: p.emoji || "", photo: p.photo || "" };
  $("displayNameInput").value = p.displayName || "";
  $("displayNameInput").placeholder = me.username;
  $("statusInput").value = p.status || "";
  $("soundToggle").checked = settings.sound;
  $("notifyToggle").checked = settings.notify && "Notification" in window && Notification.permission === "granted";
  renderDraft();
  renderNotifyHint();
  $("profileDialog").showModal();
}

function renderDraft() {
  const preview = { ...profileOf(me.uid), emoji: draft.emoji, photo: draft.photo };
  $("profilePreview").replaceChildren(avatarFromProfile(preview, $("displayNameInput").value || me.username, { size: "lg" }));
  $("photoRemoveBtn").hidden = !draft.photo;
  const picker = $("avatarEmojiPicker");
  picker.replaceChildren();
  for (const emoji of AVATAR_EMOJIS) {
    picker.append(button(!draft.photo && draft.emoji === emoji ? "selected" : "", emoji, () => {
      draft.emoji = draft.emoji === emoji && !draft.photo ? "" : emoji;
      draft.photo = "";
      renderDraft();
    }, "Use this emoji"));
  }
}

$("photoUploadBtn").onclick = () => $("photoInput").click();
$("photoInput").onchange = safely(async () => {
  const file = $("photoInput").files[0];
  $("photoInput").value = "";
  if (!file) return;
  // Crop to a square and shrink to 128x128 so profile pictures stay tiny.
  const img = await loadImage(await readAsDataURL(file));
  const side = Math.min(img.naturalWidth, img.naturalHeight);
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 128;
  canvas.getContext("2d").drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, 128, 128);
  let data = canvas.toDataURL("image/webp", 0.85);
  if (!data.startsWith("data:image/webp")) data = canvas.toDataURL("image/jpeg", 0.85);
  draft.photo = data;
  renderDraft();
});
$("photoRemoveBtn").onclick = () => { draft.photo = ""; renderDraft(); };
$("displayNameInput").addEventListener("input", renderDraft);

$("profileForm").onsubmit = (e) => {
  e.preventDefault();
  safely(async () => {
    await update(ref(db, `profiles/${me.uid}`), {
      username: me.username,
      displayName: $("displayNameInput").value.trim() || null,
      status: $("statusInput").value.trim() || null,
      emoji: draft.emoji || null,
      photo: draft.photo || null,
    });
    toast("Profile saved!");
  })();
};

$("soundToggle").onchange = () => {
  settings.sound = $("soundToggle").checked;
  localStorage.setItem("cc.sound", settings.sound ? "on" : "off");
  if (settings.sound) beep();
};

$("notifyToggle").onchange = async () => {
  if ($("notifyToggle").checked && "Notification" in window) {
    const permission = await Notification.requestPermission();
    settings.notify = permission === "granted";
  } else {
    settings.notify = false;
  }
  $("notifyToggle").checked = settings.notify;
  localStorage.setItem("cc.notify", settings.notify ? "on" : "off");
  renderNotifyHint();
};

function renderNotifyHint() {
  let hint = "The red dot on the tab icon always shows when you have unread messages.";
  if (!("Notification" in window)) hint = "Pop-ups aren't available in this browser, but the sound and the red dot on the tab icon still work.";
  else if (Notification.permission === "denied") hint = "Pop-ups are blocked for ClassChat in your browser's settings. The sound and the tab icon dot still work.";
  $("notifyHint").textContent = hint;
}

async function confirmPassword(password) {
  const credential = EmailAuthProvider.credential(auth.currentUser.email, password);
  try {
    await reauthenticateWithCredential(auth.currentUser, credential);
  } catch (err) {
    if (/invalid-credential|wrong-password/.test(err.code || "")) throw new Error("That password isn't right.");
    throw err;
  }
}

$("passwordForm").onsubmit = (e) => {
  e.preventDefault();
  safely(async () => {
    await confirmPassword($("currentPassInput").value);
    await updatePassword(auth.currentUser, $("newPassInput").value);
    $("currentPassInput").value = "";
    $("newPassInput").value = "";
    toast("Password changed!");
  })();
};

$("deleteAccountForm").onsubmit = (e) => {
  e.preventDefault();
  const btn = $("deleteAccountForm").querySelector("button");
  confirmClick(btn, "Click again to delete forever", () => safely(async () => {
    await confirmPassword($("deletePassInput").value);
    await deleteAccountData();
    await deleteUser(auth.currentUser);
    toast("Your account was deleted.");
  })());
};

async function deleteAccountData() {
  const uid = me.uid;
  const username = me.username;
  const myFriends = Object.keys(friends);
  const chats = { ...myChats };
  const serverData = { ...servers };
  stopSession(); // stop listening so our own deletes don't trigger anything
  for (const fid of myFriends) {
    await update(ref(db), { [`friends/${uid}/${fid}`]: null, [`friends/${fid}/${uid}`]: null });
  }
  await remove(ref(db, `friendRequests/${uid}`));
  for (const [id, c] of Object.entries(chats)) {
    if (c.type === "server" && serverData[id] && serverData[id].owner === uid) {
      await deleteServer(id, serverData[id]).catch(() => {});
    } else if (c.type !== "dm") {
      await remove(ref(db, `chats/${id}/members/${uid}`)).catch(() => {});
    }
  }
  await remove(ref(db, `userChats/${uid}`));
  await onDisconnect(ref(db, `presence/${uid}`)).cancel();
  await remove(ref(db, `presence/${uid}`));
  await remove(ref(db, `profiles/${uid}`));
  await update(ref(db), { [`users/${uid}`]: null, [`usernames/${username}`]: null });
}

// ============================== Other pop-ups ==============================
document.querySelectorAll("[data-close]").forEach((b) => (b.onclick = () => b.closest("dialog").close()));

$("newGroupBtn").onclick = () => {
  $("groupNameInput").value = "";
  const picker = $("groupFriendPicker");
  picker.replaceChildren();
  const ids = Object.keys(friends).sort((a, b) => nameOf(a).localeCompare(nameOf(b)));
  if (!ids.length) picker.append(el("p", "muted small", "(No friends yet, but you can invite people with a code after.)"));
  for (const uid of ids) {
    const label = el("label", "pick");
    const box = el("input");
    box.type = "checkbox";
    box.value = uid;
    label.append(box, avatarOf(uid, friends[uid], { size: "sm", clickable: false }), el("span", "", nameOf(uid, friends[uid])));
    picker.append(label);
  }
  $("newGroupDialog").showModal();
};

$("newGroupForm").onsubmit = (e) => {
  e.preventDefault();
  const name = $("groupNameInput").value.trim();
  if (!name) return;
  const picked = [...$("groupFriendPicker").querySelectorAll("input:checked")].map((b) => b.value);
  $("newGroupDialog").close();
  safely(createGroup)(name, picked);
};

let newServerIcon = SERVER_ICONS[0];
function openNewServerDialog() {
  $("serverNameInput").value = "";
  newServerIcon = SERVER_ICONS[0];
  renderNewServerIcons();
  $("newServerDialog").showModal();
}
function renderNewServerIcons() {
  const picker = $("serverIconPicker");
  picker.replaceChildren();
  for (const icon of SERVER_ICONS) {
    picker.append(button(icon === newServerIcon ? "selected" : "", icon, () => { newServerIcon = icon; renderNewServerIcons(); }));
  }
}
$("newServerForm").onsubmit = (e) => {
  e.preventDefault();
  const name = $("serverNameInput").value.trim();
  if (!name) return;
  $("newServerDialog").close();
  safely(createServer)(name, newServerIcon);
};
$("newServerJoinInstead").onclick = () => {
  $("newServerDialog").close();
  $("joinGroupBtn").click();
};

$("joinGroupBtn").onclick = () => {
  $("joinInput").value = "";
  $("joinDialog").showModal();
};

$("joinForm").onsubmit = (e) => {
  e.preventDefault();
  $("joinDialog").close();
  safely(joinWithCode)($("joinInput").value);
};

renderAuthMode();
updateUnreadIndicators();
