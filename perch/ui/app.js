(() => {
  "use strict";

  const { invoke, listen, icon, ICON_PATHS, PILL_METRICS, normalizeSettings, pageTitle } = window.Perch;

  // ---------- Constants & State ----------

  const GHOST_IDLE_MS = 12000; // 12 seconds of inactivity
  const MIN_SIZE = { width: 344, height: 244 };
  const MAX_WIDTH = 396;
  const DEFAULT_MAX_HEIGHT = 1200;

  function loadCachedSettings() {
    try {
      return normalizeSettings(JSON.parse(localStorage.getItem("hud.settings") || "null"));
    } catch {
      return normalizeSettings(null);
    }
  }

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
    // Sample once the window has settled at its pill size.
    window.setTimeout(sampleBackdrop, 400);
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

  // ---------- Backdrop (what's behind the see-through HUD) ----------
  // The GNOME bridge reports how light the desktop around the window is; the ghost colours follow
  // it: the light theme turns to dark glass on a dark desktop (the dark theme always stays dark).
  // Without the bridge they follow the theme.
  let backdropBusy = false;
  async function sampleBackdrop() {
    if (!state.gnomeBridgeActive || !state.isDimmed || backdropBusy) return;
    backdropBusy = true;
    try {
      const lum = await invoke("get_backdrop");
      const root = document.documentElement;
      if (typeof lum !== "number") delete root.dataset.backdrop;
      // Hysteresis: in-between greys keep the last pick, so it doesn't flicker.
      else if (lum >= 0.4) root.dataset.backdrop = "light";
      else if (lum <= 0.25) root.dataset.backdrop = "dark";
      else if (!root.dataset.backdrop) root.dataset.backdrop = lum >= 0.32 ? "light" : "dark";
    } catch {
      // keep the last answer
    } finally {
      backdropBusy = false;
    }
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

  // Expanding rebuilds the page, so remember how far it was scrolled.
  let savedScroll = null;
  function saveScroll() {
    const body = document.getElementById("hud-body");
    if (!body) return;
    const list = body.querySelector(".alerts-scroll");
    savedScroll = { pageId: state.pageId, body: body.scrollTop, list: list ? list.scrollTop : 0 };
  }
  function restoreScroll() {
    const body = document.getElementById("hud-body");
    if (!body || !savedScroll || savedScroll.pageId !== state.pageId) return;
    body.scrollTop = savedScroll.body;
    const list = body.querySelector(".alerts-scroll");
    if (list) list.scrollTop = savedScroll.list;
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
  // Mouse-wheel notches over the footer step one page each, with a short cooldown, and so do
  // notches over a page that has nothing to scroll. Elements that scroll on their own (the
  // Alerts list, the filter row) keep their scroll. With a mouse, the page can also be dragged
  // sideways like a swipe (see pageDrag below).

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

  function canScrollSideways(el, dir) {
    for (let n = el; n && n !== root && n.nodeType === 1; n = n.parentElement) {
      if (n.scrollWidth <= n.clientWidth + 1) continue;
      const ox = getComputedStyle(n).overflowX;
      if (ox !== "auto" && ox !== "scroll") continue;
      const room = dir > 0 ? n.scrollWidth - n.clientWidth - n.scrollLeft : n.scrollLeft;
      if (room > 1) return true;
    }
    return false;
  }

  function canScrollVertically(el) {
    for (let n = el; n && n !== root && n.nodeType === 1; n = n.parentElement) {
      if (n.scrollHeight <= n.clientHeight + 1) continue;
      const oy = getComputedStyle(n).overflowY;
      if (oy === "auto" || oy === "scroll") return true;
    }
    return false;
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
      if (g.axis === "x" && !onFooter && canScrollSideways(e.target, Math.sign(g.dx))) g.axis = "native";
      // A mouse wheel over a page with nothing to scroll pages instead of doing nothing.
      if (g.axis === "y" && wheelish && !canScrollVertically(e.target)) {
        g.axis = "x";
        g.wheelY = true;
        g.kind = "wheel";
      }
    }
    if (g.axis !== "x") return; // vertical: scroll the page; "native": let that element scroll
    e.preventDefault();
    if (g.wheelY) dx = dy;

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

    const on = (item) => shows("system", item);
    const feature = [
      on("memory") &&
        `<div class="readout" title="Memory: ${s.ramUsedGb.toFixed(1)} of ${s.ramTotalGb.toFixed(1)} GB in use">
          <span class="label">Memory · <span class="num">${s.ramUsedGb.toFixed(1)} / ${s.ramTotalGb.toFixed(1)} GB</span></span>
          <span class="big num ${ramLevel}">${s.ramPercent.toFixed(0)}%</span>
        </div>`,
      on("temp") &&
        `<div class="readout" title="${hasTemp ? `CPU temperature: ${s.cpuTempC.toFixed(0)}°C` : "No CPU temperature sensor found"}">
          <span class="label">CPU temp · ${hasTemp ? (tempLevel === "high" ? "hot" : tempLevel === "warn" ? "warm" : "normal") : "no sensor"}</span>
          <span class="big num ${tempLevel}">${hasTemp ? `${Math.round(s.cpuTempC)}°C` : "—"}</span>
        </div>`,
    ].filter(Boolean);
    const stats = [
      on("load") && `<div class="stat" title="${loadTip}"><span class="label">Load</span><b class="num">${s.load1m.toFixed(2)}</b></div>`,
      on("disk") && `<div class="stat" title="${diskTip}"><span class="label">Disk</span><b class="num ${diskLevel}">${hasDisk ? `${s.diskPercent.toFixed(0)}%` : "—"}</b></div>`,
      on("uptime") && `<div class="stat" title="Uptime: ${fmtUptime(s.uptimeSecs)}"><span class="label">Up</span><b class="num">${fmtUptime(s.uptimeSecs)}</b></div>`,
    ].filter(Boolean);
    const buttons = [
      on("power") &&
        `<button class="ctl" data-action="power" title="Switch power profile">
          <span class="ctl-label">${escapeHtml(profName)}${battery}</span>
        </button>`,
      on("focus") &&
        `<button class="ctl ${state.dnd ? "danger" : ""}" data-action="dnd" title="Silence notification flashes" aria-pressed="${state.dnd}">
          <span class="ctl-label">${state.dnd ? "Silenced" : "Focus"}</span>
        </button>`,
    ].filter(Boolean);
    if (!feature.length && !stats.length && !buttons.length && !on("cpu")) return nothingShown();

    const cols = (n) => `style="grid-template-columns: repeat(${n}, minmax(0, 1fr))"`;
    return `
      ${feature.length ? `<div class="sys-feature" ${cols(feature.length)}>${feature.join("")}</div>` : ""}

      ${
        on("cpu")
          ? `<div class="cpu-row fill" title="CPU: ${s.cpuPercent.toFixed(0)}% busy across ${s.cpuCores} cores (last minute shown)">
        <div class="cpu-row-text">
          <span class="label">CPU</span>
          <b class="num ${cpuLevel}">${s.cpuPercent.toFixed(0)}%</b>
          <span class="label num">${s.cpuCores} cores</span>
        </div>
        <div class="spark">${renderSparkline(state.cpuHistory)}</div>
      </div>`
          : ""
      }

      ${stats.length ? `<div class="stats" ${cols(stats.length)}>${stats.join("")}</div>` : ""}

      ${buttons.length ? `<div class="toggles" ${cols(buttons.length)}>${buttons.join("")}</div>` : ""}`;
  }

  // Shown when every item on a page is switched off in settings.
  function nothingShown() {
    return `<div class="empty">Nothing selected for this page<small><button class="link-btn" data-action="settings">Open settings</button> to choose what shows here</small></div>`;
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

    let status = "";
    const cfgError = state.shortcuts && state.shortcuts.error;
    if (!shows("shortcuts", "status") && !cfgError) {
      status = "";
    } else if (state.appFeedback) {
      status = `<div class="app-status"><b>${escapeHtml(state.appFeedback.app)}</b><span>${escapeHtml(state.appFeedback.status)}</span></div>`;
    } else if (cfgError) {
      status = `<div class="app-status is-warn" title="${escapeHtml(cfgError)}"><b>Check shortcuts.json</b><span class="ellipsis">${escapeHtml(cfgError)}</span></div>`;
    } else if (state.gnomeBridgeActive) {
      status = `<div class="app-status" title="GNOME bridge active: focuses Wayland and XWayland windows"><span><i class="legend-dot"></i>Running</span></div>`;
    } else {
      status = `<button class="app-status" data-action="install-bridge" title="Install the GNOME bridge so Wayland windows can be focused"><b>Enable focus</b><span>Install bridge</span></button>`;
    }

    if (list.length === 0) {
      return `<div class="empty">No shortcuts configured<small>Run <b>perch --init-shortcuts</b> to create shortcuts.json</small></div>`;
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

    if (!shows("claude", "session") && !shows("claude", "week") && !shows("claude", "models")) {
      return `<div class="claude-head">${left}${right}</div>${nothingShown()}`;
    }

    // Default size: session, week and one per-model limit. Tall: every limit the API reports.
    const modelRows = shows("claude", "models")
      ? [
          ["This week · Sonnet", c.weekSonnet],
          ["This week · Opus", c.weekOpus],
        ].filter(([, w]) => w)
      : [];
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
        ${shows("claude", "session") ? renderQuotaRow("Session", c.session) : ""}
        ${shows("claude", "week") ? renderQuotaRow("This week", c.week) : ""}
        ${extra}
      </div>
      ${foot}`;
  }

  const refreshBtn = (action, updatedMs, what) =>
    `<button class="icon-btn" data-action="${action}" aria-label="Refresh ${what}" title="${updatedMs ? `Updated ${fmtAgo(updatedMs)} · refresh` : "Refresh"}">${icon("refresh")}</button>`;

  function renderCodexPage() {
    const c = state.codex;
    if (!c) return `<div class="empty">Reading Codex usage…</div>`;
    if (!c.installed) {
      return `<div class="empty">Codex CLI not found<small>Install Codex and run it once; its limits show here</small></div>`;
    }
    const plan = c.plan ? c.plan.charAt(0).toUpperCase() + c.plan.slice(1) : "";
    const head = `
      <div class="claude-head">
        <div class="claude-head-left">
          ${plan ? `<b title="${escapeHtml(plan)}">${escapeHtml(plan)}</b>` : ""}
          <span class="label ellipsis" title="${escapeHtml(c.model || "Codex")}">${escapeHtml(c.model || "Codex")}</span>
        </div>
        <div class="claude-head-right">${refreshBtn("codex-refresh", c.asOfMs, "Codex usage")}</div>
      </div>`;
    if (c.status !== "ok") {
      return `${head}<div class="empty">${escapeHtml(c.error || "No usage yet")}<small>Limits are read from Codex's session logs after each run</small></div>`;
    }
    const row = (w) => (w ? renderQuotaRow(`${w.label}${w.hasReset ? " · since reset" : ""}`, w) : "");
    const rows = [shows("codex", "primary") && row(c.primary), shows("codex", "secondary") && row(c.secondary)].filter(Boolean);
    if (!shows("codex", "primary") && !shows("codex", "secondary")) return `${head}${nothingShown()}`;
    return `
      ${head}
      <div class="quota-list">${rows.join("") || `<div class="label">Codex didn't report these limits</div>`}</div>
      <div class="foot-note num" title="Codex only reports limits while you use it">As of ${fmtAgo(c.asOfMs)} · from your last Codex run</div>`;
  }

  function renderAntigravityPage() {
    const a = state.antigravity;
    if (!a) return `<div class="empty">Reading Antigravity activity…</div>`;
    if (!a.installed) {
      return `<div class="empty">Antigravity not found<small>Install the Antigravity CLI (agy) to track it here</small></div>`;
    }
    const head = `
      <div class="claude-head">
        <div class="claude-head-left">
          <span class="dot ${a.running ? "up" : "down"}" aria-hidden="true"></span>
          <b>${a.running ? "Running" : "Not running"}</b>
          <span class="label ellipsis num">${a.conversations} conversation${a.conversations === 1 ? "" : "s"}</span>
        </div>
        <div class="claude-head-right">${refreshBtn("antigravity-refresh", null, "Antigravity activity")}</div>
      </div>`;
    const on = (item) => shows("antigravity", item);
    if (!on("counts") && !on("chart") && !on("last")) return `${head}${nothingShown()}`;

    const daily = a.daily || [];
    const peak = Math.max(1, ...daily);
    const summary = daily.map((n, i) => `${a.dayLabels[i]} ${n}`).join(", ");
    const parts = [];
    if (on("counts")) {
      parts.push(`
        <div class="sys-feature">
          <div class="readout"><span class="label">Prompts today</span><span class="big num">${a.promptsToday}</span></div>
          <div class="readout"><span class="label">Last 7 days</span><span class="big num">${a.promptsWeek}</span></div>
        </div>`);
    }
    if (on("chart")) {
      parts.push(`
        <div class="week-bars" role="img" aria-label="Prompts per day, last 7 days: ${escapeHtml(summary)}">
          ${daily
            .map(
              (n, i) => `
            <div class="wb ${i === daily.length - 1 ? "today" : ""}" title="${escapeHtml(a.dayLabels[i])}: ${n} prompt${n === 1 ? "" : "s"}">
              <div class="wb-track"><i style="height:${n ? Math.max(6, (n / peak) * 100).toFixed(0) : 0}%"></i></div>
              <span>${escapeHtml(a.dayLabels[i])}</span>
            </div>`
            )
            .join("")}
        </div>`);
    }
    if (on("last")) {
      parts.push(`
        <div class="output-row">
          <span class="label">Last used <span class="num">${fmtAgo(a.lastUsedMs)}</span></span>
          ${a.lastProject ? `<span class="ellipsis" title="${escapeHtml(a.lastProject)}">${escapeHtml(a.lastProject)}</span>` : ""}
        </div>`);
    }
    return `
      ${head}
      ${parts.join("")}
      <div class="foot-note">Quota isn't stored on this computer: run <b>&nbsp;/usage&nbsp;</b> in agy</div>`;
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

    const on = (item) => shows("media", item);
    if (!on("player") && !on("audio") && !on("outputs")) return nothingShown();
    return `
      ${on("player") ? `<div class="now-playing">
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
      </div>` : ""}

      ${on("audio") ? `<div class="audio-row">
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

      <div class="bar vol-bar tall"><i style="width:${volPct}%"></i></div>` : ""}

      ${
        on("outputs") && sinks.length > 1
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

      ${on("outputs") ? `<div class="output-row ${sinks.length > 1 ? "short-only" : ""}">
        <span class="output-name" title="${escapeHtml(outLabel)}">${icon("headphones")}<span class="ellipsis">${escapeHtml(outLabel)}</span></span>
        <button class="ctl sm" data-action="sink" title="Next output device"${out.sinkCount < 2 ? " disabled" : ""}>
          <span class="ctl-label">Switch${out.sinkCount > 1 ? ` <span class="num">(${out.sinkCount})</span>` : ""}</span>
        </button>
      </div>` : ""}`;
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
    const showPorts = shows("dev", "ports");
    const showContainers = shows("dev", "containers");
    if (!showPorts && !showContainers) return nothingShown();
    const refresh = `<button class="icon-btn" data-action="dev-refresh" title="Refresh" aria-label="Refresh">${icon("refresh")}</button>`;
    return `
      ${
        showPorts
          ? `<div class="section-head">
        <span>Ports · <span class="num">${upPorts} listening</span></span>
        ${refresh}
      </div>
      ${ports.length ? `<div class="ports">${portsHtml}</div>` : `<div class="label">No ports to watch</div>`}`
          : ""
      }
      ${
        showContainers
          ? `<div class="section-head"><span>Containers · <span class="num">${upContainers} of ${containers.length} running</span></span>${showPorts ? "" : refresh}</div>
      ${dockerHtml}`
          : ""
      }`;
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
        ${
          shows("alerts", "controls")
            ? `<div class="toolbar-right">
          <button class="ctl ${state.dnd ? "danger" : ""}" data-action="dnd" title="Silence notification flashes" aria-pressed="${state.dnd}">${state.dnd ? "Silenced" : "Focus"}</button>
          <button class="ctl" data-action="test-glow" title="Send a sample notification">Test</button>
        </div>`
            : ""
        }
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

  // Custom pages: monitors picked in the settings window. Python formats every value
  // (monitors.py), so each one renders the same way: head, detail line, bar or sparkline, rows.
  function renderMonitor(id) {
    const m = state.metrics[id];
    if (!m) return `<section class="mon"><div class="mon-head"><span class="label">Loading…</span></div></section>`;
    const rows = (m.rows || [])
      .map(
        (r) => `<div class="mon-row" title="${escapeHtml(`${r.label}: ${r.value}`)}"><span class="ellipsis">${escapeHtml(r.label)}</span><span class="num ellipsis ${r.level}">${escapeHtml(r.value)}</span></div>`
      )
      .join("");
    return `
      <section class="mon ${m.pending ? "is-pending" : ""}">
        <div class="mon-head">
          <span class="mon-title ellipsis" title="${escapeHtml(m.title)}">${escapeHtml(m.title)}</span>
          ${m.value !== null && m.value !== undefined ? `<b class="mon-value num ${m.level}" title="${escapeHtml(m.value)}">${escapeHtml(m.value)}</b>` : ""}
        </div>
        ${m.sub ? `<div class="mon-sub" title="${escapeHtml(m.sub)}">${escapeHtml(m.sub)}</div>` : ""}
        ${m.bar !== null && m.bar !== undefined ? `<div class="bar"><i class="${m.level}" style="width:${Math.max(0, Math.min(100, m.bar))}%"></i></div>` : ""}
        ${m.spark && m.spark.length > 1 ? `<div class="mon-spark">${renderSparkline(m.spark)}</div>` : ""}
        ${rows ? `<div class="mon-rows">${rows}</div>` : ""}
        ${m.note ? `<div class="foot-note ${m.level === "high" ? "warn" : ""}">${escapeHtml(m.note)}</div>` : ""}
      </section>`;
  }

  function renderMonitorPage() {
    const page = pageById(state.pageId);
    if (!page.widgets.length) {
      return `<div class="empty">No monitors on this page yet<small><button class="link-btn" data-action="settings">Open settings</button> to add some from the catalog</small></div>`;
    }
    return page.widgets.map(renderMonitor).join("");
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

  const COMPACT_PAGES = new Set(["claude", "codex", "antigravity", "media", "dev", "alerts"]);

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
            <button class="icon-btn" id="btn-settings" data-action="settings" title="Settings: pages and monitors" aria-label="Open settings">${icon("sliders")}</button>
            <button class="icon-btn" id="btn-theme" data-action="theme" aria-label="${themeTitle()}" title="${themeTitle()}">${icon(currentTheme() === "dark" ? "sun" : "moon")}</button>
            <button class="icon-btn ${state.ghostEnabled ? "active" : ""}" id="btn-ghost" data-action="ghost" title="Ghost mode: collapse and turn see-through when idle" aria-label="Ghost mode: collapse and turn see-through when idle">${icon("ghost")}</button>
            <button class="icon-btn" id="btn-snap" data-action="snap" aria-label="Move to next corner">${icon("snap")}</button>
            <button class="icon-btn" data-action="pill" title="Collapse (double-click bar or P)" aria-label="Collapse (double-click bar or P)">${icon("minimize")}</button>
            <button class="icon-btn close-btn" data-action="close" title="Close" aria-label="Close">${icon("close")}</button>
          </div>
        </header>
        <div id="banner-slot"></div>
        <main class="hud-body" id="hud-body"></main>
        <footer class="hud-footer" title="Scroll here, or drag the page sideways, to switch pages">
          <div class="page-dots" id="page-dots"></div>
          <div class="footer-hint">Scroll to switch</div>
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
      `<div class="pill-metrics num">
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
      `<span class="ellipsis">${escapeHtml(pageTitle(pageById(viewId)))}</span><span class="page-count num">${pageIndex() + 1}/${vis.length}</span>`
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
      bodyEl.dataset.page = custom ? "custom" : viewId;
      bodyEl.classList.toggle("is-compact", custom || COMPACT_PAGES.has(viewId));
      setHTML(bodyEl, custom ? renderMonitorPage() : PAGE_RENDERERS[viewId]());
      bodyEl.scrollTop = prevScroll;
      if (viewId === "alerts") {
        const newList = bodyEl.querySelector(".alerts-scroll");
        if (newList && newList !== listEl) newList.scrollTop = prevListScroll;
        fitAlertsToolbar();
      }
    }

    setHTML(
      document.getElementById("page-dots"),
      vis
        .map((id, idx) => {
          const name = escapeHtml(pageTitle(pageById(id)));
          const current = state.pageId === id;
          return `<button class="page-dot ${current ? "active" : ""} ${id === "alerts" && state.unreadAlerts ? "has-unread" : ""}" data-action="page" data-page-idx="${idx}" title="${name}" aria-label="${name}"${current ? ' aria-current="page"' : ""}></button>`;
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

  const onPage = (id) => () => !state.isPill && state.pageId === id;

  async function refreshSystem() {
    if (inFlight.has("sys")) return;
    inFlight.add("sys");
    try {
      const stats = await invoke("get_system_stats");
      state.sys = stats;
      updateHeat(stats.cpuTempC);
      state.cpuHistory.push(stats.cpuPercent);
      if (state.cpuHistory.length > 28) state.cpuHistory.shift();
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
    window.setInterval(fn, ms);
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
        const isDefault = state.size.width <= MIN_SIZE.width + 6 && state.size.height <= MIN_SIZE.height + 6;
        const target = isDefault ? { width: 376, height: 320 } : { ...MIN_SIZE };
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
      if (cmd === "toggle") togglePill();
      else if (cmd === "pill") setPillMode(true);
      else if (cmd === "expand") setPillMode(false);
      else if (cmd === "next") switchPage(1);
      else if (cmd === "prev") switchPage(-1);
      else if (cmd === "snap") cycleDockPreset();
    });
  }

  async function init() {
    applyTheme();
    setHot(false);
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
    ensureVisiblePage();
    mountOuterShell();
    setupGlobalInteractions();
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
    every(3000, sampleBackdrop); // only does anything while ghosted, with the GNOME bridge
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
