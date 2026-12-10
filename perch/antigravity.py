"""Google Antigravity activity, from the Antigravity CLI's local files (no network, no credentials).

Antigravity keeps no quota on disk (it asks Google live, with the login held in the system
keyring), so this reports what is local: whether it is running, prompts sent per day from
`~/.gemini/antigravity-cli/history.jsonl`, the last project, and the conversation count.

history.jsonl lines look like:
    {"display": "explain this", "timestamp": 1794272570413, "workspace": "/home/me/code/app"}
    {"display": "/usage", "timestamp": 1794272486125, "workspace": "/home/me", "type": "slash_command"}
"""

from __future__ import annotations

import json
import os
import shutil
import threading
import time
from datetime import datetime, timedelta
from pathlib import Path
from typing import Optional

CACHE_TTL_SECS = 15.0
TAIL_BYTES = 1024 * 1024
DAYS = 7

_lock = threading.Lock()
_cache: dict = {"at": 0.0, "data": None}


def cli_dir() -> Path:
    return Path.home() / ".gemini" / "antigravity-cli"


def _binary() -> Optional[str]:
    found = shutil.which("agy") or shutil.which("antigravity")
    if found:
        return found
    local = Path.home() / ".local" / "bin" / "agy"
    return str(local) if local.is_file() else None


def is_installed() -> bool:
    return cli_dir().is_dir() or _binary() is not None or (Path.home() / ".config" / "Antigravity").is_dir()


def _is_running() -> bool:
    try:
        pids = [p for p in os.listdir("/proc") if p.isdigit()]
    except OSError:
        return False
    for pid in pids:
        try:
            with open(f"/proc/{pid}/comm", "r", encoding="utf-8", errors="ignore") as fh:
                comm = fh.read().strip().lower()
        except OSError:
            continue
        if comm in ("agy", "antigravity"):
            return True
    return False


def _read_history(path: Path) -> list:
    try:
        with open(path, "rb") as fh:
            fh.seek(0, os.SEEK_END)
            size = fh.tell()
            fh.seek(max(0, size - TAIL_BYTES))
            chunk = fh.read().decode("utf-8", errors="ignore")
    except OSError:
        return []
    lines = chunk.splitlines()
    if size > TAIL_BYTES and lines:
        lines = lines[1:]
    out = []
    for line in lines:
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            continue
        if isinstance(obj, dict) and isinstance(obj.get("timestamp"), (int, float)):
            out.append(obj)
    return out


def _scan() -> dict:
    installed = is_installed()
    data = {
        "installed": installed,
        "running": False,
        "status": "not_installed",
        "promptsToday": 0,
        "promptsWeek": 0,
        "daily": [0] * DAYS,  # oldest first, last entry is today
        "dayLabels": [],
        "lastUsedMs": None,
        "lastProject": None,
        "conversations": 0,
        "error": None,
    }
    if not installed:
        data["error"] = "Antigravity not found"
        return data

    data["running"] = _is_running()
    today = datetime.now().replace(hour=0, minute=0, second=0, microsecond=0)
    starts = [today - timedelta(days=DAYS - 1 - i) for i in range(DAYS)]
    data["dayLabels"] = [d.strftime("%a")[:2] for d in starts]
    first_ms = starts[0].timestamp() * 1000
    today_ms = today.timestamp() * 1000

    entries = _read_history(cli_dir() / "history.jsonl")
    for e in entries:
        ts = float(e["timestamp"])
        if data["lastUsedMs"] is None or ts > data["lastUsedMs"]:
            data["lastUsedMs"] = int(ts)
            ws = e.get("workspace")
            data["lastProject"] = Path(ws).name or ws if isinstance(ws, str) and ws else None
        if e.get("type") == "slash_command" or ts < first_ms:
            continue
        idx = int((ts - first_ms) // 86_400_000)
        if 0 <= idx < DAYS:
            data["daily"][idx] += 1
            data["promptsWeek"] += 1
            if ts >= today_ms:
                data["promptsToday"] += 1

    try:
        data["conversations"] = sum(1 for f in (cli_dir() / "conversations").iterdir() if f.suffix == ".db")
    except OSError:
        pass

    data["status"] = "ok" if entries else "no_data"
    if not entries:
        data["error"] = "No Antigravity CLI history yet"
    return data


def scan_antigravity(force: bool = False) -> dict:
    now = time.time()
    with _lock:
        if not force and _cache["data"] is not None and now - _cache["at"] < CACHE_TTL_SECS:
            return _cache["data"]
    data = _scan()
    with _lock:
        _cache["at"] = now
        _cache["data"] = data
    return data
