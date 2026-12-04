/*
 * ClassChat: a small Discord/WhatsApp-style chat app.
 *
 * How it works:
 *   - The website is plain static files (HTML/CSS/JS) hosted for free on GitHub Pages.
 *   - Accounts use Firebase Authentication (username + password).
 *   - Friends, groups and messages live in a Firebase Realtime Database. The database
 *     pushes every change to every open browser right away, which is what makes it "live".
 *   - database.rules.json is the rulebook the database enforces (who can read/write what).
 *
 * Database layout:
 *   users/{uid}                    -> { username }
 *   usernames/{username}           -> uid               (look up a person by username)
 *   presence/{uid}                 -> { online, lastSeen }
 *   friendRequests/{toUid}/{fromUid} -> { username, time }
 *   friends/{uid}/{friendUid}      -> friend's username
 *   chats/{chatId}                 -> { type: "dm" | "group", name, members: { uid: username } }
 *   messages/{chatId}/{messageId}  -> { uid, name, text, time, system? }
 *   userChats/{uid}/{chatId}       -> { type, name, lastText, lastTime, read, ... }  (your chat list)
 */
import { initializeApp } from "https://www.gstatic.com/firebasejs/12.6.0/firebase-app.js";
import {
  initializeAuth, indexedDBLocalPersistence, browserLocalPersistence,
  onAuthStateChanged, createUserWithEmailAndPassword, signInWithEmailAndPassword, signOut,
} from "https://www.gstatic.com/firebasejs/12.6.0/firebase-auth.js";
import {
  getDatabase, ref, get, set, update, push, remove, onValue, onChildAdded,
  query, limitToLast, serverTimestamp, onDisconnect,
} from "https://www.gstatic.com/firebasejs/12.6.0/firebase-database.js";

// ============================== Firebase setup ==============================
// These values are public on purpose: the database rules are what keep data safe.
const firebaseConfig = {
  apiKey: "AIzaSyANDMvCfd6QvBQGFGsCU2ht7borhx7Mdiw",
  authDomain: "classchat-9a513.firebaseapp.com",
  databaseURL: "https://classchat-9a513-default-rtdb.firebaseio.com",
  projectId: "classchat-9a513",
  appId: "1:645836900030:web:9d3aa988bf7e9cb18d00ef",
};

const app = initializeApp(firebaseConfig);
// initializeAuth (instead of getAuth) skips Google-popup login support, which we don't use.
// That way the app only needs the servers listed in check.js, and it also works
// when the page is opened straight from a file on the computer.
const auth = initializeAuth(app, { persistence: [indexedDBLocalPersistence, browserLocalPersistence] });

// True when someone opened ClassChat as a file (file:///...) instead of from a website.
const OPENED_AS_FILE = location.protocol === "file:";
const db = getDatabase(app);

// Firebase logins need an email, so each username becomes a made-up address like
// "alex@classchat.example". No email is ever sent. Must match database.rules.json.
const EMAIL_DOMAIN = "classchat.example";
const USERNAME_PATTERN = /^[a-z0-9_]{3,20}$/;

// ============================== App state ==============================
let me = null;          // { uid, username } of whoever is logged in
let friends = {};       // uid -> username
let requests = {};      // uid -> { username } (people who want to be your friend)
let presence = {};      // uid -> { online, lastSeen }
let myChats = {};       // chatId -> your chat-list entry
let sessionStops = [];  // functions that stop the live listeners when you log out
let current = null;     // the open chat: { id, data, stops }

// ============================== Small helpers ==============================
const $ = (id) => document.getElementById(id);

function el(tag, className, text) {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text != null) e.textContent = text; // textContent (not innerHTML) so nobody can inject code
  return e;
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

