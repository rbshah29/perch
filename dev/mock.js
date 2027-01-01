// Dev-only stand-in for the Python bridge, so the HUD UI can be opened in a normal browser.
// Query params:
//   scenario = normal | stress | empty | loading | error   (default normal)
//   page     = index or id (system, claude, codex, antigravity, ...)   theme = light | dark
//   pill = 1   banner = 1   fresh = 1 (no settings.json yet)
//   ghost = 1 (show the panel in its idle, see-through state)
//   backdrop = light | dark | none (what the GNOME bridge reports behind it; default: from wall)
//   monitors = comma-separated monitor ids for the Health page   ptitle = its title
//   hide = comma-separated items to switch off, as page.item (e.g. system.temp,system.load)
(() => {
  const q = new URLSearchParams(location.search);
  const scenario = q.get("scenario") || "normal";
  const LONG = "a-really-long-unbroken-identifier-0123456789abcdef0123456789abcdef";
  const now = Date.now();
  const PAGE_ORDER = ["system", "shortcuts", "claude", "codex", "antigravity", "media", "dev", "alerts"];
  const PAGE_IDS = ["system", "custom-health", ...PAGE_ORDER.slice(1)]; // as shown, Health page second

  localStorage.clear();
  localStorage.setItem("hud.theme", q.get("theme") || "light");
  localStorage.setItem("hud.ghost", q.get("ghost") === "1" ? "true" : "false");
  // In frame.html with a wallpaper: let it show through, as the desktop does.
  if (q.get("wall")) document.documentElement.style.setProperty("--dev-page-bg", "transparent");
  // What the GNOME bridge would report behind the ghosted HUD (backdrop = light | dark | none).
  const backdrop = q.get("backdrop") || { light: "light", dark: "dark" }[q.get("wall")];
  if (q.get("ghost") === "1" && backdrop && backdrop !== "none") document.documentElement.dataset.backdrop = backdrop;
  if (q.get("ghost") === "1") {
    // Skip the idle wait (and the fade): keep the shell in its dimmed state.
    addEventListener("DOMContentLoaded", () => {
      const st = document.createElement("style");
      st.textContent = ".hud-shell, .hud-shell > * { transition: none !important; }";
      document.head.appendChild(st);
    });
    new MutationObserver(() => {
      const shell = document.getElementById("hud-shell");
      if (shell && !shell.classList.contains("is-dimmed")) shell.classList.add("is-dimmed");
    }).observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ["class"] });
  }

  const normal = {
    get_system_stats: () => ({
      cpuPercent: 23 + Math.random() * 20, cpuCores: 14, cpuTempC: Number(q.get("temp") || 62), ramPercent: 61,
      ramUsedGb: 9.7, ramTotalGb: 15.6, load1m: 1.42, swapUsedGb: 0.3, uptimeSecs: 3 * 3600 + 720,
      diskPercent: 69.6, diskFreeGb: 224, diskTotalGb: 776,
    }),
    get_quick_toggles: () => ({
      powerProfile: "balanced", batteryPercent: 82, batteryCharging: false,
    }),
    get_running_apps: () => ({ slack: true, vscode: true }),
    get_shortcuts: () => ({
      shortcuts: [
        { id: "slack", name: "Slack", icon: "slack" }, { id: "chrome", name: "Chrome", icon: "chrome" },
        { id: "brave", name: "Brave", icon: "brave" }, { id: "terminator", name: "Terminator", icon: "terminator" },
        { id: "terminal", name: "Terminal", icon: "terminal" }, { id: "files", name: "Files", icon: "files" },
        { id: "vscode", name: "VS Code", icon: "vscode" }, { id: "android-studio", name: "Android Studio", icon: "android" },
      ],
      error: null,
    }),
    check_gnome_bridge: () => true,
    get_backdrop: () => ({ light: 0.9, dark: 0.02, photo: 0.3 })[q.get("wall")] ?? null,
    get_settings: () => {
      const items = {};
      for (const it of (q.get("hide") || "").split(",").filter(Boolean)) {
        const [pg, key] = it.split(".");
        (items[pg] = items[pg] || {})[key] = false;
      }
      if (q.get("fresh") === "1") return { settings: null, error: null };
      const pages = PAGE_ORDER.map((id) => ({ id, on: true }));
      const mons = (q.get("monitors") || "net,diskio,iowait,failedunits,updates,reboot").split(",").filter(Boolean);
      pages.splice(1, 0, { id: "custom-health", custom: true, on: true, title: q.get("ptitle") || "Health", widgets: mons });
      return { settings: { pages, items, pill: ["cpu", "ram", "codex"] }, error: null };
    },
    save_settings: (a) => ({ settings: a.settings, error: null, path: "/home/dev/.config/perch/settings.json" }),
    open_settings: () => null,
    get_monitor_catalog: () => window.__MOCK_CATALOG,
    get_metrics: (a) => Object.fromEntries((a.ids || []).filter((id) => window.__MOCK_METRICS[id]).map((id) => [id, window.__MOCK_METRICS[id]])),
    detect_ai_tools: () => ({ codex: scenario !== "empty", antigravity: true }),
    get_codex_usage: () =>
      scenario === "empty"
        ? { installed: false, status: "not_installed", error: "Codex CLI not found" }
        : {
            installed: true, status: "ok", plan: scenario === "stress" ? "enterprise-business-annual" : "plus",
            model: scenario === "stress" ? `gpt-5.5-codex-${LONG}` : "gpt-5.5-codex",
            primary: { label: "5-hour", utilization: 42, resetLabel: "12:44pm", resetInMins: 89, hasReset: false },
            secondary: { label: "This week", utilization: 88, resetLabel: "Dec 13, 11:14am", resetInMins: 4319, hasReset: false },
            asOfMs: now - 25 * 60000, error: null,
          },
    get_antigravity_status: () => ({
      installed: true, running: scenario !== "empty", status: "ok",
      promptsToday: scenario === "empty" ? 0 : 14, promptsWeek: scenario === "empty" ? 0 : 61,
      daily: scenario === "empty" ? [0, 0, 0, 0, 0, 0, 0] : [3, 0, 12, 8, 19, 5, 14],
      dayLabels: ["Fr", "Sa", "Su", "Mo", "Tu", "We", "Th"],
      lastUsedMs: now - 2 * 3600000, lastProject: scenario === "stress" ? LONG : "ggit", conversations: 4, error: null,
    }),
    get_claude_usage: () => ({
      subscription: "Max", activeModel: "Opus 5.5", activeProfile: "default", availableProfiles: ["default", "work"],
      session: { utilization: 34, resetLabel: "today 18:00", resetInMins: 132 },
      week: { utilization: 71, resetLabel: "Mon 09:00", resetInMins: 4000 },
      weekSonnet: { utilization: 12, resetLabel: "Mon 09:00", resetInMins: 4000 },
      weekOpus: { utilization: 90, resetLabel: "Mon 09:00", resetInMins: 4000 },
      error: null, updatedAtMs: now,
    }),
    get_media_audio: () => ({
      media: { status: "Playing", title: "Midnight City", artist: "M83", album: "Hurry Up, We're Dreaming", player: "Spotify", hasPlayer: true },
      mic: { muted: false },
      output: {
        muted: false, volume: 45, label: "Speakers", sinkCount: 2,
        sinks: [{ name: "s1", label: "Speakers", active: true }, { name: "s2", label: "WH-1000XM5", active: false }],
      },
    }),
    get_dev_status: () => ({
      ports: [
        { port: 3000, label: "web", up: true, http: true }, { port: 5432, label: "postgres", up: true },
        { port: 6379, label: "redis", up: false }, { port: 8080, label: "api", up: true, http: true },
      ],
      docker: {
        available: true,
        containers: [
          { id: "c1", name: "postgres", status: "Up 3 hours", running: true, hostPort: 5432 },
          { id: "c2", name: "redis", status: "Exited (0) 2 hours ago", running: false },
        ],
      },
    }),
  };

  const stress = {
    ...normal,
    get_system_stats: () => ({
      cpuPercent: 100, cpuCores: 128, cpuTempC: 104, ramPercent: 97,
      ramUsedGb: 1022.4, ramTotalGb: 1024.0, load1m: 128.55, swapUsedGb: 123.4, uptimeSecs: 412 * 86400 + 23 * 3600,
      diskPercent: 97.2, diskFreeGb: 12, diskTotalGb: 4096,
    }),
    get_quick_toggles: () => ({
      powerProfile: "power-saver", batteryPercent: 100, batteryCharging: true,
    }),
    get_running_apps: () => ({ slack: true, x1: true }),
    get_shortcuts: () => ({
      shortcuts: Array.from({ length: 14 }, (_, i) => ({
        id: i === 0 ? "slack" : `x${i}`,
        name: i % 3 === 0 ? "Android Studio Electric Eel Canary" : i % 3 === 1 ? LONG : "Files",
        icon: i % 2 ? "nope" : "files",
      })),
      error: `Line 12: unexpected token in ${LONG}/shortcuts.json`,
    }),
    check_gnome_bridge: () => false,
    get_claude_usage: () => ({
      ...normal.get_claude_usage(),
      subscription: "Enterprise Team Premium", activeModel: `claude-${LONG}`,
      activeProfile: "work-account-with-a-very-long-name",
      availableProfiles: ["default", "work-account-with-a-very-long-name"],
      session: { utilization: 100, resetLabel: "Wednesday, 23 December 2026 at 23:59", resetInMins: 99999 },
      week: { utilization: 85, resetLabel: "Wednesday, 23 December 2026 at 23:59", resetInMins: 9999 },
      error: `Couldn't refresh: HTTP 503 from https://api.example.com/oauth/usage?${LONG}`,
    }),
    get_media_audio: () => ({
      media: {
        status: "Paused", title: `Symphony No. 9 in D minor, Op. 125 "Choral": IV. Presto — Allegro assai ${LONG}`,
        artist: "Berliner Philharmoniker, Herbert von Karajan, Gundula Janowitz, Hilde Rössel-Majdan",
        album: LONG, player: "org.mpris.MediaPlayer2.chromium.instance123456", hasPlayer: true,
      },
      mic: { muted: true },
      output: {
        muted: false, volume: 150, label: `alsa_output.pci-0000_00_1f.3-platform-skl_hda_dsp_generic.HiFi__hw_sofhdadsp__sink`, sinkCount: 4,
        sinks: [
          { name: "s1", label: `alsa_output.pci-0000_00_1f.3-platform-skl_hda_dsp_generic.HiFi__hw_sofhdadsp__sink`, active: true },
          { name: "s2", label: "Sony WH-1000XM5 Wireless Noise Cancelling Headphones (A2DP Sink, codec LDAC)", active: false },
          { name: "s3", label: "HDMI / DisplayPort 3 Output", active: false },
          { name: "s4", label: LONG, active: false },
        ],
      },
    }),
    get_dev_status: () => ({
      ports: [
        { port: 3000, label: "web", up: true, http: true }, { port: 5432, label: "postgres", up: true },
        { port: 65535, label: `ephemeral-${LONG}`, up: true, http: true, extra: true },
        { port: 6379, label: "redis", up: false }, { port: 8080, label: "api-gateway-internal", up: true, http: true },
        ...Array.from({ length: 6 }, (_, i) => ({ port: 9000 + i, label: `svc${i}`, up: i % 2 === 0, extra: true })),
      ],
      docker: {
        available: true,
        containers: Array.from({ length: 24 }, (_, i) => ({
          id: `c${i}`, name: i % 2 ? `my-project_${LONG}_${i}` : `db-${i}`,
          status: `Up 3 weeks (healthy) ${LONG}`, running: i % 3 !== 0, hostPort: i % 3 === 1 ? 40000 + i : null,
        })),
      },
    }),
  };

  const empty = {
    ...normal,
    get_quick_toggles: () => ({ powerProfile: null, batteryPercent: null }),
    get_running_apps: () => ({}),
    get_shortcuts: () => ({ shortcuts: [], error: null }),
    get_claude_usage: () => ({ subscription: null, activeModel: null, activeProfile: null, availableProfiles: [], session: null, week: null, error: "Not signed in" }),
    get_media_audio: () => ({ media: { hasPlayer: false }, mic: {}, output: { volume: null, sinks: [], sinkCount: 0 } }),
    get_dev_status: () => ({ ports: [], docker: { available: false, error: "Docker is not installed" } }),
  };

  const table = { normal, stress, empty }[scenario] || normal;

  window.webkit = {
    messageHandlers: {
      hud: {
        postMessage(raw) {
          const { id, cmd, args } = JSON.parse(raw);
          if (scenario === "loading") return; // never answers
          setTimeout(() => {
            const fn = table[cmd];
            if (scenario === "error" && fn) window.__hudResolve(id, false, `${cmd} failed`);
            else window.__hudResolve(id, true, fn ? fn(args) : null);
          }, 20);
        },
      },
    },
  };

  // After app.js has started: pick the page / pill / banner asked for.
  window.addEventListener("load", () => {
    setTimeout(() => {
      const raw = q.get("page") || "0";
      const page = /^\d+$/.test(raw) ? Number(raw) : Math.max(0, PAGE_IDS.indexOf(raw === "health" ? "custom-health" : raw));
      if (page) window.dispatchEvent(new KeyboardEvent("keydown", { key: String(page + 1) }));
      const notes = scenario === "empty" ? [] : [
        { category: "slack", appName: "Slack", summary: "Priya in #release", body: "Ship it once CI is green", timestampMs: now - 60000 },
        { category: "chrome", appName: scenario === "stress" ? "Google Chrome Beta Unstable Channel" : "Chrome",
          summary: scenario === "stress" ? `Build failed: ${LONG}` : "Build finished",
          body: scenario === "stress" ? `https://ci.example.com/pipelines/${LONG}/jobs/${LONG}` : "All checks passed", timestampMs: now },
      ];
      const alerts = q.get("alerts"); // 0 | 1 | 50 | long : overrides the default pair
      const sample = (i) => ({
        category: i % 2 ? "chrome" : "slack", appName: i % 2 ? "Chrome" : "Slack",
        summary: `Message ${i + 1} in #team-channel`, body: i % 3 ? "Short preview text" : "", timestampMs: now - i * 60000,
      });
      const longNotes = [
        { category: "slack", appName: "Slack — Acme Corporation International Workspace (EU)",
          summary: "Alexandria Konstantinopoulou-Wellington in #platform-infrastructure-incident-response",
          body: "Heads up: the deploy pipeline is failing again on the integration tests. Can someone from the platform team take a look before the release cut this afternoon? I've attached the logs and a link to the run.",
          timestampMs: now - 30000 },
        { category: "chrome", appName: "Chrome", summary: `Build failed: ${LONG}`,
          body: `https://ci.example.com/pipelines/${LONG}/jobs/${LONG}`, timestampMs: now },
      ];
      if (alerts === "0") notes.length = 0;
      else if (alerts === "1") notes.splice(0, notes.length, sample(0));
      else if (alerts === "50") notes.splice(0, notes.length, ...Array.from({ length: 50 }, (_, i) => sample(49 - i)));
      else if (alerts === "long") notes.splice(0, notes.length, ...longNotes);
      for (const n of notes) window.__hudEmit("hud:notification", n);
      const banner = document.querySelector('[data-action="banner"]');
      if (q.get("banner") !== "1" && banner) banner.click(); // keep them in the list, drop the banner
      if (q.get("pill") === "1") window.__hudEmit("hud:control", "pill");
    }, 100);
  });
})();
