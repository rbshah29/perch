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

  // ---------- Constants & State ----------

  const GHOST_IDLE_MS = 12000; // 12 seconds of inactivity
  const MIN_SIZE = { width: 344, height: 244 };
  const MAX_WIDTH = 396;
  const DEFAULT_MAX_HEIGHT = 1200;
  const PAGES = ["System", "Shortcuts", "Claude CLI", "Media & Call", "Dev Status", "Alerts"];
  const ALERTS_PAGE_IDX = 5;

  const DOCK_PRESETS = [
    { label: "top-right", pos: { edge: "right", xRatio: 1, yRatio: 0 } },
    { label: "right-edge", pos: { edge: "right", xRatio: 1, yRatio: 0.5 } },
    { label: "bottom-right", pos: { edge: "right", xRatio: 1, yRatio: 1 } },
    { label: "bottom-edge", pos: { edge: "bottom", xRatio: 0.5, yRatio: 1 } },
    { label: "bottom-left", pos: { edge: "left", xRatio: 0, yRatio: 1 } },
    { label: "left-edge", pos: { edge: "left", xRatio: 0, yRatio: 0.5 } },
    { label: "top-left", pos: { edge: "left", xRatio: 0, yRatio: 0 } },
    { label: "top-edge", pos: { edge: "top", xRatio: 0.5, yRatio: 0 } },
  ];

  function loadSavedDock() {
    try {
      const raw = localStorage.getItem("hud.dock");
      if (raw) {
        const p = JSON.parse(raw);
        if (
          ["top", "right", "bottom", "left"].includes(p.edge) &&
          typeof p.xRatio === "number" &&
          typeof p.yRatio === "number"
        ) {
          return {
            edge: p.edge,
            xRatio: Math.max(0, Math.min(1, p.xRatio)),
            yRatio: Math.max(0, Math.min(1, p.yRatio)),
          };
        }
      }
    } catch {
      // ignore
    }
    return { edge: "right", xRatio: 1, yRatio: 0 };
  }

  function loadSavedSize() {
    try {
      const raw = localStorage.getItem("hud.size");
      if (raw) {
        const s = JSON.parse(raw);
        if (typeof s.width === "number" && typeof s.height === "number") {
          return {
            width: Math.max(MIN_SIZE.width, Math.min(MAX_WIDTH, Math.round(s.width))),
            height: Math.max(MIN_SIZE.height, Math.min(DEFAULT_MAX_HEIGHT, Math.round(s.height))),
          };
        }
      }
    } catch {
      // ignore
    }
    return { ...MIN_SIZE };
  }

  const state = {
    page: 0,
    isPill: false,
    ghostEnabled: localStorage.getItem("hud.ghost") !== "false",
    isDimmed: false,
    dnd: false,
    filterAllAlerts: false,
    dock: loadSavedDock(),
    size: loadSavedSize(),
    presetIdx: 0,
    gnomeBridgeActive: false,
    sys: null,
    toggles: null,
    cpuHistory: Array(28).fill(0),
    runningApps: {},
    shortcuts: null, // { shortcuts: [{id,name,icon}], error } from Python
    appFeedback: null,
    claude: null,
    claudeProfile: localStorage.getItem("hud.claudeProfile"),
    mediaAudio: null,
    devStatus: null,
    dockerBusyId: null,
    notifications: [],
    unreadAlerts: false,
    activeBanner: null,
    testToggleFlip: false,
  };

  const root = document.getElementById("app");
  let dimTimer = null;
  let alertGlowTimer = null;
  let lastWheelSwitchMs = 0;
  let dragOrigin = null;
  let resizeOrigin = null;

  // ---------- Helpers ----------

  function fmtUptime(secs) {
    const days = Math.floor(secs / 86400);
    const hrs = Math.floor((secs % 86400) / 3600);
    const mins = Math.floor((secs % 3600) / 60);
    if (days > 0) return `${days}d ${hrs}h`;
    if (hrs > 0) return `${hrs}h ${mins}m`;
    return `${mins}m`;
  }

  function fmtTimeShort(ms) {
    return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }

  function fmtResetMins(mins) {
    if (mins === null || mins === undefined) return "";
    const d = Math.floor(mins / 1440);
    const h = Math.floor((mins % 1440) / 60);
    const m = mins % 60;
    if (d > 0) return `${d}d ${h}h`;
    if (h > 0) return `${h}h ${m}m`;
    return `${m}m`;
  }

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function describeDock(d) {
    if (d.edge === "left" || d.edge === "right") {
      if (d.yRatio <= 0.05) return `top-${d.edge}`;
      if (d.yRatio >= 0.95) return `bottom-${d.edge}`;
      return `${d.edge} edge`;
    }
    if (d.xRatio <= 0.05) return `${d.edge}-left`;
    if (d.xRatio >= 0.95) return `${d.edge}-right`;
    return `${d.edge} edge`;
  }

  // ---------- Ghost / Auto-Dim (12s Inactivity) ----------

  function syncShellClasses() {
    const shell = document.getElementById("hud-shell");
    if (!shell) return;
    shell.classList.toggle("is-pill", state.isPill);
    shell.classList.toggle("is-dimmed", state.ghostEnabled && state.isDimmed && !state.activeBanner);
    shell.classList.toggle("is-alerting", state.activeBanner !== null);
  }

  function clearDimTimer() {
    if (dimTimer !== null) {
      window.clearTimeout(dimTimer);
      dimTimer = null;
    }
  }

  function scheduleDim() {
    clearDimTimer();
    if (!state.ghostEnabled || state.activeBanner) {
      state.isDimmed = false;
      syncShellClasses();
      return;
    }
    dimTimer = window.setTimeout(() => {
      dimTimer = null;
      state.isDimmed = true;
      syncShellClasses();
    }, GHOST_IDLE_MS);
  }

  // mousemove fires constantly; only restart the idle timer a few times a second.
  let lastActivityMs = 0;
  function markActivity() {
    const now = Date.now();
    if (state.isDimmed) {
      state.isDimmed = false;
      syncShellClasses();
    } else if (now - lastActivityMs < 250 && dimTimer !== null) {
      return;
    }
    lastActivityMs = now;
    scheduleDim();
  }

  function wakeWithoutTimer() {
    clearDimTimer();
    if (state.isDimmed) {
      state.isDimmed = false;
      syncShellClasses();
    }
  }

  // ---------- Docking & Pill Mode ----------

  function updateSnapTitle() {
    const snapBtn = document.getElementById("btn-snap");
    if (snapBtn) snapBtn.title = `Docked ${describeDock(state.dock)} · click to move`;
  }

  async function dockWindow(dock) {
    state.dock = dock;
    localStorage.setItem("hud.dock", JSON.stringify(dock));
    try {
      const applied = await invoke("dock_window", dock);
      if (applied) state.dock = applied;
    } catch {
      // ignore
    }
    updateSnapTitle();
  }

  async function cycleDockPreset() {
    state.presetIdx = (state.presetIdx + 1) % DOCK_PRESETS.length;
    await dockWindow(DOCK_PRESETS[state.presetIdx].pos);
  }

  async function setPillMode(pill) {
    if (state.isPill === pill) return;
    state.isPill = pill;
    renderShellContent();
    await invoke("set_pill", { pill }).catch(() => {});
    if (pill) reportView();
    else refreshForPage();
  }

  function goToPage(idx) {
    state.page = (idx + PAGES.length) % PAGES.length;
    if (state.page === ALERTS_PAGE_IDX) state.unreadAlerts = false;
    markActivity();
    render();
    const bodyEl = document.getElementById("hud-body");
    if (bodyEl) bodyEl.scrollTop = 0;
    refreshForPage();
  }

  function switchPage(delta) {
    goToPage(state.page + delta);
  }

  // ---------- Notifications & Shortcuts ----------

  function dismissBanner(focus) {
    if (focus && state.activeBanner) focusAlertTarget(state.activeBanner.category);
    state.activeBanner = null;
    syncShellClasses();
    render();
    scheduleDim();
  }

  function handleIncomingNotification(ev) {
    const isWatched = ev.category === "slack" || ev.category === "chrome";
    state.notifications = [ev, ...state.notifications].slice(0, 20);

    if (!isWatched && !state.filterAllAlerts) {
      render();
      return;
    }

    if (state.page !== ALERTS_PAGE_IDX || state.isPill) state.unreadAlerts = true;

    if (!state.dnd) {
      wakeWithoutTimer();
      state.activeBanner = ev;
      syncShellClasses();
      if (alertGlowTimer !== null) window.clearTimeout(alertGlowTimer);
      alertGlowTimer = window.setTimeout(() => {
        alertGlowTimer = null;
        dismissBanner(false);
      }, 5500);
    }
    render();
  }

  async function launchShortcut(appId, label) {
    markActivity();
    try {
      const result = await invoke("focus_or_launch_app", { appId });
      state.appFeedback = { app: label, status: result === "focused" ? "Brought to front" : "Opening…" };
    } catch {
      state.appFeedback = { app: label, status: "Couldn't open" };
    }
    render();
    window.setTimeout(() => {
      if (state.appFeedback && state.appFeedback.app === label) {
        state.appFeedback = null;
        render();
      }
    }, 2200);
  }

  function focusAlertTarget(category) {
    if (category === "slack" || category === "chrome") {
      invoke("focus_or_launch_app", { appId: category }).catch(() => {});
    }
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
    headphones: `<path d="M4 15v-3a8 8 0 0 1 16 0v3"/><rect x="3.5" y="14" width="4" height="6" rx="1.5"/><rect x="16.5" y="14" width="4" height="6" rx="1.5"/>`,
  };

  const icon = (name) => `<svg class="i" viewBox="0 0 24 24" aria-hidden="true">${ICON_PATHS[name] || ""}</svg>`;

  // Shortcuts come from Python (built-ins or ~/.config/corner-hud/shortcuts.json).
  // This list is only what shows before the first reply arrives.
  const DEFAULT_SHORTCUTS = [
    { id: "slack", name: "Slack", icon: "slack" },
    { id: "chrome", name: "Chrome", icon: "chrome" },
    { id: "brave", name: "Brave", icon: "brave" },
    { id: "terminator", name: "Terminator", icon: "terminator" },
    { id: "terminal", name: "Terminal", icon: "terminal" },
    { id: "files", name: "Files", icon: "files" },
    { id: "vscode", name: "VS Code", icon: "vscode" },
    { id: "android-studio", name: "Android Studio", icon: "android" },
  ];

  // ---------- Renderers (pure: state -> HTML string) ----------

  const levelClass = (pct, warnAt, highAt) => (pct >= highAt ? "high" : pct >= warnAt ? "warn" : "");

  function renderSparkline(values) {
    const w = 200;
    const h = 48;
    const maxIdx = Math.max(values.length - 1, 1);
    const pts = values
      .map((v, i) => {
        const y = h - (Math.max(0, Math.min(100, v)) / 100) * (h - 4) - 2;
        return `${((i / maxIdx) * w).toFixed(1)},${y.toFixed(1)}`;
      })
      .join(" ");
    return `
      <svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">
        <polygon class="spark-area" points="0,${h} ${pts} ${w},${h}" />
        <polyline class="spark-line" points="${pts}" vector-effect="non-scaling-stroke" />
      </svg>`;
  }

  function renderSystemPage() {
    const s = state.sys;
    if (!s) return `<div class="empty">Reading system stats…</div>`;

    const t = state.toggles;
    const profMap = { performance: "Performance", balanced: "Balanced", "power-saver": "Power saver" };
    const profName = t && t.powerProfile ? profMap[t.powerProfile] || t.powerProfile : "Power";
    const battery =
      t && t.batteryPercent !== null && t.batteryPercent !== undefined
        ? ` · <span class="num">${t.batteryPercent}%</span>${t.batteryCharging ? "+" : ""}`
        : "";
    const ramLevel = levelClass(s.ramPercent, 70, 85);
    const hasTemp = s.cpuTempC !== null && s.cpuTempC !== undefined;
    const tempLevel = hasTemp ? levelClass(s.cpuTempC, 80, 90) : "";
    const cpuLevel = levelClass(s.cpuPercent, 70, 90);
    const hasDisk = s.diskPercent !== null && s.diskPercent !== undefined;
    const diskLevel = hasDisk ? levelClass(s.diskPercent, 80, 90) : "";
    const loadTip =
      `Load average (1 min): ${s.load1m.toFixed(2)}. How many processes are running or waiting for the CPU. ` +
      `Below ${s.cpuCores} (your core count) means the CPU is keeping up.`;
    const diskTip = hasDisk
      ? `Disk (/): ${s.diskPercent.toFixed(0)}% used · ${s.diskFreeGb.toFixed(0)} GB free of ${s.diskTotalGb.toFixed(0)} GB`
      : "Disk usage unavailable";

    return `
      <div class="sys-feature">
        <div class="readout" title="Memory: ${s.ramUsedGb.toFixed(1)} of ${s.ramTotalGb.toFixed(1)} GB in use">
          <span class="label">Memory · <span class="num">${s.ramUsedGb.toFixed(1)} / ${s.ramTotalGb.toFixed(1)} GB</span></span>
          <span class="big num ${ramLevel}">${s.ramPercent.toFixed(0)}%</span>
        </div>
        <div class="readout" title="${hasTemp ? `CPU temperature: ${s.cpuTempC.toFixed(0)}°C` : "No CPU temperature sensor found"}">
          <span class="label">CPU temp · ${hasTemp ? (tempLevel === "high" ? "hot" : tempLevel === "warn" ? "warm" : "normal") : "no sensor"}</span>
          <span class="big num ${tempLevel}">${hasTemp ? `${Math.round(s.cpuTempC)}°C` : "—"}</span>
        </div>
      </div>

      <div class="cpu-row fill" title="CPU: ${s.cpuPercent.toFixed(0)}% busy across ${s.cpuCores} cores (last minute shown)">
        <div class="cpu-row-text">
          <span class="label">CPU</span>
          <b class="num ${cpuLevel}">${s.cpuPercent.toFixed(0)}%</b>
          <span class="label num">${s.cpuCores} cores</span>
        </div>
        <div class="spark">${renderSparkline(state.cpuHistory)}</div>
      </div>

      <div class="stats">
        <div class="stat" title="${loadTip}"><span class="label">Load</span><b class="num">${s.load1m.toFixed(2)}</b></div>
        <div class="stat" title="${diskTip}"><span class="label">Disk</span><b class="num ${diskLevel}">${hasDisk ? `${s.diskPercent.toFixed(0)}%` : "—"}</b></div>
        <div class="stat" title="Uptime: ${fmtUptime(s.uptimeSecs)}"><span class="label">Up</span><b class="num">${fmtUptime(s.uptimeSecs)}</b></div>
      </div>

      <div class="toggles">
        <button class="ctl" data-action="power" title="Switch power profile">
          <span class="ctl-label">${escapeHtml(profName)}${battery}</span>
        </button>
        <button class="ctl ${state.dnd ? "danger" : ""}" data-action="dnd" title="Silence notification flashes" aria-pressed="${state.dnd}">
          <span class="ctl-label">${state.dnd ? "Silenced" : "Focus"}</span>
        </button>
      </div>`;
  }

  function renderShortcutsPage() {
    const list = (state.shortcuts && state.shortcuts.shortcuts) || DEFAULT_SHORTCUTS;
    const tiles = list.map((app) => {
      const running = Boolean(state.runningApps[app.id]);
      return `
        <button class="app-tile ${running ? "running" : ""}" data-action="launch" data-app-id="${escapeHtml(app.id)}" data-app-name="${escapeHtml(app.name)}"
          title="${running ? "Bring" : "Open"} ${escapeHtml(app.name)}${running ? " to front" : ""}">
          <span class="app-icon">${icon(ICON_PATHS[app.icon] ? app.icon : "app")}</span>
          <span class="app-tile-name">${escapeHtml(app.name)}</span>
        </button>`;
    }).join("");

    let status;
    const cfgError = state.shortcuts && state.shortcuts.error;
    if (state.appFeedback) {
      status = `<div class="app-status"><b>${escapeHtml(state.appFeedback.app)}</b><span>${escapeHtml(state.appFeedback.status)}</span></div>`;
    } else if (cfgError) {
      status = `<div class="app-status is-warn" title="${escapeHtml(cfgError)}"><b>Check shortcuts.json</b><span class="ellipsis">${escapeHtml(cfgError)}</span></div>`;
    } else if (state.gnomeBridgeActive) {
      status = `<div class="app-status" title="GNOME bridge active: focuses Wayland and XWayland windows"><span><i class="legend-dot"></i>Running</span></div>`;
    } else {
      status = `<button class="app-status" data-action="install-bridge" title="Install the GNOME bridge so Wayland windows can be focused"><b>Enable focus</b><span>Install bridge</span></button>`;
    }

    if (list.length === 0) {
      return `<div class="empty">No shortcuts configured<small>Run <b>corner-hud --init-shortcuts</b> to create shortcuts.json</small></div>`;
    }
    return `<div class="apps-grid">${tiles}${status}</div>`;
  }

  function renderQuotaRow(label, win, extraClass = "") {
    if (!win) return "";
    const pct = Math.max(0, Math.min(100, Number(win.utilization) || 0));
    const lvl = levelClass(pct, 60, 85);
    const resetWhen = win.resetLabel ? `Resets ${escapeHtml(win.resetLabel)}` : "";
    const resetIn =
      win.resetInMins !== null && win.resetInMins !== undefined ? `resets in ${fmtResetMins(win.resetInMins)}` : "";
    return `
      <div class="${extraClass}" title="${resetWhen}">
        <div class="quota-top">
          <span class="ellipsis">${escapeHtml(label)}${resetIn ? `<span class="quota-reset num"> · ${resetIn}</span>` : ""}</span>
          <span class="quota-pct num ${lvl}">${Math.round(pct)}%</span>
        </div>
        <div class="bar"><i class="${lvl}" style="width:${pct.toFixed(1)}%"></i></div>
        ${resetWhen ? `<div class="quota-when num tall">${resetWhen}</div>` : ""}
      </div>`;
  }

  function renderClaudePage() {
    const c = state.claude;
    if (!c) return `<div class="empty">Fetching Claude usage…</div>`;

    const multi = c.availableProfiles && c.availableProfiles.length > 1;
    const right = `
      <div class="claude-head-right">
        <button class="ctl sm" data-action="claude-profile" title="${escapeHtml(c.activeProfile || "default")}${multi ? " · switch profile" : ""}" ${multi ? "" : "disabled"}><span class="ctl-label">${escapeHtml(c.activeProfile || "default")}</span></button>
        <button class="icon-btn" data-action="claude-refresh" aria-label="Refresh usage" title="${c.updatedAtMs ? `Updated ${fmtTimeShort(c.updatedAtMs)} · refresh` : "Refresh"}">${icon("refresh")}</button>
      </div>`;
    const left = `
      <div class="claude-head-left">
        ${c.subscription ? `<b title="${escapeHtml(c.subscription)}">${escapeHtml(c.subscription)}</b>` : ""}
        <span class="label ellipsis" title="${escapeHtml(c.activeModel || "Claude Code")}">${escapeHtml(c.activeModel || "Claude Code")}</span>
      </div>`;

    if (!c.session && !c.week) {
      return `
        <div class="claude-head">${left}${right}</div>
        <div class="empty">
          ${escapeHtml(c.error || "Usage unavailable")}
          <small>Run <b>claude</b> once to refresh sign-in</small>
        </div>`;
    }

    // Default size: session, week and one per-model limit. Tall: every limit the API reports.
    const modelRows = [
      ["This week · Sonnet", c.weekSonnet],
      ["This week · Opus", c.weekOpus],
    ].filter(([, w]) => w);
    const extra = modelRows
      .map(([label, w], i) => renderQuotaRow(label, w, i === 0 ? "" : "tall"))
      .join("");
    const foot = c.error
      ? `<div class="foot-note warn">${escapeHtml(c.error)}</div>`
      : c.updatedAtMs
      ? `<div class="foot-note num tall">Updated ${fmtTimeShort(c.updatedAtMs)}</div>`
      : "";

    return `
      <div class="claude-head">${left}${right}</div>
      <div class="quota-list">
        ${renderQuotaRow("Session", c.session)}
        ${renderQuotaRow("This week", c.week)}
        ${extra}
      </div>
      ${foot}`;
  }

  function renderMediaPage() {
    const ma = state.mediaAudio;
    if (!ma) return `<div class="empty">Checking audio…</div>`;

    const m = ma.media || {};
    const mic = ma.mic || {};
    const out = ma.output || {};
    const isPlaying = m.status === "Playing";
    const title = m.title || (m.hasPlayer ? m.status || "Ready" : "Nothing playing");
    const sub = m.artist || (m.hasPlayer ? m.player || "" : "Start something in Spotify or a browser");
    const vol = out.muted ? "Muted" : out.volume !== null && out.volume !== undefined ? `${out.volume}%` : "—";
    const volPct = out.muted ? 0 : Math.max(0, Math.min(100, Number(out.volume) || 0));
    const outLabel = out.label || "Default output";
    const sinks = out.sinks || [];

    return `
      <div class="now-playing">
        <div class="track">
          <span class="label" title="${escapeHtml(m.player || "Media")}">${escapeHtml(m.player || "Media")}</span>
          <span class="track-title" title="${escapeHtml(title)}">${escapeHtml(title)}</span>
          <span class="track-sub" title="${escapeHtml(sub)}">${escapeHtml(sub)}</span>
          ${m.album ? `<span class="track-album tall" title="${escapeHtml(m.album)}">${escapeHtml(m.album)}</span>` : ""}
        </div>
        <div class="transport">
          <button class="icon-btn" data-action="media" data-media-act="prev" title="Previous" aria-label="Previous">${icon("prev")}</button>
          <button class="icon-btn play" data-action="media" data-media-act="play-pause" aria-label="${isPlaying ? "Pause" : "Play"}" title="${isPlaying ? "Pause" : "Play"}">${icon(isPlaying ? "pause" : "play")}</button>
          <button class="icon-btn" data-action="media" data-media-act="next" title="Next" aria-label="Next">${icon("next")}</button>
        </div>
      </div>

      <div class="audio-row">
        <button class="ctl ${mic.muted ? "danger" : ""}" data-action="mic" title="Mute or unmute your microphone">
          ${icon(mic.muted ? "micOff" : "mic")}<span class="ctl-label">${mic.muted ? "Mic muted" : "Mic on"}</span>
        </button>
        <div class="stepper">
          <button class="icon-btn" data-action="vol-mute" aria-label="${out.muted ? "Unmute" : "Mute"} output" title="${out.muted ? "Unmute" : "Mute"} output">${icon(out.muted ? "volumeOff" : "volume")}</button>
          <button class="icon-btn" data-action="vol" data-delta="-5" title="Volume down" aria-label="Volume down">${icon("minus")}</button>
          <span class="vol num">${vol}</span>
          <button class="icon-btn" data-action="vol" data-delta="5" title="Volume up" aria-label="Volume up">${icon("plus")}</button>
        </div>
      </div>

      <div class="bar vol-bar tall"><i style="width:${volPct}%"></i></div>

      ${
        sinks.length > 1
          ? `<div class="tall">
              <div class="section-head">Output</div>
              <div class="list">${sinks
                .map(
                  (k) => `
                <button class="list-row sink-row ${k.active ? "is-active" : ""}" data-action="set-sink" data-sink="${escapeHtml(k.name)}" title="${escapeHtml(k.label)}" ${k.active ? "disabled" : ""}>
                  <span class="list-row-left">${icon("headphones")}<span class="ellipsis">${escapeHtml(k.label)}</span></span>
                  ${k.active ? `<span class="label">In use</span>` : ""}
                </button>`
                )
                .join("")}</div>
            </div>`
          : ""
      }

      <div class="output-row ${sinks.length > 1 ? "short-only" : ""}">
        <span class="output-name" title="${escapeHtml(outLabel)}">${icon("headphones")}<span class="ellipsis">${escapeHtml(outLabel)}</span></span>
        <button class="ctl sm" data-action="sink" title="Next output device"${out.sinkCount < 2 ? " disabled" : ""}>
          <span class="ctl-label">Switch${out.sinkCount > 1 ? ` <span class="num">(${out.sinkCount})</span>` : ""}</span>
        </button>
      </div>`;
  }

  function renderDevStatusPage() {
    const dev = state.devStatus;
    if (!dev) return `<div class="empty">Scanning ports and containers…</div>`;

    const ports = dev.ports || [];
    let extrasSeen = 0;
    const portsHtml = ports
      .map((p) => {
        const tallOnly = p.extra && ++extrasSeen > 4;
        const openable = p.up && p.http;
        const what = p.label ? ` (${p.label})` : "";
        const title = openable ? `Open localhost:${p.port}${what}` : p.up ? `Listening on ${p.port}${what}` : `${p.port}${what} closed`;
        return `
          <button class="port ${p.up ? "is-up" : ""} ${openable ? "is-openable" : ""} ${tallOnly ? "tall" : ""}" ${openable ? `data-action="open-port" data-port="${p.port}"` : ""} title="${escapeHtml(title)}">
            <span class="dot ${p.up ? "up" : "down"}"></span><span class="num">${p.port}</span><small>${escapeHtml(p.label)}</small>
          </button>`;
      })
      .join("");

    const docker = dev.docker || { available: false, containers: [] };
    const containers = docker.containers || [];
    let dockerHtml;
    if (!docker.available) {
      dockerHtml = `<div class="empty">${escapeHtml(docker.error || "Docker unavailable")}</div>`;
    } else if (containers.length === 0) {
      dockerHtml = `<div class="empty">No containers</div>`;
    } else {
      dockerHtml = `<div class="list">${containers
        .map((c) => {
          const busy = state.dockerBusyId === c.id;
          const act = c.running ? "restart" : "start";
          return `
            <div class="list-row" title="${escapeHtml(c.status)}">
              <div class="list-row-left">
                <span class="dot ${c.running ? "up" : "down"}"></span>
                <span class="row-text"><span class="ellipsis" title="${escapeHtml(c.name)}">${escapeHtml(c.name)}</span><small class="ellipsis tall">${escapeHtml(c.status)}</small></span>
              </div>
              <div class="row-actions">
                ${c.running && c.hostPort ? `<button class="link-btn num" data-action="open-port" data-port="${c.hostPort}" title="Open localhost:${c.hostPort}">:${c.hostPort}</button>` : ""}
                <button class="ctl sm" data-action="docker" data-docker-id="${escapeHtml(c.id)}" data-docker-act="${act}" ${busy ? "disabled" : ""}>
                  ${busy ? "…" : c.running ? "Restart" : "Start"}
                </button>
              </div>
            </div>`;
        })
        .join("")}</div>`;
    }

    const upPorts = ports.filter((p) => p.up).length;
    const upContainers = containers.filter((c) => c.running).length;
    return `
      <div class="section-head">
        <span>Ports · <span class="num">${upPorts} listening</span></span>
        <button class="icon-btn" data-action="dev-refresh" title="Refresh" aria-label="Refresh">${icon("refresh")}</button>
      </div>
      ${ports.length ? `<div class="ports">${portsHtml}</div>` : `<div class="label">No ports to watch</div>`}
      <div class="section-head"><span>Containers · <span class="num">${upContainers} of ${containers.length} running</span></span></div>
      ${dockerHtml}`;
  }

  function renderAlertsPage() {
    const visible = state.notifications
      .filter((n) => state.filterAllAlerts || n.category === "slack" || n.category === "chrome")
      .slice(0, 15);

    const listHtml = visible.length
      ? `<div class="list">${visible
          .map(
            (n) => `
          <div class="alert-item" role="button" tabindex="0" data-action="focus-alert" data-alert-cat="${escapeHtml(n.category)}"
            title="${escapeHtml(`${n.appName}: ${n.summary}${n.body ? `\n${n.body}` : ""}`)}">
            <div class="alert-item-top">
              <span class="alert-item-app">${escapeHtml(n.appName)}</span>
              <span class="alert-item-title">${escapeHtml(n.summary)}</span>
              <span class="alert-item-time num">${fmtTimeShort(n.timestampMs)}</span>
            </div>
            ${n.body ? `<div class="alert-item-body">${escapeHtml(n.body)}</div>` : ""}
          </div>`
          )
          .join("")}</div>`
      : `<div class="empty">No notifications yet<small>Slack and Chrome messages will appear here</small></div>`;

    // Labels never wrap or clip: fitAlertsToolbar() steps down to a short label, then to icons,
    // and only if even that doesn't fit does the row scroll sideways (scrollbar hidden).
    return `
      <div class="toolbar" id="alerts-toolbar">
        <div class="segmented" role="group" aria-label="Which notifications to show">
          <button class="${!state.filterAllAlerts ? "active" : ""}" data-action="filter" data-all="0" aria-pressed="${!state.filterAllAlerts}"
            title="Show Slack and Chrome notifications only" aria-label="Slack and Chrome"><span class="lbl-long">Slack &amp; Chrome</span><span class="lbl-short">Slack+Chrome</span><span class="lbl-icon">${icon("slack")}${icon("chrome")}</span></button>
          <button class="${state.filterAllAlerts ? "active" : ""}" data-action="filter" data-all="1" aria-pressed="${state.filterAllAlerts}"
            title="Show notifications from every app">All</button>
        </div>
        <div class="toolbar-right">
          <button class="ctl ${state.dnd ? "danger" : ""}" data-action="dnd" title="Silence notification flashes" aria-pressed="${state.dnd}">${state.dnd ? "Silenced" : "Focus"}</button>
          <button class="ctl" data-action="test-glow" title="Send a sample notification">Test</button>
        </div>
      </div>
      <div class="alerts-scroll">${listHtml}</div>`;
  }

  const TOOLBAR_FIT_STEPS = ["fit-short", "fit-icons"];

  function fitAlertsToolbar() {
    const bar = document.getElementById("alerts-toolbar");
    if (!bar) return;
    bar.classList.remove(...TOOLBAR_FIT_STEPS);
    for (const step of TOOLBAR_FIT_STEPS) {
      if (bar.scrollWidth <= bar.clientWidth + 1) return;
      bar.classList.remove(...TOOLBAR_FIT_STEPS);
      bar.classList.add(step);
    }
  }

  const PAGE_RENDERERS = [
    renderSystemPage,
    renderShortcutsPage,
    renderClaudePage,
    renderMediaPage,
    renderDevStatusPage,
    renderAlertsPage,
  ];

  // ---------- Theme (light / dark; follows the system until chosen) ----------

  const darkQuery = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;

  function currentTheme() {
    const saved = localStorage.getItem("hud.theme");
    if (saved === "light" || saved === "dark") return saved;
    return darkQuery && darkQuery.matches ? "dark" : "light";
  }

  function themeTitle() {
    return currentTheme() === "dark" ? "Switch to light" : "Switch to dark";
  }

  function applyTheme() {
    document.documentElement.dataset.theme = currentTheme();
    const btn = document.getElementById("btn-theme");
    if (btn) {
      btn.innerHTML = icon(currentTheme() === "dark" ? "sun" : "moon");
      btn.title = themeTitle();
      btn.setAttribute("aria-label", themeTitle());
    }
  }

  // ---------- Height tiers ----------
  // Extra details carry class "tall" and appear once the window has room for them;
  // "short-only" bits are their compact stand-ins. Pure CSS swap: no re-render on resize.

  const TALL_MIN_HEIGHT = 330;

  function syncHeightTier() {
    document.documentElement.classList.toggle("is-tall", window.innerHeight >= TALL_MIN_HEIGHT);
  }

  // ---------- Compact pages ----------
  // The window keeps the size the user set. Pages with a fixed amount of content stay compact and
  // top-aligned (no stretched gaps); System and Shortcuts stretch so the chart and tiles fill the height.

  const COMPACT_PAGES = new Set([2, 3, 4, 5]);

  // ---------- DOM ----------

  // Only touch the DOM when the markup actually changed (polls mostly return identical data).
  function setHTML(el, html) {
    if (!el || el.__html === html) return false;
    el.__html = html;
    el.innerHTML = html;
    return true;
  }

  function mountOuterShell() {
    root.innerHTML = `<div class="viewport"><div class="hud-shell" id="hud-shell"></div></div>`;
    renderShellContent();
  }

  function renderShellContent() {
    const shell = document.getElementById("hud-shell");
    if (!shell) return;

    if (state.isPill) {
      shell.innerHTML = `
        <div class="pill-bar" id="drag-handle">
          <span class="status-led" id="pill-led"></span>
          <div class="pill-slot" id="pill-slot"></div>
          <button class="icon-btn" data-action="expand" title="Expand (double-click or P)" aria-label="Expand (double-click or P)">${icon("expand")}</button>
        </div>`;
    } else {
      shell.innerHTML = `
        <header class="hud-header" id="drag-handle">
          <div class="page-title" id="page-title"></div>
          <div class="header-controls">
            <button class="icon-btn" id="btn-theme" data-action="theme" aria-label="${themeTitle()}" title="${themeTitle()}">${icon(currentTheme() === "dark" ? "sun" : "moon")}</button>
            <button class="icon-btn ${state.ghostEnabled ? "active" : ""}" id="btn-ghost" data-action="ghost" title="Ghost mode: turn see-through when idle" aria-label="Ghost mode: turn see-through when idle">${icon("ghost")}</button>
            <button class="icon-btn" id="btn-snap" data-action="snap" aria-label="Move to next corner">${icon("snap")}</button>
            <button class="icon-btn" data-action="pill" title="Collapse (double-click bar or P)" aria-label="Collapse (double-click bar or P)">${icon("minimize")}</button>
            <button class="icon-btn close-btn" data-action="close" title="Close" aria-label="Close">${icon("close")}</button>
          </div>
        </header>
        <div id="banner-slot"></div>
        <main class="hud-body" id="hud-body"></main>
        <footer class="hud-footer" title="Scroll here to switch pages">
          <div class="page-dots" id="page-dots"></div>
          <div class="footer-hint">Scroll to switch</div>
          <div class="resize-edge-bottom" id="resize-edge-bottom" title="Drag to resize"></div>
          <div class="resize-grip" id="resize-grip" title="Drag to resize · double-click to toggle size"></div>
        </footer>`;
      updateSnapTitle();
    }

    syncShellClasses();
    render();
  }

  function renderPill() {
    const led = document.getElementById("pill-led");
    if (led) led.className = `status-led ${state.activeBanner || state.unreadAlerts ? "unread" : ""}`;
    const slot = document.getElementById("pill-slot");
    if (!slot) return;

    if (state.activeBanner) {
      const b = state.activeBanner;
      setHTML(
        slot,
        `<div class="pill-alert-text" role="button" tabindex="0" data-action="banner" title="${escapeHtml(`${b.appName}: ${b.summary}`)}">
          <span class="app-tag">${escapeHtml(b.appName)}</span>
          <span class="ellipsis">${escapeHtml(b.summary)}${b.body ? ` — ${escapeHtml(b.body)}` : ""}</span>
        </div>`
      );
      return;
    }
    const pct = (v) => (v === null || v === undefined ? "—" : `${Math.round(v)}%`);
    setHTML(
      slot,
      `<div class="pill-metrics num">
        <span>CPU<b>${pct(state.sys && state.sys.cpuPercent)}</b></span>
        <span>RAM<b>${pct(state.sys && state.sys.ramPercent)}</b></span>
        <span>Claude<b>${pct(state.claude && state.claude.session && state.claude.session.utilization)}</b></span>
      </div>`
    );
  }

  function render() {
    if (state.isPill) {
      renderPill();
      return;
    }

    setHTML(
      document.getElementById("page-title"),
      `<span class="ellipsis">${PAGES[state.page]}</span><span class="page-count num">${state.page + 1}/${PAGES.length}</span>`
    );

    const b = state.activeBanner;
    setHTML(
      document.getElementById("banner-slot"),
      b
        ? `<div class="alert-banner" role="button" tabindex="0" data-action="banner" title="${escapeHtml(`Open ${b.appName}: ${b.summary}`)}">
            <div class="alert-banner-top"><span class="app-tag">${escapeHtml(b.appName)}</span><span class="alert-banner-title">${escapeHtml(b.summary)}</span></div>
            ${b.body ? `<div class="alert-banner-body">${escapeHtml(b.body)}</div>` : ""}
          </div>`
        : ""
    );

    const bodyEl = document.getElementById("hud-body");
    if (bodyEl) {
      const prevScroll = bodyEl.scrollTop;
      const listEl = bodyEl.querySelector(".alerts-scroll");
      const prevListScroll = listEl ? listEl.scrollTop : 0;
      bodyEl.dataset.page = String(state.page);
      bodyEl.classList.toggle("is-compact", COMPACT_PAGES.has(state.page));
      setHTML(bodyEl, PAGE_RENDERERS[state.page]());
      bodyEl.scrollTop = prevScroll;
      if (state.page === ALERTS_PAGE_IDX) {
        const newList = bodyEl.querySelector(".alerts-scroll");
        if (newList && newList !== listEl) newList.scrollTop = prevListScroll;
        fitAlertsToolbar();
      }
    }

    setHTML(
      document.getElementById("page-dots"),
      PAGES.map(
        (name, idx) =>
          `<button class="page-dot ${state.page === idx ? "active" : ""} ${idx === ALERTS_PAGE_IDX && state.unreadAlerts ? "has-unread" : ""}" data-action="page" data-page-idx="${idx}" title="${name}" aria-label="${name}"${state.page === idx ? ' aria-current="page"' : ""}></button>`
      ).join("")
    );
  }

  // ---------- Actions (one delegated click listener for the whole HUD) ----------

  async function call(cmd, args, key) {
    markActivity();
    try {
      state[key] = await invoke(cmd, args);
      render();
    } catch {
      // ignore
    }
  }

  const ACTIONS = {
    page: (el) => goToPage(Number(el.dataset.pageIdx)),
    expand: () => setPillMode(false),
    pill: () => setPillMode(true),
    snap: () => cycleDockPreset(),
    close: () => invoke("close_window").catch(() => {}),
    theme: () => {
      localStorage.setItem("hud.theme", currentTheme() === "dark" ? "light" : "dark");
      applyTheme();
    },
    ghost: (el) => {
      state.ghostEnabled = !state.ghostEnabled;
      localStorage.setItem("hud.ghost", String(state.ghostEnabled));
      el.classList.toggle("active", state.ghostEnabled);
      if (state.ghostEnabled) scheduleDim();
      else wakeWithoutTimer();
    },
    banner: () => dismissBanner(true),

    power: () => call("cycle_power_profile", {}, "toggles"),
    dnd: () => {
      state.dnd = !state.dnd;
      render();
    },

    launch: (el) => launchShortcut(el.dataset.appId, el.dataset.appName || el.dataset.appId),
    "install-bridge": async () => {
      state.appFeedback = { app: "GNOME bridge", status: "Installing…" };
      render();
      try {
        const res = await invoke("install_gnome_bridge");
        state.gnomeBridgeActive = Boolean(res && res.active);
        state.appFeedback = {
          app: "GNOME bridge",
          status: state.gnomeBridgeActive ? "Enabled" : "Log out and back in",
        };
      } catch {
        state.appFeedback = { app: "GNOME bridge", status: "Run --install-bridge" };
      }
      render();
      window.setTimeout(() => {
        if (state.appFeedback && state.appFeedback.app === "GNOME bridge") {
          state.appFeedback = null;
          render();
        }
      }, 3500);
    },

    "claude-profile": () => {
      const profiles = state.claude ? state.claude.availableProfiles || [] : [];
      if (profiles.length <= 1) return;
      const next = profiles[(profiles.indexOf(state.claude.activeProfile) + 1) % profiles.length];
      state.claudeProfile = next;
      localStorage.setItem("hud.claudeProfile", next);
      refreshClaude(true);
    },
    "claude-refresh": () => refreshClaude(true),

    media: (el) => call("media_action", { action: el.dataset.mediaAct }, "mediaAudio"),
    mic: () => call("toggle_mic_mute", {}, "mediaAudio"),
    "vol-mute": () => call("toggle_output_mute", {}, "mediaAudio"),
    vol: (el) => call("adjust_volume", { delta: Number(el.dataset.delta) }, "mediaAudio"),
    sink: () => call("cycle_audio_output", {}, "mediaAudio"),
    "set-sink": (el) => call("set_audio_output", { name: el.dataset.sink }, "mediaAudio"),

    "dev-refresh": () => refreshDevStatus(),
    "open-port": (el) => invoke("open_local_port", { port: Number(el.dataset.port) }).catch(() => {}),
    docker: async (el) => {
      const id = el.dataset.dockerId;
      state.dockerBusyId = id;
      render();
      try {
        state.devStatus = await invoke("docker_action", { id, action: el.dataset.dockerAct || "restart" });
      } catch {
        // ignore
      } finally {
        state.dockerBusyId = null;
        render();
      }
    },

    filter: (el) => {
      state.filterAllAlerts = el.dataset.all === "1";
      render();
    },
    "test-glow": () => {
      state.testToggleFlip = !state.testToggleFlip;
      invoke("trigger_test_notification", { appKind: state.testToggleFlip ? "slack" : "chrome" }).catch(() => {});
    },
    "focus-alert": (el) => focusAlertTarget(el.dataset.alertCat || ""),
  };

  // ---------- Polling (page-aware, never overlapping) ----------

  const inFlight = new Set();
  async function fetchInto(cmd, args, key, isVisible) {
    if (inFlight.has(cmd)) return;
    inFlight.add(cmd);
    try {
      state[key] = await invoke(cmd, args);
      if (isVisible()) render();
    } catch {
      // ignore
    } finally {
      inFlight.delete(cmd);
    }
  }

  const onPage = (idx) => () => !state.isPill && state.page === idx;

  async function refreshSystem() {
    if (inFlight.has("sys")) return;
    inFlight.add("sys");
    try {
      const stats = await invoke("get_system_stats");
      state.sys = stats;
      state.cpuHistory.push(stats.cpuPercent);
      if (state.cpuHistory.length > 28) state.cpuHistory.shift();
      if (state.isPill || state.page === 0) render();
    } catch {
      // ignore
    } finally {
      inFlight.delete("sys");
    }
  }

  const refreshQuickToggles = () => fetchInto("get_quick_toggles", {}, "toggles", onPage(0));
  const refreshRunningApps = () => fetchInto("get_running_apps", {}, "runningApps", onPage(1));
  const refreshShortcuts = () => fetchInto("get_shortcuts", {}, "shortcuts", onPage(1));
  const refreshMedia = () => fetchInto("get_media_audio", {}, "mediaAudio", onPage(3));
  const refreshDevStatus = () => fetchInto("get_dev_status", {}, "devStatus", onPage(4));
  const refreshClaude = (force = false) =>
    fetchInto("get_claude_usage", { profile: state.claudeProfile, force }, "claude", () => state.isPill || state.page === 2);

  // Data that is only shown on one page is only fetched while that page is open.
  const PAGE_REFRESH = {
    0: refreshQuickToggles,
    1: () => {
      refreshShortcuts(); // picks up edits to shortcuts.json when the page is opened
      refreshRunningApps();
    },
    3: refreshMedia,
    4: refreshDevStatus,
  };

  // Tells Python what is on screen so it runs only the watchers that page needs.
  function reportView() {
    invoke("set_view", { page: state.page, pill: state.isPill }).catch(() => {});
  }

  function refreshForPage() {
    reportView();
    if (state.isPill) return;
    const fn = PAGE_REFRESH[state.page];
    if (fn) fn();
  }

  function every(ms, fn) {
    window.setInterval(fn, ms);
  }

  // ---------- Global Interactions ----------

  function setupGlobalInteractions() {
    root.addEventListener("click", (e) => {
      const el = e.target.closest("[data-action]");
      if (!el || el.disabled) return;
      const fn = ACTIONS[el.dataset.action];
      if (fn) fn(el);
    });

    root.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      const el = e.target.closest('[data-action][role="button"]');
      if (!el) return;
      e.preventDefault();
      el.click();
    });

    root.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      if (e.target.closest("#resize-grip")) {
        resizeOrigin = { x: e.screenX, y: e.screenY, edge: "se" };
      } else if (e.target.closest("#resize-edge-bottom")) {
        resizeOrigin = { x: e.screenX, y: e.screenY, edge: "s" };
      } else if (e.target.closest("#drag-handle") && !e.target.closest("button, [data-action]")) {
        dragOrigin = { x: e.screenX, y: e.screenY };
      }
    });

    root.addEventListener("dblclick", (e) => {
      if (e.target.closest("#resize-grip")) {
        resizeOrigin = null;
        const isDefault = state.size.width <= MIN_SIZE.width + 6 && state.size.height <= MIN_SIZE.height + 6;
        const target = isDefault ? { width: 376, height: 320 } : { ...MIN_SIZE };
        state.size = { ...target };
        localStorage.setItem("hud.size", JSON.stringify(state.size));
        invoke("set_size", target).catch(() => {});
        return;
      }
      if (e.target.closest("#drag-handle") && !e.target.closest("button, [data-action]")) {
        dragOrigin = null;
        setPillMode(!state.isPill);
      }
    });

    window.addEventListener("mousemove", (e) => {
      markActivity();
      if (resizeOrigin) {
        if (Math.abs(e.screenX - resizeOrigin.x) >= 3 || Math.abs(e.screenY - resizeOrigin.y) >= 3) {
          const edge = resizeOrigin.edge || "se";
          resizeOrigin = null;
          invoke("start_resize", { edge }).catch(() => {});
        }
        return;
      }
      if (!dragOrigin) return;
      if (Math.abs(e.screenX - dragOrigin.x) >= 4 || Math.abs(e.screenY - dragOrigin.y) >= 4) {
        dragOrigin = null;
        invoke("start_drag").catch(() => {});
      }
    });

    window.addEventListener("mouseup", () => {
      dragOrigin = null;
      resizeOrigin = null;
    });

    window.addEventListener("mouseenter", markActivity);
    window.addEventListener("mousedown", markActivity);
    window.addEventListener("mouseleave", scheduleDim);

    window.addEventListener(
      "wheel",
      (e) => {
        markActivity();
        if (state.isPill) return;
        const onFooter = Boolean(e.target && e.target.closest && e.target.closest(".hud-footer"));
        const horizontal = Math.abs(e.deltaX) > Math.abs(e.deltaY) && Math.abs(e.deltaX) >= 10;
        // Vertical scroll in the body scrolls content; the footer (or a horizontal swipe) switches pages.
        if (!onFooter && !horizontal) return;

        e.preventDefault();
        const now = Date.now();
        if (now - lastWheelSwitchMs < 170) return;
        const delta = onFooter ? (Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX) : e.deltaX;
        if (Math.abs(delta) < 4) return;
        lastWheelSwitchMs = now;
        switchPage(delta > 0 ? 1 : -1);
      },
      { passive: false }
    );

    window.addEventListener("keydown", (e) => {
      markActivity();
      if (e.key === "ArrowRight") switchPage(1);
      else if (e.key === "ArrowLeft") switchPage(-1);
      else if (e.key.toLowerCase() === "p") setPillMode(!state.isPill);
      else if (e.key >= "1" && e.key <= String(PAGES.length)) {
        if (state.isPill) setPillMode(false);
        goToPage(Number(e.key) - 1);
      }
    });

    listen("hud:notification", handleIncomingNotification);

    // Pushed by Python when a watcher sees a change (no polling needed).
    listen("hud:media", (data) => {
      if (!data) return;
      state.mediaAudio = data;
      if (onPage(3)()) render();
    });
    listen("hud:dev", (data) => {
      if (!data) return;
      state.devStatus = data;
      if (onPage(4)()) render();
    });

    listen("hud:dock-changed", (dock) => {
      if (!dock) return;
      state.dock = dock;
      localStorage.setItem("hud.dock", JSON.stringify(dock));
      updateSnapTitle();
    });

    listen("hud:size-changed", (sz) => {
      if (!sz || typeof sz.width !== "number" || typeof sz.height !== "number") return;
      state.size = { width: sz.width, height: sz.height };
      localStorage.setItem("hud.size", JSON.stringify(state.size));
    });

    listen("hud:control", (cmd) => {
      if (cmd === "toggle") setPillMode(!state.isPill);
      else if (cmd === "pill") setPillMode(true);
      else if (cmd === "expand") setPillMode(false);
      else if (cmd === "next") switchPage(1);
      else if (cmd === "prev") switchPage(-1);
      else if (cmd === "snap") cycleDockPreset();
    });
  }

  async function init() {
    applyTheme();
    syncHeightTier();
    window.addEventListener("resize", () => {
      syncHeightTier();
      fitAlertsToolbar();
    });
    if (darkQuery) {
      const onSystemTheme = () => {
        if (!localStorage.getItem("hud.theme")) applyTheme();
      };
      if (darkQuery.addEventListener) darkQuery.addEventListener("change", onSystemTheme);
      else if (darkQuery.addListener) darkQuery.addListener(onSystemTheme);
    }
    mountOuterShell();
    setupGlobalInteractions();

    invoke("check_gnome_bridge")
      .then((active) => {
        state.gnomeBridgeActive = Boolean(active);
        render();
      })
      .catch(() => {});

    await invoke("set_size", state.size).catch(() => {});
    await dockWindow(state.dock);
    await Promise.all([refreshSystem(), refreshClaude(), refreshForPage()]);
    render();
    scheduleDim();

    every(2000, refreshSystem);
    every(8000, () => onPage(0)() && refreshQuickToggles());
    every(4000, () => onPage(1)() && refreshRunningApps());
    every(5000, () => onPage(1)() && refreshShortcuts()); // cheap: re-reads only if the file changed
    // Media and Docker are pushed on change; these slow polls are only a safety net
    // (and are served from cache while the watchers are running).
    every(10000, () => onPage(3)() && refreshMedia());
    every(5000, () => onPage(4)() && refreshDevStatus());
    every(60000, () => refreshClaude(false));
  }

  init();
})();