function avatar(name, isGroup = false, online = false) {
  const a = el("div", "avatar", isGroup ? "#" : (name || "?")[0].toUpperCase());
  a.style.background = `hsl(${hueFor(name)} 45% 42%)`;
  if (online) a.append(el("span", "dot"));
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

function shortTime(ms) {
  return dayText(ms) === "Today" ? timeText(ms) : dayText(ms);
}

const isOnline = (uid) => !!(presence[uid] && presence[uid].online);

function lastSeenText(uid) {
  const p = presence[uid];
  if (p && p.online) return "online";
  if (!p || !p.lastSeen) return "offline";
  const day = dayText(p.lastSeen);
  return `last seen ${day === "Today" ? "today" : day} at ${timeText(p.lastSeen)}`;
}

function friendlyError(err) {
  const code = (err && err.code) || "";
  if (code.includes("email-already-in-use")) return "That username is already taken.";
  if (/invalid-credential|wrong-password|user-not-found|invalid-login/.test(code)) return "Wrong username or password.";
  if (code.includes("weak-password")) return "Password needs at least 6 characters.";
  if (code.includes("too-many-requests")) return "Too many tries. Wait a minute and try again.";
  if (code.includes("network-request-failed")) return "Can't reach the server. This network might be blocking it.";
  if (/permission/i.test(code + (err && err.message))) return "You don't have permission to do that.";
  return (err && err.message) || "Something went wrong.";
}

// Runs an async action and shows any error as a toast instead of crashing.
function safely(action) {
  return (...args) => action(...args).catch((err) => {
    console.error(err);
    toast(friendlyError(err));
  });
}

function showScreen(id) {
  for (const s of ["loadingScreen", "authScreen", "appScreen"]) $(s).hidden = s !== id;
}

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
  const myPresence = ref(db, `presence/${me.uid}`);
  await onDisconnect(myPresence).cancel();
  await set(myPresence, { online: false, lastSeen: serverTimestamp() });
  await signOut(auth);
});

// ============================== Session (while logged in) ==============================
function startSession() {
  stopSession();
  $("myName").textContent = me.username;
  $("myAvatar").replaceChildren(avatar(me.username));
  showTab("chats");
  showScreen("appScreen");

  const listen = (path, callback) => sessionStops.push(onValue(ref(db, path), callback));

  // Online status: mark me online now, and offline automatically when I disconnect.
  const myPresence = ref(db, `presence/${me.uid}`);
  let bannerTimer;
  listen(".info/connected", (snap) => {
    const connected = snap.val() === true;
    clearTimeout(bannerTimer);
    if (connected) {
      $("connBanner").hidden = true;
      onDisconnect(myPresence).set({ online: false, lastSeen: serverTimestamp() });
      set(myPresence, { online: true, lastSeen: serverTimestamp() });
    } else {
      // Only complain if it takes more than a couple of seconds.
      bannerTimer = setTimeout(() => ($("connBanner").hidden = false), 2500);
    }
  });

  listen("presence", (snap) => {
    presence = snap.val() || {};
    renderFriends();
    renderChatList();
    renderChatHeader();
  });
  listen(`friends/${me.uid}`, (snap) => {
    friends = snap.val() || {};
    renderFriends();
  });
  listen(`friendRequests/${me.uid}`, (snap) => {
    requests = snap.val() || {};
    renderFriends();
  });
  listen(`userChats/${me.uid}`, (snap) => {
    myChats = snap.val() || {};
    renderChatList();
    renderChatHeader();
    if (current && isUnread(myChats[current.id])) markRead();
  });

  handleInviteLink();
}

function stopSession() {
  closeChat();
  sessionStops.forEach((stop) => stop());
  sessionStops = [];
  friends = {}; requests = {}; presence = {}; myChats = {};
  document.title = "ClassChat";
}

// ============================== Tabs ==============================
function showTab(name) {
  document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
  $("chatsPanel").hidden = name !== "chats";
  $("friendsPanel").hidden = name !== "friends";
}
document.querySelectorAll(".tab").forEach((b) => (b.onclick = () => showTab(b.dataset.tab)));

