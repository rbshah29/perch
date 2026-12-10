"""Layout settings: which pages show, in what order, what each page shows, and the pill metrics.

Stored as ~/.config/perch/settings.json. The UI owns the schema (it fills in defaults and drops
anything it doesn't know), so this module only reads, size-checks and writes the file atomically.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

SETTINGS_PATH = (
    Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config") / "perch" / "settings.json"
)
MAX_BYTES = 64 * 1024


def load_settings() -> dict:
    """{"settings": dict | None, "error": str | None, "path": str}."""
    out: dict[str, Any] = {"settings": None, "error": None, "path": str(SETTINGS_PATH)}
    try:
        raw = SETTINGS_PATH.read_text(encoding="utf-8")
    except FileNotFoundError:
        return out
    except OSError as exc:
        out["error"] = f"Can't read settings.json: {exc.strerror or exc}"
        return out
    try:
        data = json.loads(raw)
    except json.JSONDecodeError as exc:
        out["error"] = f"settings.json line {exc.lineno}: {exc.msg}"
        return out
    if not isinstance(data, dict):
        out["error"] = "settings.json must be a JSON object"
        return out
    out["settings"] = data
    return out


def save_settings(data: Any) -> dict:
    if not isinstance(data, dict):
        raise ValueError("settings must be an object")
    text = json.dumps(data, indent=2, sort_keys=False) + "\n"
    if len(text.encode("utf-8")) > MAX_BYTES:
        raise ValueError("settings too large")
    SETTINGS_PATH.parent.mkdir(parents=True, exist_ok=True)
    tmp = SETTINGS_PATH.with_suffix(".json.tmp")
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, SETTINGS_PATH)
    return {"settings": data, "error": None, "path": str(SETTINGS_PATH)}
