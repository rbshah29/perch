"""Shortcut definitions: built-in defaults plus ~/.config/corner-hud/shortcuts.json.

One place describes each app: how it looks in the grid (name, icon), how to tell it is running
(process names / command-line fragments), how to find its window (WM class / title), and how
to launch it (.desktop id or command).

Config file format (all keys optional except one of `id`/`name`):

    {
      "shortcuts": [
        "slack",                                   // a built-in, by id
        {"id": "chrome", "name": "Browser"},       // a built-in with overrides
        {"name": "Obsidian", "icon": "notes",      // a new app
         "launch": "obsidian", "process": ["obsidian"], "wm_class": ["obsidian"]}
      ]
    }

`launch` is a command string ("code --new-window") or a list of alternative commands
(["gnome-text-editor", "gedit"]): the first one installed is used. `desktop` is a .desktop id (or list). Missing match rules are derived from the launch
command and name, so most apps need only `name` and `launch`.
"""

from __future__ import annotations

import json
import os
import re
import shlex
import threading
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

CONFIG_PATH = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config") / "corner-hud" / "shortcuts.json"

# Icons the UI draws; anything else falls back to "app".
ICONS = (
    "slack", "chrome", "brave", "terminator", "terminal", "files", "vscode", "android",
    "app", "globe", "mail", "chat", "music", "notes", "code", "calendar",
)

_HOME = str(Path.home())

BUILTINS: Dict[str, dict] = {
    "slack": {
        "name": "Slack",
        "icon": "slack",
        "process": ["slack"],
        "cmdline": ["/slack"],
        "wm_class": ["slack"],
        "title": ["slack"],
        "desktop": ["slack_slack.desktop", "slack.desktop", "com.slack.Slack.desktop"],
        "launch": [["slack"], ["flatpak", "run", "com.slack.Slack"]],
    },
    "chrome": {
        "name": "Chrome",
        "icon": "chrome",
        "process": ["chrome", "chromium", "google-chrome"],
        "cmdline": ["/google/chrome/chrome"],
        "wm_class": ["google-chrome", "chromium", "chrome"],
        "title": ["google chrome", "chromium"],
        "desktop": ["google-chrome.desktop", "chromium_chromium.desktop", "chromium.desktop"],
        "launch": [["google-chrome"], ["google-chrome-stable"], ["chromium"]],
    },
    "brave": {
        "name": "Brave",
        "icon": "brave",
        "process": ["brave"],
        "cmdline": ["/brave-browser/brave"],
        "wm_class": ["brave-browser", "brave"],
        "title": ["brave"],
        "desktop": ["brave-browser.desktop", "brave_brave.desktop", "com.brave.Browser.desktop"],
        "launch": [["brave-browser"], ["brave-browser-stable"], ["brave"]],
    },
    "terminator": {
        "name": "Terminator",
        "icon": "terminator",
        "process": ["terminator"],
        "cmdline": ["/terminator"],
        "wm_class": ["terminator"],
        "title": ["terminator"],
        "desktop": ["terminator.desktop"],
        "launch": [["terminator"]],
    },
    "terminal": {
        "name": "Terminal",
        "icon": "terminal",
        "process": [
            "gnome-terminal-server", "ptyxis", "kitty", "alacritty", "wezterm-gui",
            "tilix", "konsole", "kgx", "ghostty",
        ],
        "cmdline": [],
        "wm_class": [
            "gnome-terminal", "org.gnome.terminal", "ptyxis", "org.gnome.ptyxis",
            "org.gnome.console", "kitty", "alacritty", "wezterm", "tilix", "konsole",
            "kgx", "warp", "ghostty",
        ],
        "title": ["terminal", "bash", "zsh"],
        "desktop": [
            "org.gnome.Terminal.desktop", "org.gnome.Ptyxis.desktop",
            "org.gnome.Console.desktop", "kitty.desktop",
        ],
        "launch": [["gnome-terminal"], ["x-terminal-emulator"], ["ptyxis"], ["kgx"], ["kitty"]],
    },
    "files": {
        "name": "Files",
        "icon": "files",
        "process": ["nautilus", "dolphin", "thunar", "nemo"],
        "cmdline": [],
        "wm_class": ["org.gnome.nautilus", "nautilus", "dolphin", "thunar", "nemo"],
        "title": ["files"],
        "desktop": ["org.gnome.Nautilus.desktop"],
        "launch": [["nautilus"], ["xdg-open", _HOME]],
    },
    "vscode": {
        "name": "VS Code",
        "icon": "vscode",
        "process": ["code"],
        "cmdline": ["/usr/share/code/code", "/snap/code/"],
        "wm_class": ["code", "code-url-handler", "codium"],
        "title": ["visual studio code", "vscodium"],
        "desktop": ["code.desktop", "code_code.desktop"],
        "launch": [["code"]],
    },
    "android-studio": {
        "name": "Android Studio",
        "icon": "android",
        "process": [],
        "cmdline": ["android-studio", "jetbrains-studio"],
        "wm_class": ["jetbrains-studio", "android-studio"],
        "title": ["android studio"],
        "desktop": [
            "jetbrains-studio.desktop", "android-studio.desktop",
            "android-studio_android-studio.desktop",
        ],
        "launch": [
            ["android-studio"],
            ["/opt/android-studio/bin/studio"],
            ["/opt/android-studio/bin/studio.sh"],
            ["/usr/local/android-studio/bin/studio.sh"],
            ["/snap/bin/android-studio"],
            [f"{_HOME}/android-studio/bin/studio.sh"],
            [f"{_HOME}/Applications/android-studio/bin/studio.sh"],
        ],
    },
}

