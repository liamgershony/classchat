# ClassChat 💬

A small chat website (like WhatsApp/Discord) made for AP Computer Science Principles.

**Live site:** https://liamgershony.github.io/classchat/ (blocked at school, so see "Using it at school" below)

## What it does
- **Accounts:** sign up with a username and password (there's no password reset, so write it down). You can change your password or delete your account.
- **Profiles:** display name, a photo or emoji avatar, and a status line. Click anyone's avatar to see their profile card.
- **Friends:** add people by username; they can accept or decline.
- **DMs:** private one-on-one chats with friends.
- **Group chats:** make a group, add friends, or share an invite code so anyone can join.
- **Servers (like Discord):** make a server with an icon and channels (#general, #homework, ...). The owner manages channels and members; others join with an invite code.
- **Messages:** reply to a message, react with 👍 😂 ❤️ 😮 😢 🔥, edit or delete your own messages, and see "… is typing".
- **Pictures and GIFs:** upload, paste or drag in a picture (big photos are shrunk automatically). GIF files work too, and GIF search turns on once a GIPHY key is added to `app.js`.
- **Notifications:** a sound and an optional pop-up when a message arrives, plus a red badge on the tab icon when something is unread.
- **Privacy:** no read receipts and no "last seen". People only see whether you're online right now.

## How it works
| Part | What it is | Cost |
|---|---|---|
| Website (HTML/CSS/JS) | Static files hosted on **GitHub Pages** | Free |
| Logins | **Firebase Authentication** (each username is turned into a made-up email, `name@classchat.example`; no email is ever sent) | Free |
| Messages, friends, groups | **Firebase Realtime Database**, which pushes changes to every open browser right away | Free ("Spark" plan) |

Files:
- `index.html`: the page layout (login screen, sidebar, chat area, pop-ups)
- `style.css`: how it looks
- `app.js`: all the logic (logging in, friends, servers, sending and receiving messages, pictures, notifications)
- `check.js`: the network check (tests whether a network blocks any server ClassChat needs)
- `build.py`: bundles everything into the one-file version, `ClassChat.html`
- `database.rules.json`: security rules the database enforces. For example, you can only read chats you're a member of, and you can't post as someone else. If you change this file, paste it into Firebase console → Realtime Database → Rules → Publish.

## Turning on GIF search
1. Make a free account at [developers.giphy.com](https://developers.giphy.com), click **Create an App**, pick **API**, and copy the key.
2. Paste it into `GIPHY_API_KEY` at the top of `app.js`, then run `python3 build.py`.

## Database layout
```
users/{uid}                          { username }
usernames/{username}                 uid
profiles/{uid}                       { username, displayName, status, emoji, photo }
presence/{uid}                       { online: true }   (deleted when you go offline, so there's no "last seen")
friendRequests/{toUid}/{fromUid}     { username, time }
friends/{uid}/{friendUid}            friend's username
chats/{chatId}                       DM / group: { type, name, members: { uid: username } }
                                     server: { type: "server", name, icon, owner, members, channels: { id: { name, order, last... } } }
messages/{chatId}/{messageId}        DMs and groups: { uid, name, text?, image?, replyTo?, reactions?, edited?, time }
channelMessages/{serverId}/{channelId}/{messageId}   server channels (same message format)
images/{chatId}/{imageId}            { uid, data }      (pictures are stored separately so chats load fast)
typing/{chatId}/{thread}/{uid}       true while typing
userChats/{uid}/{chatId}             your chat list: { name, lastText, lastTime, read, ... }
meta/latestVersion                   newest app version (shows an "update available" banner in older copies)
```

## Using it at school (github.io is blocked there)
The school blocks `github.io`, so use the **one-file version** instead: `ClassChat.html`.
It's the whole app in one file. Open it straight from the computer (double-click it) and no website is needed.

1. Get `ClassChat.html` onto the school computer: send it through Teams, email or OneDrive, or download it from this repo's Releases page.
2. Double-click it to open it in the browser.
3. Sign up and chat. Invites are **codes**: Group info (or Server → ⚙) → Copy, and friends paste the code into "Join with code".

When there's a new version, ClassChat shows a banner with a link to download it. Just replace your old `ClassChat.html` with the new one.

The app still needs to reach Google's Firebase servers:
- `www.gstatic.com` (Firebase code)
- `identitytoolkit.googleapis.com` and `securetoken.googleapis.com` (logins)
- `classchat-9a513-default-rtdb.firebaseio.com` (the database)

**Quick test:** on the login screen, click **"Run a network check"**. It tests each address above and says whether ClassChat will work on that network.

`ClassChat.html` is generated: edit `index.html`, `style.css`, `check.js` and `app.js`, then run `python3 build.py` to rebuild it.
When you publish a new version, raise `APP_VERSION` in `app.js` and set `meta/latestVersion` in the Firebase console to the same number.

## Running it on your own computer
Any static file server works, for example: `python3 -m http.server 8000`, then open http://localhost:8000.
