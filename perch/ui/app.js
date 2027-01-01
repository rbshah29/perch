(() => {
  "use strict";

  const {
    invoke, listen, icon, escapeHtml, ICON_PATHS, PILL_METRICS, DOCK_PRESETS,
    normalizeSettings, pageTitle, patchHTML, setupTooltips,
  } = window.Perch;

  // ---------- Constants & State ----------

  const GHOST_IDLE_MS = 12000; // 12 seconds of inactivity
  const MIN_SIZE = { width: 304, height: 220 };
  const DEFAULT_SIZE = { width: 420, height: 388 };
  const WIDE_SIZE = { width: 640, height: 480 };
  const MAX_WIDTH = 720;
  const CPU_HISTORY = 30; // readings on the CPU chart, 2 s apart
  const DEFAULT_MAX_HEIGHT = 1200;

  function loadCachedSettings() {
    try {
      return normalizeSettings(JSON.parse(localStorage.getItem("hud.settings") || "null"));
    } catch {
      return normalizeSettings(null);
    }
  }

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
      const moved = localStorage.getItem("hud.widthMoved");
      localStorage.setItem("hud.widthMoved", "1");
      const raw = localStorage.getItem("hud.size");
      if (raw) {
        const s = JSON.parse(raw);
        if (typeof s.width === "number" && typeof s.height === "number") {
          // Once: windows still at the old default width move to the new one.
          if (s.width === 344 && !moved) s.width = DEFAULT_SIZE.width;
          return {
            width: Math.max(MIN_SIZE.width, Math.min(MAX_WIDTH, Math.round(s.width))),
            height: Math.max(MIN_SIZE.height, Math.min(DEFAULT_MAX_HEIGHT, Math.round(s.height))),
          };
        }
      }
    } catch {
      // ignore
    }
    return { ...DEFAULT_SIZE };
  }

  const state = {
    pageId: "system",
    settings: loadCachedSettings(),
    metrics: {}, // monitor id -> display data (custom pages)
    aiDetected: null, // { codex: bool, antigravity: bool }
    codex: null,
    antigravity: null,
    isPill: false,
    autoPill: false, // collapsed by ghost mode, not by the user
    hoverOpens: false, // the pill has ghosted: hovering it opens the panel
    isPeek: false, // opened by hovering a pill the user collapsed: closes again on leave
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
    cpuHistory: [],
    runningApps: {},
    shortcuts: null, // { shortcuts: [{id,name,icon}], error } from Python
    appFeedback: null,
    claude: null,
    claudeProfile: localStorage.getItem("hud.claudeProfile"),
    mediaAudio: null,
    volume: null, // { value } while the slider is being moved
    devStatus: null,
    dockerBusyId: null,
    showInactive: false,
    notifications: [],
    unreadAlerts: false,
    activeBanner: null,
  };

  const root = document.getElementById("app");
  let dimTimer = null;
  let alertGlowTimer = null;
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

  function fmtAgo(ms) {
    if (!ms) return "never";
    const mins = Math.max(0, Math.round((Date.now() - ms) / 60000));
    if (mins < 1) return "just now";
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.round(mins / 60);
    if (hrs < 48) return `${hrs}h ago`;
    return `${Math.round(hrs / 24)}d ago`;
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
      enterGhost();
      pointerAtCollapse = pointer;
    }, GHOST_IDLE_MS);
  }

  // Ghost mode tucks the panel away into the pill; hovering the pill brings the panel back.
  function enterGhost() {
    clearDimTimer();
    if (!state.isPill) setPillMode(true, !state.isPeek);
    state.hoverOpens = true;
    state.isDimmed = true;
    syncShellClasses();
  }

  // Hovering a ghosted pill opens the panel, unless the cursor was only passing by. What happens
  // next depends on who collapsed it: ghost mode, and the panel stays open until it's idle again;
  // the user, and it's only a peek: back to the pill once the cursor leaves.
  // A pointer that hasn't moved since the collapse doesn't count (GTK can replay a mousemove when
  // the window shrinks under a resting cursor).
  const HOVER_OPEN_MS = 350;
  const PEEK_CLOSE_MS = 600;
  let expandTimer = null;
  let peekCloseTimer = null;
  let hoverOpenedAt = 0;
  let lastMove = null; // last mousemove, in screen coordinates
  let pointer = null; // where the cursor is, or null once it has left
  let pointerInside = false;
  let pointerAtCollapse = null;

  function queueHoverOpen() {
    if (expandTimer !== null || !state.hoverOpens || !state.isPill || !pointerInside || dragOrigin) return;
    if (
      pointerAtCollapse && pointer &&
      Math.abs(pointer.x - pointerAtCollapse.x) < 3 && Math.abs(pointer.y - pointerAtCollapse.y) < 3
    ) return;
    pointerAtCollapse = null;
    expandTimer = window.setTimeout(() => {
      expandTimer = null;
      if (!state.hoverOpens || !state.isPill) return;
      const peek = !state.autoPill;
      hoverOpenedAt = Date.now();
      setPillMode(false);
      state.isPeek = peek;
    }, HOVER_OPEN_MS);
  }

  function cancelHoverOpen() {
    window.clearTimeout(expandTimer);
    expandTimer = null;
  }

  function queuePeekClose() {
    cancelPeekClose();
    if (!state.isPeek) return;
    peekCloseTimer = window.setTimeout(() => {
      peekCloseTimer = null;
      if (!state.isPeek) return;
      pointerAtCollapse = null;
      if (state.ghostEnabled && !state.activeBanner) enterGhost();
      else setPillMode(true);
    }, PEEK_CLOSE_MS);
  }

  function cancelPeekClose() {
    window.clearTimeout(peekCloseTimer);
    peekCloseTimer = null;
  }

  // mousemove fires constantly; only restart the idle timer a few times a second.
  let lastActivityMs = 0;
  function markActivity() {
    const now = Date.now();
    cancelPeekClose();
    queueHoverOpen();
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

  async function dockWindow(dock) {
    state.dock = dock;
    localStorage.setItem("hud.dock", JSON.stringify(dock));
    try {
      const applied = await invoke("dock_window", dock);
      if (applied) state.dock = applied;
    } catch {
      // ignore
    }
  }

  async function cycleDockPreset() {
    state.presetIdx = (state.presetIdx + 1) % DOCK_PRESETS.length;
    await dockWindow(DOCK_PRESETS[state.presetIdx].pos);
  }

  // Expanding rebuilds the page, so remember how far it was scrolled.
  let savedScroll = null;
  function saveScroll() {
    const body = document.getElementById("hud-body");
    if (!body) return;
    savedScroll = { pageId: state.pageId, top: body.scrollTop };
  }
  function restoreScroll() {
    const body = document.getElementById("hud-body");
    if (!body || !savedScroll || savedScroll.pageId !== state.pageId) return;
    body.scrollTop = savedScroll.top;
  }

  // auto: ghost mode collapsed it. Any other change is the user's, and ends a hover or a peek.
  async function setPillMode(pill, auto = false) {
    state.autoPill = pill && auto;
    state.hoverOpens = false;
    state.isPeek = false;
    cancelHoverOpen();
    cancelPeekClose();
    if (state.isPill === pill) return;
    if (pill) saveScroll();
    state.isPill = pill;
    renderShellContent();
    if (!pill) restoreScroll();
    await invoke("set_pill", { pill }).catch(() => {});
    if (pill) reportView();
    else refreshForPage();
  }

  // Double-click, P or the hotkey. During a peek the panel is only borrowed: toggling keeps it open.
  function togglePill() {
    setPillMode(state.isPeek ? false : !state.isPill);
  }

  // ---------- Pages & settings ----------

  function visiblePages() {
    return state.settings.pages.filter((p) => p.on).map((p) => p.id);
  }

  function pageById(id) {
    return state.settings.pages.find((p) => p.id === id);
  }

  const isCustom = (id) => Boolean(pageById(id) && pageById(id).custom);

  function shows(pageId, item) {
    const m = state.settings.items[pageId];
    return !m || m[item] !== false;
  }

  function pageIndex() {
    return Math.max(0, visiblePages().indexOf(state.pageId));
  }

  // Keeps the current page valid after settings hide it.
  function ensureVisiblePage() {
    const vis = visiblePages();
    if (!vis.includes(state.pageId)) state.pageId = vis[0];
  }

  // Settings are edited in the settings window (settings.js); the HUD only writes them on first run.
  function applySettings(next, persist) {
    state.settings = normalizeSettings(next, state.aiDetected || {});
    localStorage.setItem("hud.settings", JSON.stringify(state.settings));
    ensureVisiblePage();
    if (persist) invoke("save_settings", { settings: state.settings }).catch(() => {});
  }

  // settings.json is the source of truth; the localStorage copy only paints the first frame.
  async function loadSettings() {
    let res = null;
    try {
      res = await invoke("get_settings");
    } catch {
      return;
    }
    if (res && res.settings) {
      applySettings(res.settings, false);
    } else if (!(res && res.error)) {
      // First run: show Codex / Antigravity pages only if they're installed.
      await detectAiTools();
      applySettings(null, true);
    }
    render();
    refreshForPage();
  }

  async function detectAiTools() {
    try {
      state.aiDetected = await invoke("detect_ai_tools");
    } catch {
      // ignore
    }
  }

  // dir: 1 = next, -1 = previous, 0 = jump (no slide).
  function goToPage(idx, dir = 0) {
    const vis = visiblePages();
    const next = vis[((idx % vis.length) + vis.length) % vis.length];
    if (next === state.pageId && dir === 0) return;
    state.pageId = next;
    if (state.pageId === "alerts") state.unreadAlerts = false;
    markActivity();
    render();
    const bodyEl = document.getElementById("hud-body");
    if (bodyEl) {
      bodyEl.scrollTop = 0;
      resetBodyOffset(bodyEl);
      if (dir) {
        bodyEl.classList.remove("slide-next", "slide-prev");
        void bodyEl.offsetWidth; // restart the animation
        bodyEl.classList.add(dir > 0 ? "slide-next" : "slide-prev");
      }
    }
    refreshForPage();
  }

  function switchPage(delta) {
    goToPage(pageIndex() + delta, delta);
  }

  // ---------- Swipe / wheel paging ----------
  // A gesture is one burst of wheel events (touchpad momentum included) with no gap over IDLE_MS.
  // Each gesture locks to one axis from its first few pixels, so a slightly diagonal vertical
  // scroll never flips pages. A horizontal gesture moves the page under the finger and commits
  // once it travels COMMIT_PX, at most one page per gesture; short swipes spring back.
  // Over the page, the wheel only ever scrolls it. Mouse-wheel notches over the footer step one
  // page each, with a short cooldown. With a mouse, the page can also be dragged sideways like a
  // swipe (see pageDrag below).

  const SWIPE = { axisPx: 8, commitPx: 90, idleMs: 200, notchCooldownMs: 260, maxDrag: 48 };
  let gesture = null;
  let lastNotchMs = 0;

  function resetBodyOffset(bodyEl, animate = false) {
    bodyEl.classList.toggle("is-springing", animate);
    bodyEl.style.transform = "";
    bodyEl.style.opacity = "";
  }

  function dragBody(dx) {
    const bodyEl = document.getElementById("hud-body");
    if (!bodyEl) return;
    // Rubber band: follows the finger at first, then resists.
    const pull = -Math.sign(dx) * SWIPE.maxDrag * (1 - Math.exp(-Math.abs(dx) / (SWIPE.commitPx * 1.4)));
    bodyEl.classList.remove("is-springing");
    bodyEl.style.transform = `translateX(${pull.toFixed(1)}px)`;
    bodyEl.style.opacity = String(1 - Math.min(0.35, Math.abs(pull) / 140));
  }

  // Real wheel clicks: WebKit reports 120 per tick in wheelDelta, or line/page units; some mice
  // only show up as whole-number pixel steps. Touchpads send small, usually fractional deltas.
  function looksLikeMouseWheel(e, delta) {
    if (e.deltaMode !== 0) return true;
    const wx = e.wheelDeltaX || 0;
    const wy = e.wheelDeltaY || 0;
    if ((wx || wy) && wx % 120 === 0 && wy % 120 === 0) return true;
    return Math.abs(delta) >= 30 && Number.isInteger(delta);
  }

  function endGesture() {
    if (gesture && !gesture.committed && gesture.axis === "x") {
      const bodyEl = document.getElementById("hud-body");
      if (bodyEl) resetBodyOffset(bodyEl, true);
    }
    gesture = null;
  }

  function onWheel(e) {
    markActivity();
    if (state.isPill) return;
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 120 : 1;
    let dx = e.deltaX * unit;
    let dy = e.deltaY * unit;
    const onFooter = Boolean(e.target.closest && e.target.closest(".hud-footer"));
    if (onFooter) {
      // The footer is a page strip: any direction pages, nothing there to scroll.
      e.preventDefault();
      if (Math.abs(dy) > Math.abs(dx)) dx = dy;
      dy = 0;
    }

    if (!gesture) gesture = { axis: null, kind: null, dx: 0, dy: 0, committed: false, timer: null };
    window.clearTimeout(gesture.timer);
    gesture.timer = window.setTimeout(endGesture, SWIPE.idleMs);
    const g = gesture;
    g.dx += dx;
    g.dy += dy;

    if (!g.axis) {
      const wheelish = looksLikeMouseWheel(e, Math.abs(dx) > Math.abs(dy) ? dx : dy);
      if (Math.hypot(g.dx, g.dy) < SWIPE.axisPx && !onFooter && !wheelish) return;
      g.axis = Math.abs(g.dx) > Math.abs(g.dy) * 1.3 ? "x" : "y";
    }
    if (g.axis !== "x") return;
    e.preventDefault();

    // A mouse wheel sends whole steps (WebKitGTK: about 40px, or line/page units); a touchpad
    // sends many small, often fractional ones. A spinning wheel steps once per cooldown; touchpad
    // momentum after a commit is ignored because it is small and the gesture is already used.
    if (!g.kind) g.kind = looksLikeMouseWheel(e, dx) ? "wheel" : "touchpad";
    if (g.kind === "wheel") {
      if (!dx) return;
      const now = Date.now();
      if (now - lastNotchMs >= SWIPE.notchCooldownMs) {
        lastNotchMs = now;
        switchPage(dx > 0 ? 1 : -1);
      }
      return;
    }
    if (g.committed) return; // rest of this swipe (and its momentum) is used up
    if (Math.abs(g.dx) >= SWIPE.commitPx) {
      g.committed = true;
      switchPage(g.dx > 0 ? 1 : -1);
      return;
    }
    dragBody(g.dx);
  }

  // Mouse drag on the page body: same feel as a touchpad swipe. Clicks still work: a press only
  // becomes a drag once it moves sideways, and the click that ends a drag is swallowed.
  const DRAG = { axisPx: 8, commitPx: 60, flickPx: 24, flickMs: 260 };
  let pageDrag = null;

  function startPageDrag(e) {
    if (state.isPill || e.target.closest("input, textarea, select")) return;
    pageDrag = { x: e.screenX, y: e.screenY, t: Date.now(), axis: null, dx: 0 };
  }

  function movePageDrag(e) {
    const d = pageDrag;
    const dx = e.screenX - d.x;
    const dy = e.screenY - d.y;
    if (!d.axis) {
      if (Math.hypot(dx, dy) < DRAG.axisPx) return;
      d.axis = Math.abs(dx) > Math.abs(dy) * 1.3 ? "x" : "y";
      if (d.axis !== "x") {
        pageDrag = null; // vertical press-and-move: leave it alone
        return;
      }
      d.t = Date.now();
      document.documentElement.classList.add("is-page-dragging");
    }
    d.dx = dx;
    dragBody(-dx);
  }

  function endPageDrag() {
    const d = pageDrag;
    pageDrag = null;
    if (!d || d.axis !== "x") return;
    document.documentElement.classList.remove("is-page-dragging");
    // Swallow the click this release would fire on whatever is under the pointer.
    const swallow = (ev) => {
      ev.stopPropagation();
      ev.preventDefault();
    };
    window.addEventListener("click", swallow, { capture: true, once: true });
    window.setTimeout(() => window.removeEventListener("click", swallow, { capture: true }), 0);

    const quick = Date.now() - d.t < DRAG.flickMs;
    if (Math.abs(d.dx) >= DRAG.commitPx || (quick && Math.abs(d.dx) >= DRAG.flickPx)) {
      switchPage(d.dx < 0 ? 1 : -1); // drag left = next page, like a swipe
    } else {
      const bodyEl = document.getElementById("hud-body");
      if (bodyEl) resetBodyOffset(bodyEl, true);
    }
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

    if (state.pageId !== "alerts" || state.isPill) state.unreadAlerts = true;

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




  // Shortcuts come from Python (built-ins or ~/.config/perch/shortcuts.json).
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
  const has = (v) => v !== null && v !== undefined;
  const clampPct = (v) => Math.max(0, Math.min(100, Number(v) || 0));
  const loading = (text) => `<div class="empty"><small>${text}</small></div>`;

  // Only real jumps animate: easing every 1% drift would repaint for nothing, every 2 seconds.
  const lastPct = new Map();
  function progressBar(key, pct, level = "") {
    const now = Math.round(clampPct(pct));
    const still = Math.abs(now - (lastPct.get(key) ?? 0)) < 5;
    lastPct.set(key, now);
    return `<div class="bar"><i class="${level} ${still ? "still" : ""}" style="width:${now}%"></i></div>`;
  }

  // Smooth line through the points that never overshoots them (monotone cubic).
  function smoothPath(pts) {
    const n = pts.length;
    const slope = pts.slice(1).map((p, i) => (p[1] - pts[i][1]) / (p[0] - pts[i][0]));
    const tan = pts.map((_, i) => {
      if (i === 0) return slope[0];
      if (i === n - 1) return slope[n - 2];
      const [a, b] = [slope[i - 1], slope[i]];
      return a * b <= 0 ? 0 : (2 * a * b) / (a + b);
    });
    let d = `M${pts[0][0].toFixed(1)},${pts[0][1].toFixed(1)}`;
    for (let i = 1; i < n; i++) {
      const [x0, y0] = pts[i - 1];
      const [x1, y1] = pts[i];
      const h = (x1 - x0) / 3;
      d += `C${(x0 + h).toFixed(1)},${(y0 + tan[i - 1] * h).toFixed(1)} ${(x1 - h).toFixed(1)},${(y1 - tan[i] * h).toFixed(1)} ${x1.toFixed(1)},${y1.toFixed(1)}`;
    }
    return d;
  }

  function renderChart(values, slots = values.length) {
    if (values.length < 2) return `<div class="chart"></div>`;
    const w = 200;
    const h = 48;
    const first = slots - values.length;
    const pts = values.map((v, i) => [((first + i) / (slots - 1)) * w, h - 3 - (clampPct(v) / 100) * (h - 6)]);
    const line = smoothPath(pts);
    return `
      <div class="chart"><svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true">
        <path class="chart-area" d="${line}L${w},${h} ${pts[0][0].toFixed(1)},${h}Z" />
        <path class="chart-line" d="${line}" vector-effect="non-scaling-stroke" />
      </svg></div>`;
  }

  function renderSystemPage() {
    const s = state.sys;
    if (!s) return loading("Reading system stats…");

    const t = state.toggles;
    const profMap = { performance: "Performance", balanced: "Balanced", "power-saver": "Power saver" };
    const profName = t && t.powerProfile ? profMap[t.powerProfile] || t.powerProfile : "Power";
    const battery = t && has(t.batteryPercent) ? ` · ${t.batteryPercent}%${t.batteryCharging ? "+" : ""}` : "";
    const hasTemp = has(s.cpuTempC);
    const tempLevel = hasTemp ? levelClass(s.cpuTempC, 80, 90) : "";
    const hasDisk = has(s.diskPercent);
    const loadTip =
      `Load average (1 min). How many processes are running or waiting for the CPU. ` +
      `Below ${s.cpuCores} (your core count) means the CPU is keeping up.`;
    const diskTip = hasDisk ? `${s.diskFreeGb.toFixed(0)} GB free of ${s.diskTotalGb.toFixed(0)} GB on /` : "Disk usage unavailable";

    const on = (item) => shows("system", item);
    const meters = [
      on("memory") && {
        name: "Memory",
        value: `${s.ramPercent.toFixed(0)}%`,
        sub: `${s.ramUsedGb.toFixed(1)} of ${s.ramTotalGb.toFixed(1)} GB`,
        pct: s.ramPercent,
        level: levelClass(s.ramPercent, 70, 85),
      },
      on("temp") && {
        name: "CPU temp",
        value: hasTemp ? `${Math.round(s.cpuTempC)}°C` : "—",
        sub: !hasTemp ? "No sensor found" : tempLevel === "high" ? "Hot" : tempLevel === "warn" ? "Warm" : "Normal",
        pct: hasTemp ? s.cpuTempC : 0,
        level: tempLevel,
      },
    ].filter(Boolean);
    const stat = (label, value, tip, level = "") =>
      `<div class="stat" tabindex="0" data-tip="${escapeHtml(tip)}"><span class="label">${label}</span><b class="ellipsis ${level}">${value}</b></div>`;
    const stats = [
      on("load") && stat("Load", s.load1m.toFixed(2), loadTip),
      on("disk") && stat("Disk", hasDisk ? `${s.diskPercent.toFixed(0)}%` : "—", diskTip, hasDisk ? levelClass(s.diskPercent, 80, 90) : ""),
      on("uptime") && stat("Uptime", fmtUptime(s.uptimeSecs), "Time since the last restart"),
    ].filter(Boolean);
    const buttons = [
      on("power") && `<button class="ctl" data-action="power" data-tip="Switch power profile">${escapeHtml(profName)}${battery}</button>`,
      on("focus") && dndButton(),
    ].filter(Boolean);
    if (!meters.length && !stats.length && !buttons.length && !on("cpu")) return nothingShown();

    return `
      <div class="sys ${on("cpu") ? "has-chart" : ""} ${meters.length ? "" : "no-meters"}">
        ${meters
          .map(
            (m) => `<section class="card meter ${meters.length === 1 ? "span" : ""}">
          <span class="label">${m.name}</span>
          <span class="big ${m.level}">${m.value}</span>
          <span class="label sub ellipsis">${m.sub}</span>
          ${progressBar(m.name, m.pct, m.level)}
        </section>`
          )
          .join("")}
        ${
          on("cpu")
            ? `<section class="card cpu-card span">
          <div class="card-head">
            <span class="card-title">CPU <span class="label">${s.cpuCores} cores · last minute</span></span>
            <b class="card-value ${levelClass(s.cpuPercent, 70, 90)}">${s.cpuPercent.toFixed(0)}%</b>
          </div>
          ${renderChart(state.cpuHistory, CPU_HISTORY)}
        </section>`
            : ""
        }
        ${stats.length ? `<section class="card stats span ${buttons.length ? "half" : ""}">${stats.join("")}</section>` : ""}
        ${buttons.length ? `<div class="toggles span ${stats.length ? "half" : ""}">${buttons.join("")}</div>` : ""}
      </div>`;
  }

  function dndButton() {
    return `<button class="ctl ${state.dnd ? "danger" : ""}" data-action="dnd" data-tip="${state.dnd ? "Show notification flashes again" : "Silence notification flashes"}" aria-pressed="${state.dnd}">${state.dnd ? "Silenced" : "Focus"}</button>`;
  }

  // Shown when every item on a page is switched off in settings.
  function nothingShown() {
    return `<div class="empty">Nothing selected for this page<small><button class="link-btn" data-action="settings">Open settings</button> to choose what shows here</small></div>`;
  }

  function renderShortcutsPage() {
    const list = (state.shortcuts && state.shortcuts.shortcuts) || DEFAULT_SHORTCUTS;
    const cfgError = state.shortcuts && state.shortcuts.error;
    if (list.length === 0) {
      return `<div class="empty">No shortcuts configured<small>Run <code>perch --init-shortcuts</code> to create shortcuts.json</small></div>`;
    }
    const tiles = list
      .map((app) => {
        const running = Boolean(state.runningApps[app.id]);
        const name = escapeHtml(app.name);
        return `
        <button class="app-tile" data-key="${escapeHtml(app.id)}" data-action="launch" data-app-id="${escapeHtml(app.id)}" data-app-name="${name}"
          data-tip="${running ? `Bring ${name} to front` : `Open ${name}`}">
          ${icon(ICON_PATHS[app.icon] ? app.icon : "app")}
          <span class="app-tile-name">${name}</span>
          ${running ? `<span class="dot up"></span>` : ""}
        </button>`;
      })
      .join("");

    let status = "";
    if (state.appFeedback) {
      status = `<div class="status-row" role="status"><b class="ellipsis">${escapeHtml(state.appFeedback.app)}</b><span>${escapeHtml(state.appFeedback.status)}</span></div>`;
    } else if (cfgError) {
      status = `<div class="status-row warn" data-tip="${escapeHtml(cfgError)}"><b>Check shortcuts.json</b><span class="ellipsis">${escapeHtml(cfgError)}</span></div>`;
    } else if (!shows("shortcuts", "status")) {
      status = "";
    } else if (state.gnomeBridgeActive) {
      status = `<div class="status-row" data-tip="The GNOME bridge is on, so Perch can bring any window to the front"><span class="dot up"></span><span>Running</span></div>`;
    } else {
      status = `<button class="ctl" data-action="install-bridge" data-tip="Install the GNOME bridge so Perch can bring Wayland windows to the front">Enable window focus</button>`;
    }
    return `<div class="apps-grid">${tiles}</div>${status}`;
  }

  // ---------- Usage pages (Claude, Codex, Antigravity) share these parts ----------

  function usageHead({ title, sub, dot = "", actions = "" }) {
    return `
      <section class="card usage-head">
        ${dot}
        <div class="row-text"><b class="ellipsis" data-tip-clip>${escapeHtml(title)}</b>${sub ? `<small class="ellipsis" data-tip-clip>${escapeHtml(sub)}</small>` : ""}</div>
        <div class="actions">${actions}</div>
      </section>`;
  }

  const refreshBtn = (action, updatedMs, what) =>
    `<button class="icon-btn" data-action="${action}" aria-label="Refresh ${what}" data-tip="${updatedMs ? `Updated ${fmtAgo(updatedMs)}. Refresh` : "Refresh"}">${icon("refresh")}</button>`;

  const usageEmpty = (title, detail) => `<section class="card empty">${title}<small>${detail}</small></section>`;

  function usageCard(label, win) {
    if (!win) return "";
    const pct = clampPct(win.utilization);
    const level = levelClass(pct, 60, 85);
    const resets = [
      has(win.resetInMins) ? `Resets in ${fmtResetMins(win.resetInMins)}` : "",
      win.resetLabel ? escapeHtml(win.resetLabel) : "",
    ].filter(Boolean);
    return `
      <section class="card">
        <div class="card-head"><span class="card-title ellipsis">${escapeHtml(label)}</span><b class="card-value ${level}">${Math.round(pct)}%</b></div>
        ${progressBar(label, pct, level)}
        ${resets.length ? `<span class="label ellipsis" data-tip-clip>${resets.join(" · ")}</span>` : ""}
      </section>`;
  }

  function renderClaudePage() {
    const c = state.claude;
    if (!c) return loading("Fetching Claude usage…");

    const profile = c.activeProfile || "default";
    const multi = c.availableProfiles && c.availableProfiles.length > 1;
    const model = c.activeModel || "Claude Code";
    const head = usageHead({
      title: c.subscription || "Claude",
      sub: multi ? model : `${model} · ${profile} profile`,
      actions: `${multi ? `<button class="ctl sm" data-action="claude-profile" data-tip="${escapeHtml(`Profile: ${profile}. Switch to the next one`)}"><span class="ellipsis">${escapeHtml(profile)}</span></button>` : ""}
        ${refreshBtn("claude-refresh", c.updatedAtMs, "Claude usage")}`,
    });
    if (!c.session && !c.week) {
      return `${head}${usageEmpty(escapeHtml(c.error || "Usage unavailable"), "Run <code>claude</code> once to refresh sign-in")}`;
    }
    const cards = [
      shows("claude", "session") && usageCard("Session", c.session),
      shows("claude", "week") && usageCard("This week", c.week),
      shows("claude", "models") && usageCard("This week · Sonnet", c.weekSonnet),
      shows("claude", "models") && usageCard("This week · Opus", c.weekOpus),
    ].filter(Boolean);
    if (!["session", "week", "models"].some((k) => shows("claude", k))) return `${head}${nothingShown()}`;
    return `
      ${head}
      <div class="cards wide">${cards.join("")}</div>
      ${c.error ? `<div class="foot-note warn">${escapeHtml(c.error)}</div>` : ""}`;
  }

  function renderCodexPage() {
    const c = state.codex;
    if (!c) return loading("Reading Codex usage…");
    if (!c.installed) return usageEmpty("Codex CLI not found", "Install Codex and run it once; its limits show here");
    const head = usageHead({
      title: c.plan ? c.plan.charAt(0).toUpperCase() + c.plan.slice(1) : "Codex",
      sub: c.model || "",
      actions: refreshBtn("codex-refresh", c.asOfMs, "Codex usage"),
    });
    if (c.status !== "ok") {
      return `${head}${usageEmpty(escapeHtml(c.error || "No usage yet"), "Limits are read from Codex's session logs after each run")}`;
    }
    if (!shows("codex", "primary") && !shows("codex", "secondary")) return `${head}${nothingShown()}`;
    const card = (w) => (w ? usageCard(`${w.label}${w.hasReset ? " · since reset" : ""}`, w) : "");
    const cards = [shows("codex", "primary") && card(c.primary), shows("codex", "secondary") && card(c.secondary)].filter(Boolean);
    return `
      ${head}
      ${cards.length ? `<div class="cards wide">${cards.join("")}</div>` : usageEmpty("No limits reported", "Codex didn't include them in its last run")}
      <div class="foot-note">As of ${fmtAgo(c.asOfMs)}, from your last Codex run</div>`;
  }

  function renderAntigravityPage() {
    const a = state.antigravity;
    if (!a) return loading("Reading Antigravity activity…");
    if (!a.installed) return usageEmpty("Antigravity not found", "Install the Antigravity CLI (agy) to track it here");
    const head = usageHead({
      title: a.running ? "Running" : "Not running",
      sub: `${a.conversations} conversation${a.conversations === 1 ? "" : "s"}`,
      dot: `<span class="dot ${a.running ? "up" : ""}"></span>`,
      actions: refreshBtn("antigravity-refresh", null, "Antigravity activity"),
    });
    const on = (item) => shows("antigravity", item);
    if (!on("counts") && !on("chart") && !on("last")) return `${head}${nothingShown()}`;
    const quota = `For your quota, run <code>/usage</code> in agy`;
    if (!a.promptsToday && !a.promptsWeek) {
      return `${head}${usageEmpty("No prompts in the last 7 days", `Last used ${fmtAgo(a.lastUsedMs)}. ${quota}`)}`;
    }

    const daily = a.daily || [];
    const peak = Math.max(1, ...daily);
    const summary = daily.map((n, i) => `${a.dayLabels[i]} ${n}`).join(", ");
    return `
      ${head}
      ${
        on("counts")
          ? `<div class="cards two">
        <section class="card meter"><span class="label">Today</span><span class="big">${a.promptsToday}</span><span class="label sub">prompts</span></section>
        <section class="card meter"><span class="label">Last 7 days</span><span class="big">${a.promptsWeek}</span><span class="label sub">prompts</span></section>
      </div>`
          : ""
      }
      ${
        on("chart")
          ? `<section class="card"><div class="week-bars" role="img" aria-label="Prompts per day, last 7 days: ${escapeHtml(summary)}">
          ${daily
            .map(
              (n, i) => `
            <div class="wb ${i === daily.length - 1 ? "today" : ""}" data-tip="${escapeHtml(a.dayLabels[i])}: ${n} prompt${n === 1 ? "" : "s"}">
              <div class="wb-track"><i style="height:${n ? Math.max(6, (n / peak) * 100).toFixed(0) : 0}%"></i></div>
              <span>${escapeHtml(a.dayLabels[i])}</span>
            </div>`
            )
            .join("")}
        </div></section>`
          : ""
      }
      <div class="foot-note">${on("last") ? `Last used ${fmtAgo(a.lastUsedMs)}${a.lastProject ? ` in ${escapeHtml(a.lastProject)}` : ""}. ` : ""}${quota}</div>`;
  }

  function renderMediaPage() {
    const ma = state.mediaAudio;
    if (!ma) return loading("Checking audio…");

    const m = ma.media || {};
    const mic = ma.mic || {};
    const out = ma.output || {};
    const isPlaying = m.status === "Playing";
    const title = m.title || (m.hasPlayer ? m.status || "Ready" : "Nothing playing");
    const sub = [m.artist, m.album].filter(Boolean).join(" · ") || (m.hasPlayer ? "" : "Start something in Spotify or a browser");
    const vol = state.volume ? state.volume.value : out.volume;
    const muted = out.muted && !state.volume;
    const volMax = Math.max(100, Number(out.volume) || 0);
    const sinks = out.sinks && out.sinks.length ? out.sinks : [{ name: "", label: out.label || "Default output", active: true }];

    const on = (item) => shows("media", item);
    if (!on("player") && !on("audio") && !on("outputs")) return nothingShown();
    const skip = m.hasPlayer ? "" : "disabled";
    return `
      ${
        on("player")
          ? `<section class="card">
        <div class="track">
          <span class="label ellipsis" data-tip-clip>${escapeHtml(m.player || "Media")}</span>
          <span class="track-title ellipsis" data-tip-clip>${escapeHtml(title)}</span>
          ${sub ? `<span class="track-sub ellipsis" data-tip-clip>${escapeHtml(sub)}</span>` : ""}
        </div>
        <div class="transport">
          <button class="icon-btn" data-action="media" data-media-act="prev" data-tip="Previous" aria-label="Previous" ${skip}>${icon("prev")}</button>
          <button class="icon-btn play" data-action="media" data-media-act="play-pause" aria-label="${isPlaying ? "Pause" : "Play"}" data-tip="${isPlaying ? "Pause" : "Play"}" ${skip}>${icon(isPlaying ? "pause" : "play")}</button>
          <button class="icon-btn" data-action="media" data-media-act="next" data-tip="Next" aria-label="Next" ${skip}>${icon("next")}</button>
        </div>
      </section>`
          : ""
      }
      ${
        on("audio")
          ? `<button class="ctl mic ${mic.muted ? "danger" : ""}" data-action="mic" aria-pressed="${Boolean(mic.muted)}">
        ${icon(mic.muted ? "micOff" : "mic")}<span>${mic.muted ? "Mic muted" : "Mic on"}</span><span class="state">${mic.muted ? "Click to unmute" : "Click to mute"}</span>
      </button>
      <section class="card volume">
        <button class="icon-btn" data-action="vol-mute" aria-label="${out.muted ? "Unmute" : "Mute"} output" data-tip="${out.muted ? "Unmute" : "Mute"} output">${icon(muted ? "volumeOff" : "volume")}</button>
        <input type="range" id="volume" min="0" max="${volMax}" step="1" value="${Number(vol) || 0}" aria-label="Volume" ${has(vol) ? "" : "disabled"}
          style="--v:${muted ? 0 : clampPct(((Number(vol) || 0) / volMax) * 100).toFixed(1)}%" />
        <span class="value ${muted ? "is-text" : ""}">${muted ? "Muted" : has(vol) ? `${vol}%` : "—"}</span>
      </section>`
          : ""
      }
      ${
        on("outputs")
          ? `<div class="section-head">Output device</div>
      <section class="card devices">${sinks
        .map(
          (k) => `
        <button class="list-row ${k.active ? "is-active" : ""}" data-action="set-sink" data-sink="${escapeHtml(k.name)}" ${k.active ? "disabled" : ""}>
          ${icon("headphones")}<span class="ellipsis" data-tip-clip>${escapeHtml(k.label)}</span>${k.active ? icon("check") : ""}
        </button>`
        )
        .join("")}</section>`
          : ""
      }`;
  }

  function renderPort(p) {
    const inner = `<span class="dot ${p.up ? "up" : ""}"></span><span class="row-text"><b>${p.port}</b><small class="ellipsis" data-tip-clip>${escapeHtml(p.label || "Unknown")}</small></span>`;
    return p.up && p.http
      ? `<button class="port is-up" data-key="${p.port}" data-action="open-port" data-port="${p.port}" data-tip="Open localhost:${p.port}">${inner}${icon("external")}</button>`
      : `<div class="port ${p.up ? "is-up" : ""}" data-key="${p.port}">${inner}</div>`;
  }

  function renderContainer(c) {
    const busy = state.dockerBusyId === c.id;
    return `
      <div class="list-row" data-key="${escapeHtml(c.id)}">
        <span class="dot ${c.running ? "up" : ""}"></span>
        <span class="row-text"><span class="ellipsis" data-tip-clip>${escapeHtml(c.name)}</span><small class="ellipsis" data-tip-clip>${escapeHtml(c.status)}</small></span>
        ${c.running && c.hostPort ? `<button class="link-btn" data-action="open-port" data-port="${c.hostPort}" data-tip="Open localhost:${c.hostPort}">:${c.hostPort}</button>` : ""}
        <button class="ctl sm" data-action="docker" data-docker-id="${escapeHtml(c.id)}" data-docker-act="${c.running ? "restart" : "start"}" ${busy ? "disabled" : ""}>${busy ? "…" : c.running ? "Restart" : "Start"}</button>
      </div>`;
  }

  function renderDevStatusPage() {
    const dev = state.devStatus;
    if (!dev) return loading("Scanning ports and containers…");
    const showPorts = shows("dev", "ports");
    const showContainers = shows("dev", "containers");
    if (!showPorts && !showContainers) return nothingShown();

    const ports = dev.ports || [];
    const active = ports.filter((p) => p.up);
    const inactive = ports.filter((p) => !p.up);
    const docker = dev.docker || { available: false, containers: [] };
    const containers = docker.containers || [];
    const running = containers.filter((c) => c.running);
    const refresh = `<button class="icon-btn" data-action="dev-refresh" data-tip="Refresh" aria-label="Refresh">${icon("refresh")}</button>`;
    const portsHtml = `
      <div class="section-head"><span>Ports · ${active.length} active</span>${refresh}</div>
      ${active.length ? `<div class="ports">${active.map(renderPort).join("")}</div>` : `<div class="foot-note">Nothing is listening right now</div>`}
      ${
        inactive.length
          ? `<button class="ctl sm disclose" data-action="toggle-inactive" aria-expanded="${state.showInactive}">${icon(state.showInactive ? "chevUp" : "chevDown")}${state.showInactive ? "Hide" : "Show"} inactive (${inactive.length})</button>`
          : ""
      }
      ${inactive.length && state.showInactive ? `<div class="ports">${inactive.map(renderPort).join("")}</div>` : ""}`;
    const containersHtml = `
      <div class="section-head"><span>Containers${docker.available ? ` · ${running.length} of ${containers.length} running` : ""}</span>${showPorts ? "" : refresh}</div>
      ${
        !docker.available
          ? usageEmpty("Docker isn't available", escapeHtml(docker.error || "Start Docker to see containers"))
          : containers.length
          ? `<section class="card containers">${[...running, ...containers.filter((c) => !c.running)].map(renderContainer).join("")}</section>`
          : usageEmpty("No containers", "They show here once you create one")
      }`;
    return `${showPorts ? portsHtml : ""}${showContainers ? containersHtml : ""}`;
  }

  function renderAlertsPage() {
    const visible = state.notifications
      .filter((n) => state.filterAllAlerts || n.category === "slack" || n.category === "chrome")
      .slice(0, 15);
    const listHtml = visible.length
      ? `<div class="cards wide">${visible
          .map(
            (n) => `
          <div class="card alert-item" role="button" tabindex="0" data-action="focus-alert" data-alert-cat="${escapeHtml(n.category)}">
            <div class="alert-item-top">
              <span class="alert-item-app ellipsis">${escapeHtml(n.appName)}</span>
              <span class="alert-item-title ellipsis" data-tip-clip>${escapeHtml(n.summary)}</span>
              <span class="alert-item-time">${fmtTimeShort(n.timestampMs)}</span>
            </div>
            ${n.body ? `<div class="alert-item-body">${escapeHtml(n.body)}</div>` : ""}
          </div>`
          )
          .join("")}</div>`
      : `<div class="empty">${icon("bell")}No notifications yet<small>${state.filterAllAlerts ? "Messages from every app" : "Slack and Chrome messages"} will appear here</small></div>`;

    const filter = (all, label) =>
      `<button class="${state.filterAllAlerts === all ? "active" : ""}" data-action="filter" data-all="${all ? 1 : 0}" aria-pressed="${state.filterAllAlerts === all}">${label}</button>`;
    return `
      <div class="toolbar">
        <div class="segmented" role="group" aria-label="Which notifications to show">${filter(false, "Slack &amp; Chrome")}${filter(true, "All")}</div>
        ${shows("alerts", "controls") ? dndButton() : ""}
      </div>
      ${listHtml}`;
  }

  // Custom pages: monitors picked in the settings window. Python formats every value
  // (monitors.py), so each one renders the same way: head, detail line, bar or chart, rows.
  const unitsFailed = (id) => id === "failedunits" && Boolean(state.metrics[id] && state.metrics[id].level);

  function renderMonitor(id) {
    const m = state.metrics[id];
    if (!m) return `<section class="card mon" data-key="${id}"><span class="label">Loading…</span></section>`;
    const chart = m.spark && m.spark.length > 1;
    const rows = (m.rows || [])
      .map(
        (r) => `<div class="mon-row"><span class="ellipsis" data-tip-clip>${escapeHtml(r.label)}</span><span class="ellipsis ${r.level}" data-tip-clip>${escapeHtml(r.value)}</span></div>`
      )
      .join("");
    return `
      <section class="card mon ${m.pending ? "is-pending" : ""} ${chart ? "has-chart" : ""} ${unitsFailed(id) ? "is-alert span" : ""}" data-key="${id}">
        <div class="card-head">
          <span class="card-title ellipsis" data-tip-clip>${escapeHtml(m.title)}</span>
          ${has(m.value) ? `<b class="card-value ellipsis ${m.level}" data-tip-clip>${escapeHtml(m.value)}</b>` : ""}
        </div>
        ${m.sub ? `<div class="mon-sub">${escapeHtml(m.sub)}</div>` : ""}
        ${has(m.bar) ? progressBar(id, m.bar, m.level) : ""}
        ${rows ? `<div>${rows}</div>` : ""}
        ${m.note ? `<div class="foot-note ${m.level === "high" ? "warn" : ""}">${escapeHtml(m.note)}</div>` : ""}
        ${chart ? renderChart(m.spark) : ""}
      </section>`;
  }

  function renderMonitorPage() {
    const ids = pageById(state.pageId).widgets;
    if (!ids.length) {
      return `<div class="empty">No monitors on this page yet<small><button class="link-btn" data-action="settings">Open settings</button> to add some from the catalog</small></div>`;
    }
    const order = [...ids.filter(unitsFailed), ...ids.filter((id) => !unitsFailed(id))];
    return `<div class="cards wide">${order.map(renderMonitor).join("")}</div>`;
  }

  const PAGE_RENDERERS = {
    system: renderSystemPage,
    shortcuts: renderShortcutsPage,
    claude: renderClaudePage,
    codex: renderCodexPage,
    antigravity: renderAntigravityPage,
    media: renderMediaPage,
    dev: renderDevStatusPage,
    alerts: renderAlertsPage,
  };

  const HEAT_LIMIT_C = 80;
  const HEAT_CLEAR_READINGS = 3;
  let isHot = false;
  let coolReadings = 0;

  function setHot(hot) {
    isHot = hot;
    coolReadings = 0;
    if (hot) document.documentElement.dataset.heat = "hot";
    else delete document.documentElement.dataset.heat;
    localStorage.setItem("hud.heat", hot ? "hot" : "");
  }

  function updateHeat(tempC) {
    const known = typeof tempC === "number";
    if (known && tempC > HEAT_LIMIT_C) {
      coolReadings = 0;
      if (!isHot) setHot(true);
    } else if (isHot && known && tempC === HEAT_LIMIT_C) {
      coolReadings = 0;
    } else if (isHot && ++coolReadings >= HEAT_CLEAR_READINGS) {
      setHot(false);
    }
  }

  // ---------- DOM ----------

  // Only touch the DOM when the markup actually changed (polls mostly return identical data).
  function setHTML(el, html) {
    if (!el || el.__html === html) return false;
    el.__html = html;
    patchHTML(el, html);
    return true;
  }

  function mountOuterShell() {
    root.innerHTML = `
      <svg class="chart-defs" aria-hidden="true"><defs>
        <linearGradient id="chart-stroke" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="200" y2="0"><stop class="stop-from" offset="0" /><stop class="stop-to" offset="1" /></linearGradient>
        <linearGradient id="chart-fill" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2="48"><stop class="stop-to" offset="0" stop-opacity="0.32" /><stop class="stop-from" offset="1" stop-opacity="0.02" /></linearGradient>
      </defs></svg>
      <div class="viewport"><div class="hud-shell" id="hud-shell"></div></div>`;
    renderShellContent();
  }

  function renderShellContent() {
    const shell = document.getElementById("hud-shell");
    if (!shell) return;

    if (state.isPill) {
      shell.innerHTML = `
        <div class="pill-bar" id="drag-handle">
          <span class="dot" id="pill-led"></span>
          <div class="pill-slot" id="pill-slot"></div>
          <button class="icon-btn" data-action="expand" data-tip="Expand (P)" aria-label="Expand">${icon("expand")}</button>
        </div>`;
    } else {
      shell.innerHTML = `
        <header class="hud-header" id="drag-handle">
          <div class="page-title" id="page-title"></div>
          <div class="header-controls">
            <button class="icon-btn" data-action="settings" data-tip="Settings" aria-label="Settings">${icon("sliders")}</button>
            <button class="icon-btn" data-action="pill" data-tip="Minimize to a small bar (P)" aria-label="Minimize to a small bar">${icon("minimize")}</button>
            <button class="icon-btn close-btn" data-action="close" data-tip="Close" aria-label="Close">${icon("close")}</button>
          </div>
        </header>
        <div id="banner-slot"></div>
        <main class="hud-body" id="hud-body"></main>
        <footer class="hud-footer">
          <nav class="page-dots" id="page-dots" aria-label="Pages"></nav>
          <div class="resize-grip" id="resize-grip"></div>
        </footer>`;
    }

    syncShellClasses();
    render();
  }

  function renderPill() {
    const led = document.getElementById("pill-led");
    if (led) led.className = `dot ${state.activeBanner || state.unreadAlerts ? "up" : ""}`;
    const slot = document.getElementById("pill-slot");
    if (!slot) return;

    if (state.activeBanner) {
      const b = state.activeBanner;
      setHTML(
        slot,
        `<div class="pill-alert-text" role="button" tabindex="0" data-action="banner">
          <span class="app-tag ellipsis">${escapeHtml(b.appName)}</span>
          <span class="ellipsis">${escapeHtml(b.summary)}${b.body ? ` — ${escapeHtml(b.body)}` : ""}</span>
        </div>`
      );
      return;
    }
    const pct = (v) => (v === null || v === undefined ? "—" : `${Math.round(v)}%`);
    const sys = state.sys || {};
    const value = {
      cpu: () => pct(sys.cpuPercent),
      ram: () => pct(sys.ramPercent),
      temp: () => (sys.cpuTempC === null || sys.cpuTempC === undefined ? "—" : `${Math.round(sys.cpuTempC)}°`),
      disk: () => pct(sys.diskPercent),
      load: () => (sys.load1m === null || sys.load1m === undefined ? "—" : sys.load1m.toFixed(2)),
      claude: () => pct(state.claude && state.claude.session && state.claude.session.utilization),
      codex: () => pct(state.codex && state.codex.primary && state.codex.primary.utilization),
    };
    setHTML(
      slot,
      `<div class="pill-metrics">
        ${state.settings.pill.map((m) => `<span>${PILL_METRICS[m]}<b>${value[m]()}</b></span>`).join("")}
      </div>`
    );
  }

  function render() {
    if (state.isPill) {
      renderPill();
      return;
    }

    const vis = visiblePages();
    const viewId = state.pageId;
    const custom = isCustom(viewId);
    setHTML(
      document.getElementById("page-title"),
      `<span class="ellipsis" data-tip-clip>${escapeHtml(pageTitle(pageById(viewId)))}</span>`
    );

    const b = state.activeBanner;
    setHTML(
      document.getElementById("banner-slot"),
      b
        ? `<div class="alert-banner" role="button" tabindex="0" data-action="banner">
            <div class="alert-banner-top"><span class="app-tag ellipsis">${escapeHtml(b.appName)}</span><span class="alert-banner-title ellipsis">${escapeHtml(b.summary)}</span></div>
            ${b.body ? `<div class="alert-banner-body ellipsis">${escapeHtml(b.body)}</div>` : ""}
          </div>`
        : ""
    );

    const bodyEl = document.getElementById("hud-body");
    if (bodyEl) {
      if (bodyEl.dataset.page !== viewId) {
        bodyEl.dataset.page = viewId;
        bodyEl.__html = null;
        bodyEl.replaceChildren();
      }
      setHTML(bodyEl, custom ? renderMonitorPage() : PAGE_RENDERERS[viewId]());
    }

    setHTML(
      document.getElementById("page-dots"),
      vis
        .map((id, idx) => {
          const name = escapeHtml(pageTitle(pageById(id)));
          const current = state.pageId === id;
          return `<button class="page-dot ${current ? "active" : ""} ${id === "alerts" && state.unreadAlerts ? "has-unread" : ""}" data-action="page" data-page-idx="${idx}" data-tip="${name}" aria-label="${name}"${current ? ' aria-current="page"' : ""}></button>`;
        })
        .join("")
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
    close: () => invoke("close_window").catch(() => {}),
    banner: () => dismissBanner(true),
    settings: () => invoke("open_settings").catch(() => {}),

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
    "codex-refresh": () => refreshCodex(true),
    "antigravity-refresh": () => refreshAntigravity(true),

    media: (el) => call("media_action", { action: el.dataset.mediaAct }, "mediaAudio"),
    mic: () => call("toggle_mic_mute", {}, "mediaAudio"),
    "vol-mute": () => call("toggle_output_mute", {}, "mediaAudio"),
    "set-sink": (el) => call("set_audio_output", { name: el.dataset.sink }, "mediaAudio"),

    "dev-refresh": () => refreshDevStatus(),
    "toggle-inactive": () => {
      state.showInactive = !state.showInactive;
      render();
    },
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
    "focus-alert": (el) => focusAlertTarget(el.dataset.alertCat || ""),
  };

  function setGhostEnabled(on) {
    state.ghostEnabled = on;
    localStorage.setItem("hud.ghost", String(on));
    if (on) scheduleDim();
    else wakeWithoutTimer();
  }

  // Dragging the slider sends at most one change at a time, and always the last one.
  let volumeBusy = false;
  async function setVolume(value) {
    state.volume = { value };
    render();
    if (volumeBusy) return;
    volumeBusy = true;
    try {
      let sent;
      while (state.volume.value !== sent) {
        sent = state.volume.value;
        state.mediaAudio = await invoke("set_volume", { percent: sent });
      }
    } catch {
      // the next refresh shows the real volume
    } finally {
      volumeBusy = false;
      state.volume = null;
      render();
    }
  }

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

  const onPage = (id) => () => !state.isPill && state.pageId === id;

  async function refreshSystem() {
    if (inFlight.has("sys")) return;
    inFlight.add("sys");
    try {
      const stats = await invoke("get_system_stats");
      state.sys = stats;
      updateHeat(stats.cpuTempC);
      state.cpuHistory.push(stats.cpuPercent);
      if (state.cpuHistory.length > CPU_HISTORY) state.cpuHistory.shift();
      if (state.isPill || onPage("system")()) render();
    } catch {
      // ignore
    } finally {
      inFlight.delete("sys");
    }
  }

  const refreshQuickToggles = () => fetchInto("get_quick_toggles", {}, "toggles", onPage("system"));
  const refreshRunningApps = () => fetchInto("get_running_apps", {}, "runningApps", onPage("shortcuts"));
  const refreshShortcuts = () => fetchInto("get_shortcuts", {}, "shortcuts", onPage("shortcuts"));
  const refreshMedia = () => fetchInto("get_media_audio", {}, "mediaAudio", onPage("media"));
  const refreshDevStatus = () => fetchInto("get_dev_status", {}, "devStatus", onPage("dev"));
  const refreshClaude = (force = false) =>
    fetchInto("get_claude_usage", { profile: state.claudeProfile, force }, "claude", () => state.isPill || onPage("claude")());
  const refreshCodex = (force = false) =>
    fetchInto("get_codex_usage", { force }, "codex", () => state.isPill || onPage("codex")());
  const refreshAntigravity = (force = false) =>
    fetchInto("get_antigravity_status", { force }, "antigravity", onPage("antigravity"));

  async function refreshMetrics() {
    const page = pageById(state.pageId);
    if (state.isPill || !page || !page.custom || !page.widgets.length) return;
    const shownId = page.id;
    if (inFlight.has("metrics")) return;
    inFlight.add("metrics");
    try {
      const data = await invoke("get_metrics", { ids: page.widgets, config: state.settings.monitor });
      Object.assign(state.metrics, data);
      if (onPage(shownId)()) render();
    } catch {
      // ignore
    } finally {
      inFlight.delete("metrics");
    }
  }

  // Codex limits feed both its page and (optionally) the collapsed bar.
  const codexWanted = () => visiblePages().includes("codex") || state.settings.pill.includes("codex");

  // Data that is only shown on one page is only fetched while that page is open.
  const PAGE_REFRESH = {
    system: refreshQuickToggles,
    shortcuts: () => {
      refreshShortcuts(); // picks up edits to shortcuts.json when the page is opened
      refreshRunningApps();
    },
    codex: refreshCodex,
    antigravity: refreshAntigravity,
    media: refreshMedia,
    dev: refreshDevStatus,
  };

  // Tells Python what is on screen so it runs only the watchers that page needs.
  function reportView() {
    invoke("set_view", { page: state.pageId, pill: state.isPill }).catch(() => {});
  }

  function refreshForPage() {
    reportView();
    if (state.isPill) return;
    if (isCustom(state.pageId)) {
      refreshMetrics();
      return;
    }
    const fn = PAGE_REFRESH[state.pageId];
    if (fn) fn();
  }

  function every(ms, fn) {
    window.setInterval(() => document.hidden || fn(), ms);
  }

  // ---------- Global Interactions ----------

  function setupGlobalInteractions() {
    root.addEventListener("click", (e) => {
      const el = e.target.closest("[data-action]");
      if (!el || el.disabled) return;
      // Aimed at the pill's expand button just as hovering opened the panel: the click would land
      // on Close. Take it as "keep it open".
      if (Date.now() - hoverOpenedAt < 600) {
        state.isPeek = false;
        return;
      }
      const fn = ACTIONS[el.dataset.action];
      if (fn) fn(el);
    });

    root.addEventListener("input", (e) => {
      if (e.target.id === "volume") setVolume(Number(e.target.value));
    });

    document.addEventListener("visibilitychange", () => {
      document.documentElement.classList.toggle("is-hidden", document.hidden);
      if (document.hidden) return;
      refreshSystem();
      refreshForPage();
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
      cancelHoverOpen();
      if (e.target.closest("#resize-grip")) {
        resizeOrigin = { x: e.screenX, y: e.screenY, edge: "se" };
      } else if (e.target.closest("#drag-handle") && !e.target.closest("button, [data-action]")) {
        dragOrigin = { x: e.screenX, y: e.screenY };
      } else if (e.target.closest("#hud-body")) {
        startPageDrag(e);
      }
    });

    root.addEventListener("dblclick", (e) => {
      if (e.target.closest("#resize-grip")) {
        resizeOrigin = null;
        const isDefault = Math.abs(state.size.width - DEFAULT_SIZE.width) <= 6 && Math.abs(state.size.height - DEFAULT_SIZE.height) <= 6;
        const target = isDefault ? { ...WIDE_SIZE } : { ...DEFAULT_SIZE };
        state.size = { ...target };
        localStorage.setItem("hud.size", JSON.stringify(state.size));
        invoke("set_size", target).catch(() => {});
        return;
      }
      if (e.target.closest("#drag-handle") && !e.target.closest("button, [data-action]")) {
        dragOrigin = null;
        togglePill();
      }
    });

    window.addEventListener("mousemove", (e) => {
      // WebKitGTK replays the last mousemove when the cursor leaves: that isn't movement.
      if (lastMove && lastMove.x === e.screenX && lastMove.y === e.screenY && !e.buttons) return;
      lastMove = pointer = { x: e.screenX, y: e.screenY };
      pointerInside = true;
      markActivity();
      if (pageDrag) {
        if (e.buttons & 1) movePageDrag(e);
        else endPageDrag(); // button released outside the window
        return;
      }
      if (resizeOrigin) {
        if (Math.abs(e.screenX - resizeOrigin.x) >= 3 || Math.abs(e.screenY - resizeOrigin.y) >= 3) {
          const edge = resizeOrigin.edge || "se";
          resizeOrigin = null;
          state.isPeek = false; // resizing or moving it means they want it open
          invoke("start_resize", { edge }).catch(() => {});
        }
        return;
      }
      if (!dragOrigin) return;
      if (Math.abs(e.screenX - dragOrigin.x) >= 4 || Math.abs(e.screenY - dragOrigin.y) >= 4) {
        dragOrigin = null;
        state.isPeek = false;
        state.hoverOpens = false; // don't open a pill that was just dropped somewhere
        invoke("start_drag").catch(() => {});
      }
    });

    window.addEventListener("mouseup", () => {
      dragOrigin = null;
      resizeOrigin = null;
      if (pageDrag) endPageDrag();
    });
    window.addEventListener("blur", () => pageDrag && endPageDrag());

    window.addEventListener("mousedown", markActivity);
    window.addEventListener("wheel", onWheel, { passive: false });

    window.addEventListener("keydown", (e) => {
      markActivity();
      if (e.ctrlKey || e.altKey || e.metaKey || (e.target instanceof Element && e.target.closest("input"))) return;
      if (e.key === "ArrowRight") switchPage(1);
      else if (e.key === "ArrowLeft") switchPage(-1);
      else if (e.key.toLowerCase() === "p") togglePill();
      else if (e.key >= "1" && e.key <= String(Math.min(9, visiblePages().length))) {
        if (state.isPill) setPillMode(false);
        goToPage(Number(e.key) - 1);
      }
    });

    listen("hud:notification", handleIncomingNotification);

    // The cursor entered or left the window. From GTK, as WebKitGTK sends no mouseleave.
    listen("hud:pointer", (inside) => {
      pointerInside = Boolean(inside);
      if (pointerInside) {
        markActivity();
        return;
      }
      cancelHoverOpen();
      pointer = pointerAtCollapse = null; // coming back counts as a hover, wherever it lands
      if (!state.isDimmed) scheduleDim();
      queuePeekClose();
    });

    // Pushed by Python when a watcher sees a change (no polling needed).
    listen("hud:media", (data) => {
      if (!data) return;
      state.mediaAudio = data;
      if (onPage("media")()) render();
    });
    listen("hud:dev", (data) => {
      if (!data) return;
      state.devStatus = data;
      if (onPage("dev")()) render();
    });

    // Saved in the settings window: apply right away.
    listen("hud:settings", (next) => {
      if (!next) return;
      applySettings(next, false);
      render();
      refreshForPage();
      if (codexWanted()) refreshCodex();
    });

    listen("hud:ghost", (on) => setGhostEnabled(Boolean(on)));

    listen("hud:dock-changed", (dock) => {
      if (!dock) return;
      state.dock = dock;
      localStorage.setItem("hud.dock", JSON.stringify(dock));
    });

    listen("hud:size-changed", (sz) => {
      if (!sz || typeof sz.width !== "number" || typeof sz.height !== "number") return;
      state.size = { width: sz.width, height: sz.height };
      localStorage.setItem("hud.size", JSON.stringify(state.size));
    });

    listen("hud:control", (cmd) => {
      if (cmd === "toggle") togglePill();
      else if (cmd === "pill") setPillMode(true);
      else if (cmd === "expand") setPillMode(false);
      else if (cmd === "next") switchPage(1);
      else if (cmd === "prev") switchPage(-1);
      else if (cmd === "snap") cycleDockPreset();
    });
  }

  async function init() {
    localStorage.removeItem("hud.theme");
    setHot(false);
    ensureVisiblePage();
    mountOuterShell();
    setupGlobalInteractions();
    setupTooltips();
    const settingsReady = loadSettings();

    invoke("check_gnome_bridge")
      .then((active) => {
        state.gnomeBridgeActive = Boolean(active);
        render();
      })
      .catch(() => {});

    await invoke("set_size", state.size).catch(() => {});
    await dockWindow(state.dock);
    await settingsReady;
    await Promise.all([refreshSystem(), refreshClaude(), codexWanted() ? refreshCodex() : null, refreshForPage()]);
    render();
    scheduleDim();

    every(2000, refreshSystem);
    every(8000, () => onPage("system")() && refreshQuickToggles());
    every(4000, () => onPage("shortcuts")() && refreshRunningApps());
    every(5000, () => onPage("shortcuts")() && refreshShortcuts()); // cheap: re-reads only if the file changed
    // Media and Docker are pushed on change; these slow polls are only a safety net
    // (and are served from cache while the watchers are running).
    every(10000, () => onPage("media")() && refreshMedia());
    every(5000, () => onPage("dev")() && refreshDevStatus());
    every(60000, () => refreshClaude(false));
    every(30000, () => codexWanted() && refreshCodex()); // local log read, cached in Python
    every(15000, () => onPage("antigravity")() && refreshAntigravity());
    every(2000, () => isCustom(state.pageId) && refreshMetrics()); // slow monitors are cached in Python
  }

  init();
})();
