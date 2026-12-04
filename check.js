/*
 * ClassChat network check: tests whether this network can reach every server ClassChat needs.
 * This is a plain (non-module) script on purpose, so it still works even if the
 * Firebase code itself is blocked and the main app can't start.
 */
(function () {
  const API_KEY = "AIzaSyANDMvCfd6QvBQGFGsCU2ht7borhx7Mdiw";
  const DB_HOST = "classchat-9a513-default-rtdb.firebaseio.com";
  const SDK = "https://www.gstatic.com/firebasejs/12.6.0/";

  // Each check returns a short detail on success, or throws an Error on failure.
  // "optional" checks only matter if the main one fails (the app has a fallback).
  const CHECKS = [
    {
      label: location.protocol === "file:" ? "Opened as a file on this computer" : "Website (" + location.host + ")",
      run: async () => (location.protocol === "file:" ? "no website needed" : "loaded"),
    },
    {
      label: "Firebase code (www.gstatic.com)",
      run: async () => { await import(SDK + "firebase-app.js"); return "loaded"; },
    },
    {
      label: "Logins (identitytoolkit.googleapis.com)",
      run: async () => {
        const r = await fetch("https://identitytoolkit.googleapis.com/v1/accounts:createAuthUri?key=" + API_KEY, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ identifier: "networkcheck@classchat.example", continueUri: "https://example.com" }),
        });
        await r.json(); // a school "blocked" page would not be JSON
        return "reachable";
      },
    },
    {
      label: "Staying logged in (securetoken.googleapis.com)",
      run: async () => {
        const r = await fetch("https://securetoken.googleapis.com/v1/token?key=" + API_KEY, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: "grant_type=refresh_token&refresh_token=networkcheck",
        });
        await r.json();
        return "reachable";
      },
    },
    {
      label: "Chat database (" + DB_HOST + ")",
      run: async () => {
        const r = await fetch("https://" + DB_HOST + "/.json");
        const body = await r.json(); // expect {"error":"Permission denied"}, which means we reached it
        if (r.status !== 401 && !(body && body.error)) throw new Error("unexpected HTTP " + r.status);
        return "reachable";
      },
    },
    {
      label: "Live connection (WebSocket)",
      optional: true,
      run: () => new Promise((resolve, reject) => {
        const ws = new WebSocket("wss://" + DB_HOST + "/.ws?v=5&ns=classchat-9a513-default-rtdb");
        const t = setTimeout(() => { ws.close(); reject(new Error("timed out (ClassChat will fall back to slower polling)")); }, 8000);
        ws.onopen = () => { clearTimeout(t); ws.close(); resolve("connected"); };
        ws.onerror = () => { clearTimeout(t); reject(new Error("blocked (ClassChat will fall back to slower polling)")); };
      }),
    },
    {
      label: "Full test: connect to the chat server like the app does",
      run: async () => {
        const { initializeApp } = await import(SDK + "firebase-app.js");
        const { getDatabase, ref, onValue } = await import(SDK + "firebase-database.js");
        const app = initializeApp({ databaseURL: "https://" + DB_HOST }, "check-" + Date.now());
        const db = getDatabase(app);
        const started = performance.now();
        return await new Promise((resolve, reject) => {
          const t = setTimeout(() => reject(new Error("couldn't connect within 15 seconds")), 15000);
          const stop = onValue(ref(db, ".info/connected"), (snap) => {
            if (snap.val() === true) {
              clearTimeout(t);
              stop();
              resolve("connected in " + Math.round(performance.now() - started) + " ms");
            }
          });
        });
      },
    },
  ];

  function addRow(listEl, label) {
    const row = document.createElement("div");
    row.className = "check";
    const icon = document.createElement("div");
    icon.className = "check-icon";
    icon.textContent = "⏳";
    const text = document.createElement("div");
    const name = document.createElement("div");
    name.className = "check-label";
    name.textContent = label;
    const detail = document.createElement("div");
    detail.className = "check-detail";
    detail.textContent = "checking…";
    text.append(name, detail);
    row.append(icon, text);
    listEl.append(row);
    return { icon, detail };
  }

  async function runNetworkCheck(listEl, verdictEl) {
    listEl.replaceChildren();
    verdictEl.className = "verdict";
    verdictEl.textContent = "Running checks… (about 10 seconds)";
    const failed = [];
    await Promise.all(CHECKS.map(async (check) => {
      const row = addRow(listEl, check.label);
      try {
        row.detail.textContent = await check.run();
        row.icon.textContent = "✅";
      } catch (err) {
        row.icon.textContent = check.optional ? "⚠️" : "❌";
        row.detail.textContent = (err && err.message) || "blocked or unreachable";
        if (!check.optional) failed.push(check.label);
      }
    }));
    if (failed.length === 0) {
      verdictEl.className = "verdict good";
      verdictEl.textContent = "✅ ClassChat should work on this network.";
    } else {
      verdictEl.className = "verdict bad";
      verdictEl.textContent = "❌ Blocked on this network: " + failed.join("; ");
    }
  }
  window.runNetworkCheck = runNetworkCheck;

  // Inside the app: wire up the "Network check" pop-up, and offer it if the app is stuck loading.
  function setUpInApp() {
    const dialog = document.getElementById("checkDialog");
    if (!dialog) return;
    const run = () => runNetworkCheck(document.getElementById("checkList"), document.getElementById("checkVerdict"));
    document.querySelectorAll(".open-check").forEach((el) => {
      el.addEventListener("click", (e) => {
        e.preventDefault();
        if (!dialog.open) dialog.showModal();
        run();
      });
    });
    document.getElementById("checkRerun").addEventListener("click", run);
    document.getElementById("checkClose").addEventListener("click", () => dialog.close());

    setTimeout(() => {
      const loading = document.getElementById("loadingScreen");
      if (loading && !loading.hidden) {
        loading.replaceChildren();
        const box = document.createElement("div");
        box.className = "stuck";
        box.textContent = "ClassChat is taking a long time to load. This network might be blocking it. ";
        const btn = document.createElement("button");
        btn.className = "primary open-check";
        btn.type = "button";
        btn.textContent = "Run a network check";
        btn.addEventListener("click", () => { dialog.showModal(); run(); });
        box.append(document.createElement("br"), btn);
        loading.append(box);
      }
    }, 10000);
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", setUpInApp);
  else setUpInApp();
})();
