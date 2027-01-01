// Settings window: edits ~/.config/perch/settings.json through the Python bridge. Every change
// is saved right away (text fields after a short pause) and Python pushes it to the HUD.
(() => {
  "use strict";

  const { invoke, icon, escapeHtml, PAGE_DEFS, PILL_METRICS, MAX_PILL, DEFAULT_MONITOR_CONFIG, DOCK_PRESETS, normalizeSettings, pageTitle, newCustomId, setupTooltips } =
    window.Perch;

  const state = {
    settings: normalizeSettings(null),
    catalog: { monitors: [], unavailable: [] },
    detected: {},
    expanded: null, // page id whose contents are open
    target: null, // custom page that "Add" puts monitors on
    query: "",
    loaded: false,
    ghost: localStorage.getItem("hud.ghost") !== "false",
    dockIdx: null, // just picked here, before the widget reports back
    testSlack: true,
  };

  const $ = (id) => document.getElementById(id);
  const monitorById = (id) => state.catalog.monitors.find((m) => m.id === id);
  const customPages = () => state.settings.pages.filter((p) => p.custom);
  const pageOf = (monitorId) => customPages().find((p) => p.widgets.includes(monitorId));

  // ---------- Shared with the HUD (same localStorage) ----------

  function applyHeat() {
    if (localStorage.getItem("hud.heat") === "hot") document.documentElement.dataset.heat = "hot";
    else delete document.documentElement.dataset.heat;
  }

  window.addEventListener("storage", (e) => {
    if (e.key === "hud.heat") applyHeat();
    else if (e.key === "hud.dock" || e.key === "hud.ghost") {
      state.dockIdx = null;
      state.ghost = localStorage.getItem("hud.ghost") !== "false";
      keepFocus(renderBehavior);
    }
  });

  function savedDock() {
    try {
      return JSON.parse(localStorage.getItem("hud.dock")) || DOCK_PRESETS[0].pos;
    } catch {
      return DOCK_PRESETS[0].pos;
    }
  }

  // The spot the widget is docked at, or -1 when it was dragged somewhere in between.
  function dockIndex() {
    const d = savedDock();
    const near = (a, b) => Math.abs(a - b) <= 0.03;
    return DOCK_PRESETS.findIndex(({ pos }) => near(pos.xRatio, d.xRatio) && near(pos.yRatio, d.yRatio));
  }

  function renderBehavior() {
    const ghost = state.ghost;
    const at = state.dockIdx === null ? dockIndex() : state.dockIdx;
    const row = (id, label, help, control) =>
      `<div class="cat-item"><div class="cat-text"><b id="${id}">${label}</b><span>${help}</span></div><div class="cat-state">${control}</div></div>`;
    $("behavior").innerHTML = [
      row("b-ghost", "Ghost mode", "After 12 seconds idle, shrink to the small bar and turn slightly see-through. Hover it to open again.",
        `<button class="switch" role="switch" aria-checked="${ghost}" aria-labelledby="b-ghost" data-act="ghost" data-key="ghost"></button>`),
      row("b-dock", "Position", "You can also drag the widget by its header; it snaps to the nearest edge.",
        `<select data-act="dock" data-key="dock" aria-labelledby="b-dock">${at < 0 ? `<option value="" selected>Custom</option>` : ""}${DOCK_PRESETS
          .map((p, i) => `<option value="${i}" ${i === at ? "selected" : ""}>${p.label}</option>`)
          .join("")}</select>`),
      row("b-test", "Test notification", "Send a sample alert to check how it looks.",
        `<button class="ctl sm" data-act="test" data-key="test">Send test</button>`),
    ].join("");
  }

  // ---------- Saving ----------

  let saveTimer = null;
  function setStatus(text, isError = false) {
    const el = $("status");
    el.textContent = text;
    el.classList.toggle("is-error", isError);
  }

  function save(delay = 0) {
    window.clearTimeout(saveTimer);
    setStatus("Saving…");
    saveTimer = window.setTimeout(async () => {
      try {
        const res = await invoke("save_settings", { settings: state.settings });
        if (res && res.path) $("path").textContent = `Saved to ${res.path.replace(/^\/home\/[^/]+/, "~")}`;
        setStatus("Saved");
      } catch (err) {
        setStatus(`Couldn't save: ${err.message}`, true);
      }
    }, delay);
  }

  function update(next, { rerender = true, delay = 0 } = {}) {
    state.settings = normalizeSettings(next, state.detected);
    if (state.target && !customPages().some((p) => p.id === state.target)) state.target = null;
    if (!state.target && customPages().length) state.target = customPages()[0].id;
    save(delay);
    if (rerender) renderAll();
  }

  // ---------- Rendering (keeps keyboard focus on the same control) ----------

  function keepFocus(fn) {
    const active = document.activeElement;
    const key = active && active.dataset ? active.dataset.key : null;
    fn();
    if (!key) return;
    const next = document.querySelector(`[data-key="${CSS.escape(key)}"]`);
    if (next && !next.disabled) next.focus({ preventScroll: true });
  }

  function renderAll() {
    keepFocus(() => {
      renderPages();
      renderCatalog();
      renderPill();
    });
  }

  function itemCount(p) {
    if (p.custom) return `${p.widgets.length} monitor${p.widgets.length === 1 ? "" : "s"}`;
    const items = PAGE_DEFS[p.id].items;
    const on = items.filter(([k]) => state.settings.items[p.id][k] !== false).length;
    return on === items.length ? "everything shown" : `${on} of ${items.length} shown`;
  }

  function renderPages() {
    const pages = state.settings.pages;
    const onCount = pages.filter((p) => p.on).length;
    $("pages").innerHTML = pages
      .map((p, i) => {
        const title = pageTitle(p);
        const def = PAGE_DEFS[p.id];
        const missing = def && def.detect && state.detected[def.detect] === false;
        const open = state.expanded === p.id;
        const lastOn = p.on && onCount === 1;
        const titleHtml = p.custom
          ? `<input type="text" value="${escapeHtml(title)}" maxlength="24" data-act="rename" data-id="${p.id}" data-key="rename:${p.id}" aria-label="Page name" />`
          : `<b>${escapeHtml(title)}</b>`;
        return `
          <li class="sp ${p.on ? "" : "is-off"}">
            <div class="sp-row">
              <button class="switch" role="switch" aria-checked="${p.on}" data-act="toggle" data-id="${p.id}" data-key="toggle:${p.id}"
                aria-label="Show ${escapeHtml(title)}" data-tip="${lastOn ? "At least one page stays on" : p.on ? "Hide this page" : "Show this page"}" ${lastOn ? "disabled" : ""}></button>
              <div class="sp-title">${titleHtml}</div>
              <span class="sp-meta ${missing ? "warn" : ""}">${missing ? "not installed" : itemCount(p)}</span>
              <div class="sp-actions">
                <button class="ctl sm sp-expand" data-act="expand" data-id="${p.id}" data-key="expand:${p.id}" aria-expanded="${open}">
                  ${p.custom ? "Monitors" : "Contents"}${icon(open ? "chevUp" : "chevDown")}
                </button>
                <button class="icon-btn" data-act="move" data-dir="-1" data-id="${p.id}" data-key="up:${p.id}" aria-label="Move ${escapeHtml(title)} up" data-tip="Move up" ${i === 0 ? "disabled" : ""}>${icon("arrowUp")}</button>
                <button class="icon-btn" data-act="move" data-dir="1" data-id="${p.id}" data-key="down:${p.id}" aria-label="Move ${escapeHtml(title)} down" data-tip="Move down" ${i === pages.length - 1 ? "disabled" : ""}>${icon("arrowDown")}</button>
                ${
                  p.custom
                    ? `<button class="icon-btn close-btn" data-act="delete" data-id="${p.id}" data-key="delete:${p.id}" aria-label="Delete ${escapeHtml(title)}" data-tip="Delete page">${icon("trash")}</button>`
                    : ""
                }
              </div>
            </div>
            ${open ? `<div class="sp-body">${p.custom ? customBody(p) : builtinBody(p)}</div>` : ""}
          </li>`;
      })
      .join("");
  }

  function builtinBody(p) {
    return `<div class="chips" role="group" aria-label="What ${escapeHtml(pageTitle(p))} shows">${PAGE_DEFS[p.id].items
      .map(([key, label]) => {
        const on = state.settings.items[p.id][key] !== false;
        return `<button class="ctl sm ${on ? "on" : ""}" data-act="item" data-id="${p.id}" data-item="${key}" data-key="item:${p.id}:${key}" aria-pressed="${on}">${on ? icon("check") : ""}${escapeHtml(label)}</button>`;
      })
      .join("")}</div>`;
  }

  function customBody(p) {
    const rows = p.widgets
      .map((w, i) => {
        const m = monitorById(w);
        const title = m ? m.title : w;
        return `
          <li class="sp-widget">
            <span>${escapeHtml(title)}${m ? `<small>${escapeHtml(m.group)}</small>` : ""}</span>
            <button class="icon-btn" data-act="wmove" data-dir="-1" data-id="${p.id}" data-w="${w}" data-key="wup:${w}" aria-label="Move ${escapeHtml(title)} up" data-tip="Move up" ${i === 0 ? "disabled" : ""}>${icon("arrowUp")}</button>
            <button class="icon-btn" data-act="wmove" data-dir="1" data-id="${p.id}" data-w="${w}" data-key="wdown:${w}" aria-label="Move ${escapeHtml(title)} down" data-tip="Move down" ${i === p.widgets.length - 1 ? "disabled" : ""}>${icon("arrowDown")}</button>
            <button class="icon-btn close-btn" data-act="wremove" data-id="${p.id}" data-w="${w}" data-key="wrm:${w}" aria-label="Remove ${escapeHtml(title)}" data-tip="Remove from this page">${icon("close")}</button>
          </li>`;
      })
      .join("");
    return `
      ${rows ? `<ol class="sp-widgets">${rows}</ol>` : `<p class="sp-hint">No monitors yet.</p>`}
      <div><button class="ctl sm" data-act="add-here" data-id="${p.id}" data-key="addhere:${p.id}">${icon("plus")}Add monitors</button></div>`;
  }

  function renderCatalog() {
    const customs = customPages();
    const target = customs.find((p) => p.id === state.target);
    $("cat-target").innerHTML = customs.length
      ? `Add to <select id="target-select" data-key="target">${customs
          .map((p) => `<option value="${p.id}" ${p.id === state.target ? "selected" : ""}>${escapeHtml(p.title)}</option>`)
          .join("")}</select>`
      : `<span>Adding a monitor creates a page for it</span>`;

    const q = state.query.trim().toLowerCase();
    const groups = new Map();
    for (const m of state.catalog.monitors) {
      if (q && !`${m.title} ${m.desc} ${m.group}`.toLowerCase().includes(q)) continue;
      if (!groups.has(m.group)) groups.set(m.group, []);
      groups.get(m.group).push(m);
    }

    const itemHtml = (m) => {
      const home = pageOf(m.id);
      let ctl;
      if (home && target && home.id === target.id) {
        ctl = `<button class="ctl sm on" data-act="cat-remove" data-w="${m.id}" data-key="cat:${m.id}" data-tip="Remove from ${escapeHtml(home.title)}" aria-label="Added to ${escapeHtml(home.title)}: remove">${icon("check")}Added</button>`;
      } else if (home) {
        ctl = `<span class="label">On ${escapeHtml(home.title)}</span>${
          target ? `<button class="ctl sm" data-act="cat-add" data-w="${m.id}" data-key="cat:${m.id}" data-tip="Move to ${escapeHtml(target.title)}">Move here</button>` : ""
        }`;
      } else {
        ctl = `<button class="ctl sm" data-act="cat-add" data-w="${m.id}" data-key="cat:${m.id}" data-tip="Add to ${escapeHtml(target ? target.title : "a new page")}">${icon("plus")}Add</button>`;
      }
      return `
        <div class="cat-item">
          <div class="cat-text"><b>${escapeHtml(m.title)}</b><span>${escapeHtml(m.desc)}</span></div>
          <div class="cat-state">${ctl}</div>
        </div>`;
    };

    let html = [...groups.entries()]
      .map(([g, items]) => `<div class="cat-group"><h3>${escapeHtml(g)}</h3><div class="sw-card">${items.map(itemHtml).join("")}</div></div>`)
      .join("");
    if (!html) html = state.loaded ? `<p class="cat-empty">No monitors match "${escapeHtml(state.query)}".</p>` : `<p class="cat-empty">Loading…</p>`;
    if (!q && state.catalog.unavailable.length) {
      html += `
        <div class="cat-group"><h3>Not included</h3>
          <ul class="sw-card cat-missing">${state.catalog.unavailable
            .map((u) => `<li><b>${escapeHtml(u.title)}</b>: ${escapeHtml(u.why)}</li>`)
            .join("")}</ul>
        </div>`;
    }
    $("catalog").innerHTML = html;
  }

  function renderPill() {
    const pill = state.settings.pill;
    $("pill").innerHTML = Object.entries(PILL_METRICS)
      .map(([key, label]) => {
        const on = pill.includes(key);
        const full = !on && pill.length >= MAX_PILL;
        return `<button class="ctl sm ${on ? "on" : ""}" data-act="pill" data-m="${key}" data-key="pill:${key}" aria-pressed="${on}" ${full ? "disabled" : ""}
          data-tip="${full ? `Up to ${MAX_PILL}: turn one off first` : ""}">${on ? icon("check") : ""}${label}</button>`;
      })
      .join("");
  }

  // Text options are rendered once (re-rendering would fight the cursor) and parsed on input.
  const OPTIONS = [
    ["ping", "Latency targets", "host or host:port, up to 4", "1.1.1.1:443"],
    ["endpoints", "Health-check URLs", "http:// or https://, up to 6", "http://localhost:3000/health"],
    ["certs", "Certificate hosts", "host or host:port, up to 6", "github.com"],
    ["commands", "Commands", "Label = command, up to 4. They run every 30 s as you.", "Queue depth = redis-cli llen jobs"],
  ];

  function optionText(key) {
    const v = state.settings.monitor[key];
    return key === "commands" ? v.map((c) => `${c.label} = ${c.cmd}`).join("\n") : v.join("\n");
  }

  const HOSTISH = /^[^\s:/]+(:\d{1,5})?$/;
  const OPTION_OK = { ping: (l) => HOSTISH.test(l), certs: (l) => HOSTISH.test(l), endpoints: (l) => /^https?:\/\/\S+$/.test(l) };
  const OPTION_MAX = { ping: 4, certs: 6, endpoints: 6, commands: 4 };

  function parseOption(key, text) {
    const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
    if (key !== "commands") return lines.filter(OPTION_OK[key]);
    return lines.map((l) => {
      const i = l.indexOf("=");
      return i > 0 ? { label: l.slice(0, i).trim(), cmd: l.slice(i + 1).trim() } : { label: l.split(" ")[0], cmd: l };
    });
  }

  function renderOptions() {
    $("options").innerHTML = OPTIONS.map(
      ([key, label, help, example]) => `
        <label class="opt ${key === "commands" ? "is-wide" : ""}">
          <b>${label}</b>
          <textarea data-opt="${key}" spellcheck="false" placeholder="${escapeHtml(example)}">${escapeHtml(optionText(key))}</textarea>
          <small data-help="${key}" data-text="${escapeHtml(help)}">${help}</small>
        </label>`
    ).join("");
  }

  // ---------- Actions ----------

  const withPages = (fn) => {
    const pages = state.settings.pages.map((p) => (p.custom ? { ...p, widgets: [...p.widgets] } : { ...p }));
    fn(pages);
    update({ ...state.settings, pages });
  };

  function addMonitor(w) {
    withPages((pages) => {
      let target = pages.find((p) => p.id === state.target && p.custom);
      if (!target) {
        target = { id: newCustomId(pages), custom: true, on: true, title: "Monitors", widgets: [] };
        pages.push(target);
        state.target = target.id;
      }
      for (const p of pages) if (p.custom) p.widgets = p.widgets.filter((x) => x !== w);
      target.widgets.push(w);
    });
  }

  let resetArmed = null;
  const ACTIONS = {
    toggle: (el) => withPages((pages) => {
      const p = pages.find((x) => x.id === el.dataset.id);
      p.on = !p.on;
    }),
    expand: (el) => {
      state.expanded = state.expanded === el.dataset.id ? null : el.dataset.id;
      renderAll();
    },
    move: (el) => withPages((pages) => {
      const i = pages.findIndex((x) => x.id === el.dataset.id);
      const j = i + Number(el.dataset.dir);
      if (j >= 0 && j < pages.length) [pages[i], pages[j]] = [pages[j], pages[i]];
    }),
    delete: (el) => withPages((pages) => {
      const i = pages.findIndex((x) => x.id === el.dataset.id);
      pages.splice(i, 1);
      if (!pages.some((p) => p.on)) pages[0].on = true;
    }),
    item: (el) => {
      const { id, item } = el.dataset;
      const items = { ...state.settings.items, [id]: { ...state.settings.items[id], [item]: state.settings.items[id][item] === false } };
      update({ ...state.settings, items });
    },
    wmove: (el) => withPages((pages) => {
      const p = pages.find((x) => x.id === el.dataset.id);
      const i = p.widgets.indexOf(el.dataset.w);
      const j = i + Number(el.dataset.dir);
      if (j >= 0 && j < p.widgets.length) [p.widgets[i], p.widgets[j]] = [p.widgets[j], p.widgets[i]];
    }),
    wremove: (el) => withPages((pages) => {
      const p = pages.find((x) => x.id === el.dataset.id);
      p.widgets = p.widgets.filter((x) => x !== el.dataset.w);
    }),
    "add-here": (el) => {
      state.target = el.dataset.id;
      renderCatalog();
      $("monitors-section").scrollIntoView({ behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
      $("cat-search").focus({ preventScroll: true });
    },
    "cat-add": (el) => addMonitor(el.dataset.w),
    "cat-remove": (el) => withPages((pages) => {
      for (const p of pages) if (p.custom) p.widgets = p.widgets.filter((x) => x !== el.dataset.w);
    }),
    "new-page": () => {
      const id = newCustomId(state.settings.pages);
      state.target = id;
      state.expanded = id;
      withPages((pages) => pages.push({ id, custom: true, on: true, title: "New page", widgets: [] }));
      const input = document.querySelector(`[data-key="rename:${id}"]`);
      if (input) {
        input.focus();
        input.select();
      }
    },
    pill: (el) => {
      const m = el.dataset.m;
      const cur = state.settings.pill;
      update({ ...state.settings, pill: cur.includes(m) ? cur.filter((x) => x !== m) : [...cur, m] });
    },
    reset: (el) => {
      // Two-step instead of a confirm() dialog.
      if (!resetArmed) {
        el.classList.add("is-armed");
        el.textContent = "Click again to reset everything";
        resetArmed = window.setTimeout(() => {
          resetArmed = null;
          el.classList.remove("is-armed");
          el.textContent = "Reset to defaults";
        }, 3500);
        return;
      }
      window.clearTimeout(resetArmed);
      resetArmed = null;
      el.classList.remove("is-armed");
      el.textContent = "Reset to defaults";
      state.expanded = null;
      state.target = null;
      update({ monitor: DEFAULT_MONITOR_CONFIG });
      renderOptions();
    },
    ghost: () => {
      state.ghost = !state.ghost;
      keepFocus(renderBehavior);
      invoke("set_ghost", { on: state.ghost }).catch((err) => setStatus(err.message, true));
    },
    test: () => {
      invoke("trigger_test_notification", { appKind: state.testSlack ? "slack" : "chrome" }).catch((err) => setStatus(err.message, true));
      state.testSlack = !state.testSlack;
    },
    close: () => invoke("close_window").catch(() => window.close()),
  };

  document.addEventListener("click", (e) => {
    const el = e.target.closest("[data-act]");
    if (!el || el.disabled || el.tagName === "INPUT" || el.tagName === "SELECT") return;
    const fn = ACTIONS[el.dataset.act];
    if (fn) fn(el);
  });

  document.addEventListener("input", (e) => {
    const el = e.target;
    if (el.dataset.act === "rename") {
      const pages = state.settings.pages.map((p) => (p.id === el.dataset.id ? { ...p, title: el.value || "Untitled" } : p));
      update({ ...state.settings, pages }, { rerender: false, delay: 400 });
      renderCatalog(); // the "Add to" list and "On …" labels use the name
    } else if (el.dataset.opt) {
      const key = el.dataset.opt;
      const parsed = parseOption(key, el.value);
      const given = el.value.split("\n").filter((l) => l.trim()).length;
      const ignored = given - Math.min(parsed.length, OPTION_MAX[key]);
      const help = document.querySelector(`[data-help="${key}"]`);
      help.textContent = ignored > 0 ? `${help.dataset.text} · ${ignored} line${ignored === 1 ? "" : "s"} ignored` : help.dataset.text;
      help.classList.toggle("warn", ignored > 0);
      const monitor = { ...state.settings.monitor, [key]: parsed };
      update({ ...state.settings, monitor }, { rerender: false, delay: 600 });
    } else if (el.id === "cat-search") {
      state.query = el.value;
      keepFocus(renderCatalog);
    }
  });

  document.addEventListener("change", (e) => {
    if (e.target.dataset.act === "dock") {
      if (e.target.value === "") return;
      state.dockIdx = Number(e.target.value);
      invoke("dock_window", DOCK_PRESETS[state.dockIdx].pos).catch((err) => setStatus(err.message, true));
      keepFocus(renderBehavior);
    } else if (e.target.id === "target-select") {
      state.target = e.target.value;
      keepFocus(renderCatalog);
    } else if (e.target.dataset.act === "rename") {
      renderPages(); // tidy an emptied name back to "Untitled"
    }
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !e.target.closest("textarea, input")) ACTIONS.close();
  });

  // ---------- Start ----------

  async function init() {
    applyHeat();
    setupTooltips();
    renderBehavior();
    renderAll();
    const [res, catalog, detected] = await Promise.all([
      invoke("get_settings").catch((err) => ({ error: err.message })),
      invoke("get_monitor_catalog").catch(() => null),
      invoke("detect_ai_tools").catch(() => ({})),
    ]);
    state.detected = detected || {};
    if (catalog) state.catalog = catalog;
    state.settings = normalizeSettings(res && res.settings, state.detected);
    if (res && res.path) $("path").textContent = `Saved to ${res.path.replace(/^\/home\/[^/]+/, "~")}`;
    if (res && res.error) setStatus(`${res.error}: fix the file or reset`, true);
    state.target = customPages().length ? customPages()[0].id : null;
    state.loaded = true;
    renderAll();
    renderOptions();
  }

  init();
})();