DEFAULT_ORDER = ["slack", "chrome", "brave", "terminator", "terminal", "files", "vscode", "android-studio"]

MAX_SHORTCUTS = 17  # plus the status cell = 6 rows of 3


# ---------- Normalisation ----------


def _slug(text: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-") or "app"


def _str_list(val: Any) -> List[str]:
    if val is None:
        return []
    if isinstance(val, str):
        return [val]
    if isinstance(val, list):
        return [str(v) for v in val if isinstance(v, (str, int, float)) and str(v)]
    return []


def _launch_list(val: Any) -> List[List[str]]:
    """'cmd --flag' -> one command; ['cmd-a', 'cmd-b --flag'] -> alternatives (first found wins);
    [['cmd', '--flag'], ...] -> alternatives given as argv lists (what the built-ins use)."""
    if val is None:
        return []
    if isinstance(val, str):
        return [shlex.split(val)] if val.strip() else []
    if isinstance(val, list):
        out: List[List[str]] = []
        for v in val:
            if isinstance(v, str) and v.strip():
                out.append(shlex.split(v))
            elif isinstance(v, list) and v and all(isinstance(x, str) for x in v):
                out.append(list(v))
        return out
    return []


def _normalise(entry: Any) -> Tuple[Optional[dict], Optional[str]]:
    """Returns (spec, error)."""
    if isinstance(entry, str):
        base = BUILTINS.get(entry)
        if base is None:
            return None, f"Unknown built-in '{entry}'"
        return {"id": entry, **base}, None
    if not isinstance(entry, dict):
        return None, "Each shortcut must be a name or an object"

    sid = str(entry.get("id") or "").strip() or _slug(str(entry.get("name") or ""))
    if not entry.get("id") and not entry.get("name"):
        return None, "Shortcut needs an 'id' or a 'name'"
    base = dict(BUILTINS.get(sid, {}))

    spec = {
        "id": sid,
        "name": str(entry.get("name") or base.get("name") or sid),
        "icon": str(entry.get("icon") or base.get("icon") or "app"),
        "process": _str_list(entry["process"]) if "process" in entry else base.get("process", []),
        "cmdline": _str_list(entry["cmdline"]) if "cmdline" in entry else base.get("cmdline", []),
        "wm_class": _str_list(entry["wm_class"]) if "wm_class" in entry else base.get("wm_class", []),
        "title": _str_list(entry["title"]) if "title" in entry else base.get("title", []),
        "desktop": _str_list(entry["desktop"]) if "desktop" in entry else base.get("desktop", []),
        "launch": _launch_list(entry["launch"]) if "launch" in entry else base.get("launch", []),
    }
    if spec["icon"] not in ICONS:
        spec["icon"] = "app"

    # Derive whatever the user left out from the launch command and the name.
    exe_names = [os.path.basename(cmd[0]) for cmd in spec["launch"] if cmd]
    if not spec["process"] and not spec["cmdline"]:
        spec["process"] = exe_names
    if not spec["wm_class"]:
        spec["wm_class"] = [n.lower() for n in exe_names] or [sid]
    if not spec["title"]:
        spec["title"] = [spec["name"].lower()]
    if not spec["launch"] and not spec["desktop"]:
        return None, f"'{spec['name']}' needs 'launch' or 'desktop'"
    return spec, None


# ---------- Loading (re-read when the file changes) ----------

_lock = threading.Lock()
_loaded_mtime: Optional[float] = -1.0
_specs: List[dict] = []
_error: Optional[str] = None


def _defaults() -> List[dict]:
    return [{"id": sid, **BUILTINS[sid]} for sid in DEFAULT_ORDER]


def _load() -> None:
    global _loaded_mtime, _specs, _error
    try:
        mtime: Optional[float] = CONFIG_PATH.stat().st_mtime
    except OSError:
        mtime = None
    if mtime == _loaded_mtime:
        return
    _loaded_mtime = mtime

    if mtime is None:
        _specs, _error = _defaults(), None
        return
    try:
        data = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        _specs, _error = _defaults(), f"shortcuts.json: {exc}"
        return

    entries = data.get("shortcuts") if isinstance(data, dict) else data
    if not isinstance(entries, list):
        _specs, _error = _defaults(), "shortcuts.json: expected a 'shortcuts' list"
        return

    specs: List[dict] = []
    errors: List[str] = []
    seen = set()
    for entry in entries:
        spec, err = _normalise(entry)
        if err:
            errors.append(err)
        elif spec["id"] in seen:
            errors.append(f"Duplicate id '{spec['id']}'")
        else:
            seen.add(spec["id"])
            specs.append(spec)
    if len(specs) > MAX_SHORTCUTS:
        errors.append(f"Only the first {MAX_SHORTCUTS} shortcuts are shown")
        specs = specs[:MAX_SHORTCUTS]
    _specs = specs or _defaults()
    _error = "; ".join(errors) or None


def get_specs() -> List[dict]:
    with _lock:
        _load()
        return list(_specs)


def get_spec(app_id: str) -> Optional[dict]:
    return next((s for s in get_specs() if s["id"] == app_id), None)


def get_shortcuts_for_ui() -> dict:
    """What the grid needs: id, name, icon (+ a config error to surface, if any)."""
    specs = get_specs()
    with _lock:
        err = _error
    return {
        "shortcuts": [{"id": s["id"], "name": s["name"], "icon": s["icon"]} for s in specs],
        "error": err,
        "configPath": str(CONFIG_PATH),
    }


def write_default_config() -> int:
    """`corner-hud --init-shortcuts`: write an editable starting file (never overwrites)."""
    if CONFIG_PATH.exists():
        print(f"{CONFIG_PATH} already exists; edit it directly.")
        return 1
    CONFIG_PATH.parent.mkdir(parents=True, exist_ok=True)
    example = {
        "shortcuts": DEFAULT_ORDER
        + [
            {
                "name": "Example: Obsidian",
                "icon": "notes",
                "launch": "obsidian",
                "process": ["obsidian"],
                "wm_class": ["obsidian"],
            }
        ]
    }
    CONFIG_PATH.write_text(json.dumps(example, indent=2) + "\n", encoding="utf-8")
    print(f"Wrote {CONFIG_PATH}")
    print("Edit the list (remove the example), save, and the HUD picks it up within seconds.")
    print("Icons: " + ", ".join(ICONS))
    return 0


# ---------- Running-app detection ----------


def detect_running(specs: Optional[List[dict]] = None) -> Dict[str, bool]:
    specs = specs if specs is not None else get_specs()
    running = {s["id"]: False for s in specs}
    # comm is truncated to 15 chars by the kernel; compare on that length.
    by_comm = [(s["id"], {p[:15].lower() for p in s["process"]}, [c.lower() for c in s["cmdline"]]) for s in specs]
    try:
        pids = os.listdir("/proc")
    except OSError:
        return running

    for name in pids:
        if not name.isdigit():
            continue
        try:
            with open(f"/proc/{name}/comm", "r", encoding="utf-8", errors="ignore") as f:
                comm = f.read().strip().lower()
        except OSError:
            continue
        cmdline: Optional[str] = None
        for sid, comms, fragments in by_comm:
            if running[sid]:
                continue
            if comm in comms:
                running[sid] = True
                continue
            if fragments:
                if cmdline is None:  # read lazily: most processes match on comm or nothing
                    try:
                        with open(f"/proc/{name}/cmdline", "r", encoding="utf-8", errors="ignore") as f:
                            cmdline = f.read().lower()
                    except OSError:
                        cmdline = ""
                if any(frag in cmdline for frag in fragments):
                    running[sid] = True
        if all(running.values()):
            break
    return running