// ============================== Chat list ==============================
function isUnread(c) {
  return !!(c && c.lastTime && c.lastFrom !== me.uid && !(c.read >= c.lastTime));
}

function previewText(c) {
  if (!c.lastText) return c.type === "group" ? "Group chat" : "Say hi!";
  if (c.lastSystem) return c.lastText;
  if (c.lastFrom === me.uid) return "You: " + c.lastText;
  return c.type === "group" ? `${c.lastName}: ${c.lastText}` : c.lastText;
}

function renderChatList() {
  if (!me) return;
  const list = $("chatList");
  list.replaceChildren();
  const ids = Object.keys(myChats).sort((a, b) => (myChats[b].lastTime || 0) - (myChats[a].lastTime || 0));
  if (!ids.length) list.append(el("p", "empty", "No chats yet. Add a friend and message them, or make a group!"));

  let unreadCount = 0;
  for (const id of ids) {
    const c = myChats[id];
    const unread = isUnread(c) && !(current && current.id === id && !document.hidden);
    if (unread) unreadCount++;

    const row = el("button", "row" + (current && current.id === id ? " active" : "") + (unread ? " unread" : ""));
    row.type = "button";
    const main = el("div", "row-main");
    const title = el("div", "row-title");
    title.append(el("span", "name", c.name || "Chat"), el("span", "time muted small", c.lastTime ? shortTime(c.lastTime) : ""));
    main.append(title, el("div", "row-sub muted small", previewText(c)));
    row.append(avatar(c.name, c.type === "group", c.type === "dm" && isOnline(c.with)), main);
    if (unread) row.append(el("span", "unread-dot"));
    row.onclick = () => openChat(id);
    list.append(row);
  }

  $("chatsBadge").hidden = unreadCount === 0;
  $("chatsBadge").textContent = unreadCount;
  document.title = (unreadCount ? `(${unreadCount}) ` : "") + "ClassChat";
}

// ============================== Friends ==============================
function renderFriends() {
  if (!me) return;
  // Incoming friend requests
  const requestIds = Object.keys(requests);
  $("requestsSection").hidden = requestIds.length === 0;
  $("friendsBadge").hidden = requestIds.length === 0;
  $("friendsBadge").textContent = requestIds.length;
  const rl = $("requestList");
  rl.replaceChildren();
  for (const uid of requestIds) {
    const row = el("div", "row");
    const accept = el("button", "primary small", "Accept");
    accept.onclick = safely(() => acceptRequest(uid));
    const decline = el("button", "ghost small", "Decline");
    decline.onclick = safely(() => remove(ref(db, `friendRequests/${me.uid}/${uid}`)));
    row.append(avatar(requests[uid].username), el("div", "row-main", requests[uid].username), accept, decline);
    rl.append(row);
  }

  // Friend list: online friends first, then alphabetical
  const fl = $("friendList");
  fl.replaceChildren();
  const ids = Object.keys(friends).sort((a, b) => isOnline(b) - isOnline(a) || friends[a].localeCompare(friends[b]));
  if (!ids.length) fl.append(el("p", "empty", "No friends yet. Type someone's username above to add them!"));
  for (const uid of ids) {
    const row = el("div", "row");
    const main = el("div", "row-main");
    main.append(el("div", "name", friends[uid]), el("div", "muted small", lastSeenText(uid)));
    const message = el("button", "primary small", "Message");
    message.onclick = safely(() => openDM(uid));
    const unfriend = el("button", "ghost small", "✕");
    unfriend.title = "Remove friend";
    unfriend.onclick = () => {
      // Click twice to remove, so it's hard to do by accident.
      if (unfriend.dataset.sure) return safely(removeFriend)(uid);
      unfriend.dataset.sure = "1";
      unfriend.textContent = "Remove?";
      setTimeout(() => { delete unfriend.dataset.sure; unfriend.textContent = "✕"; }, 3000);
    };
    row.append(avatar(friends[uid], false, isOnline(uid)), main, message, unfriend);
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
  toast(`You and ${name} are now friends!`);
}

async function removeFriend(uid) {
  await update(ref(db), { [`friends/${me.uid}/${uid}`]: null, [`friends/${uid}/${me.uid}`]: null });
}

// ============================== DMs and groups ==============================
async function openDM(friendUid) {
  // A DM's id is both user ids in alphabetical order, so the two of you always share one DM.
  const id = "dm_" + [me.uid, friendUid].sort().join("_");
  if (!myChats[id]) {
    await set(ref(db, `chats/${id}`), {
      type: "dm",
      members: { [me.uid]: me.username, [friendUid]: friends[friendUid] },
      createdAt: serverTimestamp(),
    });
    await update(ref(db, `userChats/${me.uid}/${id}`), {
      type: "dm", name: friends[friendUid], with: friendUid, lastTime: serverTimestamp(),
    });
  }
  openChat(id);
}

async function createGroup(name, friendUids) {
  const id = push(ref(db, "chats")).key; // a new random id
  const members = { [me.uid]: me.username };
  for (const uid of friendUids) members[uid] = friends[uid];
  const chat = { type: "group", name, members, createdBy: me.uid, createdAt: serverTimestamp() };
  await set(ref(db, `chats/${id}`), chat);
  await postMessage(id, chat, "created the group", true);
  openChat(id);
}

async function joinGroup(input) {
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
      return toast("That invite link doesn't work. Ask for a new one?");
    }
    const chat = (await get(ref(db, `chats/${code}`))).val();
    await postMessage(code, chat, "joined the group", true);
  }
  openChat(code);
}

