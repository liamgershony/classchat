# ClassChat 💬

A small chat website (like WhatsApp/Discord) made for AP Computer Science Principles.

**Live site:** https://liamgershony.github.io/classchat/ (blocked at school, so see "Using it at school" below)

## What it does
- **Accounts:** sign up with a username and password (there's no password reset, so write it down).
- **Friends:** add people by username; they can accept or decline.
- **DMs:** private one-on-one chats with friends.
- **Group chats:** make a group, add friends, or share an invite link so anyone can join.
- **Live updates:** messages show up instantly, plus online/"last seen" status and unread dots.

## How it works
| Part | What it is | Cost |
|---|---|---|
| Website (HTML/CSS/JS) | Static files hosted on **GitHub Pages** | Free |
| Logins | **Firebase Authentication** (each username is turned into a made-up email, `name@classchat.example`; no email is ever sent) | Free |
| Messages, friends, groups | **Firebase Realtime Database**, which pushes changes to every open browser right away | Free ("Spark" plan) |

Files:
- `index.html`: the page layout (login screen, sidebar, chat area, pop-ups)
- `style.css`: how it looks
- `app.js`: all the logic (logging in, friends, sending and receiving messages)
- `check.js`: the network check (tests whether a network blocks any server ClassChat needs)
- `build.py`: bundles everything into the one-file version, `ClassChat.html`
- `database.rules.json`: security rules the database enforces. For example, you can only read chats you're a member of, and you can't post as someone else. If you change this file, paste it into Firebase console → Realtime Database → Rules → Publish.

## Database layout
```
users/{uid}                      { username }
usernames/{username}             uid
presence/{uid}                   { online, lastSeen }
friendRequests/{toUid}/{fromUid} { username, time }
friends/{uid}/{friendUid}        friend's username
chats/{chatId}                   { type: "dm" | "group", name, members: { uid: username } }
messages/{chatId}/{messageId}    { uid, name, text, time }
userChats/{uid}/{chatId}         your chat list: { name, lastText, lastTime, read, ... }
```

## Using it at school (github.io is blocked there)
The school blocks `github.io`, so use the **one-file version** instead: `ClassChat.html`.
It's the whole app in one file. Open it straight from the computer (double-click it) and no website is needed.

1. Get `ClassChat.html` onto the school computer: send it through Teams, email or OneDrive, or download it from this repo's Releases page.
2. Double-click it to open it in the browser.
3. Sign up and chat. In this version, group invites are **codes**: Group info → Copy, and friends paste the code into "Join with code".

The app still needs to reach Google's Firebase servers:
- `www.gstatic.com` (Firebase code)
- `identitytoolkit.googleapis.com` and `securetoken.googleapis.com` (logins)
- `classchat-9a513-default-rtdb.firebaseio.com` (the database)

**Quick test:** on the login screen, click **"Run a network check"**. It tests each address above and says whether ClassChat will work on that network.

`ClassChat.html` is generated: edit `index.html`, `style.css`, `check.js` and `app.js`, then run `python3 build.py` to rebuild it.

## Running it on your own computer
Any static file server works, for example: `python3 -m http.server 8000`, then open http://localhost:8000.
