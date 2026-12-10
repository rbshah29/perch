// Shared by the HUD (app.js) and the settings window (settings.js): the Python bridge,
// icons, and the settings model (pages, per-page items, custom monitor pages, pill metrics).
(() => {
  "use strict";

  // ---------- WebKit2GTK <-> Python RPC Bridge ----------

  let nextReqId = 1;
  const pending = new Map();
  const listeners = new Map();

  window.__hudResolve = (id, ok, data) => {
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    if (ok) entry.resolve(data);
    else entry.reject(new Error(String(data)));
  };

  window.__hudEmit = (eventName, payload) => {
    const set = listeners.get(eventName);
    if (!set) return;
    for (const cb of set) {
      try {
        cb(payload);
      } catch {
        // ignore listener error
      }
    }
  };

  function invoke(cmd, args = {}) {
    return new Promise((resolve, reject) => {
      const handler =
        window.webkit &&
        window.webkit.messageHandlers &&
        window.webkit.messageHandlers.hud;
      if (!handler) {
        reject(new Error("WebKit bridge unavailable"));
        return;
      }
      const id = nextReqId++;
      pending.set(id, { resolve, reject });
      handler.postMessage(JSON.stringify({ id, cmd, args }));
    });
  }

  function listen(eventName, cb) {
    if (!listeners.has(eventName)) listeners.set(eventName, new Set());
    listeners.get(eventName).add(cb);
  }

  // Built-in pages. Settings choose which are on, their order, and which items each shows;
  // custom pages (id "custom-…") hold monitors picked from the catalog in monitors.py. `detect` pages start on only if that tool is installed.
  const PAGE_DEFS = {
    system: {
      title: "System",
      items: [["memory", "Memory"], ["temp", "CPU temp"], ["cpu", "CPU chart"], ["load", "Load"],
        ["disk", "Disk"], ["uptime", "Uptime"], ["power", "Power profile"], ["focus", "Focus button"]],
    },
    shortcuts: { title: "Shortcuts", items: [["status", "Status tile"]] },
    claude: { title: "Claude CLI", items: [["session", "Session"], ["week", "This week"], ["models", "Per-model limits"]] },
    codex: { title: "Codex", detect: "codex", items: [["primary", "5-hour limit"], ["secondary", "Weekly limit"]] },
    antigravity: {
      title: "Antigravity",
      detect: "antigravity",
      items: [["counts", "Prompt counts"], ["chart", "7-day chart"], ["last", "Last used"]],
    },
    media: { title: "Media & Call", items: [["player", "Now playing"], ["audio", "Mic & volume"], ["outputs", "Output devices"]] },
    dev: { title: "Dev Status", items: [["ports", "Ports"], ["containers", "Containers"]] },
    alerts: { title: "Alerts", items: [["controls", "Focus & Test buttons"]] },
  };
  const DEFAULT_ORDER = ["system", "shortcuts", "claude", "codex", "antigravity", "media", "dev", "alerts"];
  const PILL_METRICS = { cpu: "CPU", ram: "RAM", temp: "Temp", disk: "Disk", load: "Load", claude: "Claude", codex: "Codex" };
  const DEFAULT_HEALTH = { id: "custom-health", title: "Health", widgets: ["net", "diskio", "iowait", "failedunits", "updates", "reboot"] };
  const DEFAULT_MONITOR_CONFIG = { ping: ["1.1.1.1:443"], certs: [], endpoints: [], commands: [] };
  const CUSTOM_ID = /^custom-[a-z0-9-]{1,32}$/;
  const MONITOR_ID = /^[a-z0-9]{1,24}$/;
  const DEFAULT_PILL = ["cpu", "ram", "claude"];
  const MAX_PILL = 3;

  // Fills in defaults and drops anything unknown, so a hand-edited or older settings.json is safe.
  function normalizeSettings(raw, detected = {}) {
    const src = raw && typeof raw === "object" ? raw : {};
    const defaultOn = (id) => (PAGE_DEFS[id].detect ? Boolean(detected[PAGE_DEFS[id].detect]) : true);
    const pages = [];
    const seen = new Set();
    const placed = new Set(); // each monitor lives on one page
    const srcPages = Array.isArray(src.pages) ? src.pages : null;
    for (const p of srcPages || []) {
      const id = p && typeof p === "object" ? p.id : p;
      if (typeof id !== "string" || seen.has(id)) continue;
      const on = !(p && typeof p === "object" && p.on === false);
      if (PAGE_DEFS[id]) {
        seen.add(id);
        pages.push({ id, on });
      } else if (CUSTOM_ID.test(id)) {
        seen.add(id);
        const widgets = (Array.isArray(p.widgets) ? p.widgets : [])
          .filter((w) => typeof w === "string" && MONITOR_ID.test(w) && !placed.has(w) && placed.add(w))
          .slice(0, 24);
        const title = typeof p.title === "string" && p.title.trim() ? p.title.trim().slice(0, 24) : "Monitors";
        pages.push({ id, on, custom: true, title, widgets });
      }
    }
    for (const id of DEFAULT_ORDER) {
      if (seen.has(id)) continue;
      pages.push({ id, on: defaultOn(id) });
      // First run: a Health page with a few monitors, right after System.
      if (!srcPages && id === "system") pages.push({ ...DEFAULT_HEALTH, widgets: [...DEFAULT_HEALTH.widgets], on: true, custom: true });
    }
    if (!pages.some((p) => p.on)) pages[0].on = true;

    const items = {};
    const srcItems = src.items && typeof src.items === "object" ? src.items : {};
    for (const id of Object.keys(PAGE_DEFS)) {
      const r = srcItems[id] && typeof srcItems[id] === "object" ? srcItems[id] : {};
      items[id] = {};
      for (const [key] of PAGE_DEFS[id].items) items[id][key] = r[key] !== false;
    }

    const pill = (Array.isArray(src.pill) ? src.pill : DEFAULT_PILL)
      .filter((m, i, a) => PILL_METRICS[m] && a.indexOf(m) === i)
      .slice(0, MAX_PILL);

    const m = src.monitor && typeof src.monitor === "object" ? src.monitor : DEFAULT_MONITOR_CONFIG;
    const list = (v, n) => (Array.isArray(v) ? v.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim()).slice(0, n) : []);
    const monitor = {
      ping: list(m.ping, 4),
      certs: list(m.certs, 6),
      endpoints: list(m.endpoints, 6),
      commands: (Array.isArray(m.commands) ? m.commands : [])
        .filter((c) => c && typeof c.cmd === "string" && c.cmd.trim())
        .map((c) => ({ label: String(c.label || c.cmd).slice(0, 40), cmd: c.cmd.trim() }))
        .slice(0, 4),
    };
    return { version: 2, pages, items, pill, monitor };
  }

  function pageTitle(page) {
    if (!page) return "";
    if (typeof page === "string") return PAGE_DEFS[page] ? PAGE_DEFS[page].title : page;
    return page.custom ? page.title : PAGE_DEFS[page.id].title;
  }

  function newCustomId(pages) {
    let id;
    do id = `custom-${Math.random().toString(36).slice(2, 8)}`;
    while (pages.some((p) => p.id === id));
    return id;
  }

  function escapeHtml(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  // ---------- Icons (single-weight line icons, inherit currentColor) ----------

  const ICON_PATHS = {
    slack: `<rect x="3" y="10" width="8" height="3" rx="1.5"/><rect x="13" y="11" width="8" height="3" rx="1.5"/><rect x="10" y="3" width="3" height="8" rx="1.5"/><rect x="11" y="13" width="3" height="8" rx="1.5"/>`,
    chrome: `<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="3.5"/><path d="M12 8.5h8.2M8.97 13.75 4.9 6.7M15.03 13.75l-4.1 7.1"/>`,
    brave: `<path d="M12 3 5.5 5.5 4.5 11.5c.8 4.2 3.5 7.2 7.5 9.5 4-2.3 6.7-5.3 7.5-9.5L18.5 5.5 12 3z"/><path d="m9 10 3 2 3-2M10.5 15l1.5 1 1.5-1"/>`,
    terminator: `<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M12 4v16M6 9l2.5 2.5L6 14"/>`,
    terminal: `<rect x="3" y="4" width="18" height="16" rx="2"/><path d="m7 9 3.5 3L7 15M13 15h4"/>`,
    files: `<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z"/>`,
    vscode: `<path d="m16 18 6-6-6-6M8 6l-6 6 6 6"/>`,
    app: `<rect x="4" y="4" width="16" height="16" rx="4"/><path d="M9 12h6M12 9v6"/>`,
    globe: `<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>`,
    mail: `<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3.5 6.5 8.5 6.5 8.5-6.5"/>`,
    chat: `<path d="M20 12a8 8 0 0 1-11.6 7.1L4 20l1-4.2A8 8 0 1 1 20 12z"/>`,
    music: `<path d="M9 18V5l11-2v13"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="17.5" cy="16" r="2.5"/>`,
    notes: `<path d="M6 3h9l4 4v14H6z"/><path d="M14 3v5h5M9 13h7M9 17h5"/>`,
    code: `<path d="m8 8-5 4 5 4M16 8l5 4-5 4"/>`,
    calendar: `<rect x="3.5" y="5" width="17" height="15" rx="2"/><path d="M3.5 10h17M8 3v4M16 3v4"/>`,
    android: `<path d="M5 15a7 7 0 0 1 14 0v3H5v-3z"/><path d="M8 9.5 6.5 7M16 9.5 17.5 7"/><circle cx="9.5" cy="13.5" r=".6"/><circle cx="14.5" cy="13.5" r=".6"/>`,
    sun: `<circle cx="12" cy="12" r="4"/><path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6l1.4 1.4M17 17l1.4 1.4M5.6 18.4 7 17M17 7l1.4-1.4"/>`,
    moon: `<path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/>`,
    ghost: `<circle cx="12" cy="12" r="8"/><path d="M12 4a8 8 0 0 1 0 16z" fill="currentColor"/>`,
    snap: `<rect x="4" y="4" width="16" height="16" rx="2"/><rect x="13" y="7" width="4" height="4" rx="1" fill="currentColor"/>`,
    minimize: `<path d="M6 12h12"/>`,
    expand: `<rect x="5" y="5" width="14" height="14" rx="2"/>`,
    close: `<path d="M7 7l10 10M17 7 7 17"/>`,
    refresh: `<path d="M20 11a8 8 0 1 0-2.3 5.7M20 5v6h-6"/>`,
    prev: `<path d="M18 6 9 12l9 6V6zM6 6v12"/>`,
    next: `<path d="m6 6 9 6-9 6V6zM18 6v12"/>`,
    play: `<path d="M8 5.5v13l10.5-6.5L8 5.5z" fill="currentColor"/>`,
    pause: `<path d="M8 5v14M16 5v14" stroke-width="2.5"/>`,
    mic: `<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/>`,
    micOff: `<path d="M15 10V6a3 3 0 0 0-5.7-1.3M9 9v2a3 3 0 0 0 4.6 2.5M5.5 11a6.5 6.5 0 0 0 10.6 5M18.5 11c0 .8-.1 1.5-.4 2.2M12 17.5V21M4 4l16 16"/>`,
    volume: `<path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z"/><path d="M15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11"/>`,
    volumeOff: `<path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z"/><path d="m16 10 4 4M20 10l-4 4"/>`,
    minus: `<path d="M7 12h10"/>`,
    plus: `<path d="M7 12h10M12 7v10"/>`,
    sliders: `<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>`,
    chevDown: `<path d="m7 10 5 5 5-5"/>`,
    chevUp: `<path d="m7 14 5-5 5 5"/>`,
    arrowUp: `<path d="M12 19V5M6.5 10.5 12 5l5.5 5.5"/>`,
    arrowDown: `<path d="M12 5v14M6.5 13.5 12 19l5.5-5.5"/>`,
    trash: `<path d="M5 7h14M10 7V4.5h4V7M7 7l1 13h8l1-13"/>`,
    search: `<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4 4"/>`,
    check: `<path d="m5 12.5 4.5 4.5L19 7.5"/>`,
    pulse: `<path d="M3 12h4l2.5-6 5 12 2.5-6h4"/>`,
    headphones: `<path d="M4 15v-3a8 8 0 0 1 16 0v3"/><rect x="3.5" y="14" width="4" height="6" rx="1.5"/><rect x="16.5" y="14" width="4" height="6" rx="1.5"/>`,
  };

  const icon = (name) => `<svg class="i" viewBox="0 0 24 24" aria-hidden="true">${ICON_PATHS[name] || ""}</svg>`;

  window.Perch = {
    invoke, listen, icon, ICON_PATHS, escapeHtml,
    PAGE_DEFS, DEFAULT_ORDER, PILL_METRICS, DEFAULT_PILL, MAX_PILL, DEFAULT_MONITOR_CONFIG,
    normalizeSettings, pageTitle, newCustomId,
  };
})();