async function addToGroup(uid) {
  const { id, data } = current;
  await set(ref(db, `chats/${id}/members/${uid}`), friends[uid]);
  const updated = { ...data, members: { ...data.members, [uid]: friends[uid] } };
  await postMessage(id, updated, `added ${friends[uid]}`, true);
}

async function leaveGroup() {
  const { id, data } = current;
  $("infoDialog").close();
  closeChat();
  await postMessage(id, data, "left the group", true);
  await remove(ref(db, `chats/${id}/members/${me.uid}`));
  await remove(ref(db, `userChats/${me.uid}/${id}`));
  toast(`You left ${data.name}.`);
}

// From a website, invites are links. From a file, a link would point at *your* computer,
// so we share the group's code instead (friends paste it into "Join with code").
function inviteLinkFor(id) {
  return OPENED_AS_FILE ? id : `${location.origin}${location.pathname}#join=${id}`;
}

// If the page was opened with an invite link (#join=...), join that group.
function handleInviteLink() {
  const match = location.hash.match(/join=([\w-]+)/);
  if (!match || !me) return;
  history.replaceState(null, "", location.pathname);
  safely(joinGroup)(match[1]);
}
window.addEventListener("hashchange", handleInviteLink);

// ============================== Sending messages ==============================
async function postMessage(chatId, chat, text, system = false) {
  const message = { uid: me.uid, name: me.username, text, time: serverTimestamp() };
  if (system) message.system = true;
  await push(ref(db, `messages/${chatId}`), message);

  // Update everyone's chat list so it shows the newest message (and an unread dot).
  const preview = (system ? `${me.username} ${text}` : text).slice(0, 120);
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
    updates[base + "lastText"] = preview;
    updates[base + "lastFrom"] = me.uid;
    updates[base + "lastName"] = me.username;
    updates[base + "lastSystem"] = system;
    updates[base + "lastTime"] = serverTimestamp();
  }
  await update(ref(db), updates);
}

$("composer").onsubmit = (e) => {
  e.preventDefault();
  const text = $("msgInput").value.trim();
  if (!text || !current || !current.data) return;
  $("msgInput").value = "";
  safely(postMessage)(current.id, current.data, text);
};

// ============================== The open chat ==============================
let lastDay = null, lastSender = null, lastMsgTime = 0;

function openChat(id) {
  closeChat();
  showTab("chats");
  current = { id, data: null, stops: [] };
  lastDay = null; lastSender = null; lastMsgTime = 0;
  $("messages").replaceChildren();
  $("emptyState").hidden = true;
  $("chatView").hidden = false;
  $("chatPane").classList.add("open");
  renderChatHeader();

  // Live updates for the chat's info (name, members)...
  current.stops.push(onValue(ref(db, `chats/${id}`), (snap) => {
    if (!current || current.id !== id) return;
    current.data = snap.val();
    renderChatHeader();
    if ($("infoDialog").open) renderGroupInfo();
  }, () => {
    toast("You're not in that chat anymore.");
    closeChat();
  }));

  // ...and for its messages (the last 200, then every new one as it arrives).
  current.stops.push(onChildAdded(query(ref(db, `messages/${id}`), limitToLast(200)), (snap) => {
    if (!current || current.id !== id) return;
    addMessage(snap.val());
    markRead();
  }, () => {}));

  markRead();
  renderChatList();
  if (!matchMedia("(max-width: 720px)").matches) $("msgInput").focus();
}

function closeChat() {
  if (!current) return;
  current.stops.forEach((stop) => stop());
  current = null;
  $("chatView").hidden = true;
  $("emptyState").hidden = false;
  $("chatPane").classList.remove("open");
  renderChatList();
}
$("backBtn").onclick = closeChat;

function renderChatHeader() {
  if (!current) return;
  const entry = myChats[current.id] || {};
  const data = current.data;
  const type = (data && data.type) || entry.type;
  const isGroup = type === "group";
  let name, sub, online = false;
  if (isGroup) {
    name = (data && data.name) || entry.name || "Group";
    const memberIds = data ? Object.keys(data.members || {}) : [];
    const count = memberIds.length;
    sub = count ? `${count} member${count === 1 ? "" : "s"} · ${memberIds.filter(isOnline).length} online` : "";
  } else {
    const other = entry.with || (data && Object.keys(data.members || {}).find((u) => u !== me.uid));
    name = entry.name || (data && data.members && data.members[other]) || "";
    sub = other ? lastSeenText(other) : "";
    online = isOnline(other);
  }
  $("chatName").textContent = name;
  $("chatSub").textContent = sub;
  $("chatAvatar").replaceChildren(avatar(name, isGroup, online));
  $("groupInfoBtn").hidden = !isGroup;
}

function addMessage(m) {
  const box = $("messages");
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 150;
  const time = typeof m.time === "number" ? m.time : Date.now();
  const mine = m.uid === me.uid;

  const day = dayText(time);
  if (day !== lastDay) {
    box.append(el("div", "day-sep", day));
    lastDay = day;
    lastSender = null;
  }

  if (m.system) {
    box.append(el("div", "system-msg", `${mine ? "You" : m.name} ${m.text}`));
    lastSender = null;
  } else {
    // Messages from the same person within 5 minutes stack together.
    const continued = lastSender === m.uid && time - lastMsgTime < 5 * 60 * 1000;
    const row = el("div", "msg" + (mine ? " mine" : "") + (continued ? " continued" : ""));
    const bubble = el("div", "bubble");
    const entry = myChats[current.id] || {};
    const isGroup = (current.data && current.data.type === "group") || entry.type === "group";
    if (isGroup && !mine && !continued) {
      const sender = el("div", "sender", m.name);
      sender.style.color = `hsl(${hueFor(m.name)} 75% 68%)`;
      bubble.append(sender);
    }
    bubble.append(el("span", "text", m.text), el("span", "stamp", timeText(time)));
    row.append(bubble);
    box.append(row);
    lastSender = m.uid;
    lastMsgTime = time;
  }

  if (nearBottom || mine) box.scrollTop = box.scrollHeight;
}

// Remember when you last looked at this chat (that's how unread dots work).
let readTimer;
function markRead() {
  clearTimeout(readTimer);
  readTimer = setTimeout(() => {
    if (!current || document.hidden || !myChats[current.id]) return;
    update(ref(db, `userChats/${me.uid}/${current.id}`), { read: serverTimestamp() }).catch(() => {});
  }, 400);
}
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) markRead();
});

// ============================== Pop-ups ==============================
document.querySelectorAll("[data-close]").forEach((b) => (b.onclick = () => b.closest("dialog").close()));

$("newGroupBtn").onclick = () => {
  $("groupNameInput").value = "";
  const picker = $("groupFriendPicker");
  picker.replaceChildren();
  const ids = Object.keys(friends).sort((a, b) => friends[a].localeCompare(friends[b]));
  if (!ids.length) picker.append(el("p", "muted small", "(No friends yet, but you can invite people with a link after.)"));
  for (const uid of ids) {
    const label = el("label", "pick");
    const box = el("input");
    box.type = "checkbox";
    box.value = uid;
    label.append(box, avatar(friends[uid]), el("span", "", friends[uid]));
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

$("joinGroupBtn").onclick = () => {
  $("joinInput").value = "";
  $("joinDialog").showModal();
};

$("joinForm").onsubmit = (e) => {
  e.preventDefault();
  $("joinDialog").close();
  safely(joinGroup)($("joinInput").value);
};

$("groupInfoBtn").onclick = () => {
  renderGroupInfo();
  $("infoDialog").showModal();
};

function renderGroupInfo() {
  const data = current && current.data;
  if (!data) return;
  $("infoName").textContent = data.name;
  $("inviteLink").textContent = inviteLinkFor(current.id);
  $("inviteHint").textContent = OPENED_AS_FILE
    ? "To invite people, send them this code. They click \"Join with code\" and paste it:"
    : "To invite people, send them this link:";

  const ml = $("memberList");
  ml.replaceChildren();
  const memberIds = Object.keys(data.members || {}).sort((a, b) => isOnline(b) - isOnline(a));
  for (const uid of memberIds) {
    const row = el("div", "row");
    const main = el("div", "row-main");
    main.append(
      el("div", "name", data.members[uid] + (uid === me.uid ? " (you)" : "")),
      el("div", "muted small", uid === me.uid ? "online" : lastSeenText(uid)),
    );
    row.append(avatar(data.members[uid], false, isOnline(uid)), main);
    ml.append(row);
  }

  const al = $("addList");
  al.replaceChildren();
  const addable = Object.keys(friends).filter((uid) => !data.members[uid]);
  $("addSection").hidden = addable.length === 0;
  for (const uid of addable) {
    const row = el("div", "row");
    const add = el("button", "primary small", "Add");
    add.onclick = safely(() => addToGroup(uid));
    row.append(avatar(friends[uid]), el("div", "row-main", friends[uid]), add);
    al.append(row);
  }
}

$("copyInviteBtn").onclick = async () => {
  const link = inviteLinkFor(current.id);
  try {
    await navigator.clipboard.writeText(link);
    toast(OPENED_AS_FILE ? "Invite code copied! Send it to your friends." : "Invite link copied! Paste it to your friends.");
  } catch {
    toast(link);
  }
};

$("leaveBtn").onclick = () => {
  const btn = $("leaveBtn");
  if (btn.dataset.sure) {
    delete btn.dataset.sure;
    btn.textContent = "Leave group";
    return safely(leaveGroup)();
  }
  btn.dataset.sure = "1";
  btn.textContent = "Click again to leave";
  setTimeout(() => { delete btn.dataset.sure; btn.textContent = "Leave group"; }, 3000);
};

renderAuthMode();
