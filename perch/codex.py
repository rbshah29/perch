"""OpenAI Codex CLI rate limits, read from Codex's own session logs (no network, no credentials).

Every Codex turn appends a `token_count` event to `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl`
carrying the account's current rate limits:

    {"timestamp": "...", "type": "event_msg",
     "payload": {"type": "token_count", "info": {...},
                 "rate_limits": {"primary":   {"used_percent": 12.0, "window_minutes": 300,
                                               "resets_at": 1765400000},
                                 "secondary": {"used_percent": 3.0, "window_minutes": 10080,
                                               "resets_in_seconds": 432000}}}}

Older builds give `resets_in_seconds` (relative to the event) instead of `resets_at` (epoch secs).
The numbers are as of the last Codex turn; a window whose reset time has passed is reported as 0%.
"""

from __future__ import annotations

import json
import os
import shutil
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional, Tuple

from .claude import _format_reset_label, _parse_iso_utc

CACHE_TTL_SECS = 20.0
TAIL_BYTES = 512 * 1024

_lock = threading.Lock()
_cache: dict = {"at": 0.0, "data": None}


def codex_home() -> Path:
    env = os.environ.get("CODEX_HOME")
    return Path(env).expanduser() if env else Path.home() / ".codex"


def is_installed() -> bool:
    return bool(shutil.which("codex")) or codex_home().is_dir()


def _newest_rollout(sessions: Path) -> Optional[Path]:
    """Newest rollout file. Sessions are filed by date, so walk the newest day folders first."""

    def sorted_dirs(p: Path):
        try:
            return sorted((d for d in p.iterdir() if d.is_dir()), key=lambda d: d.name, reverse=True)
        except OSError:
            return []

    best: Optional[Tuple[float, Path]] = None
    days_checked = 0
    for year in sorted_dirs(sessions):
        for month in sorted_dirs(year):
            for day in sorted_dirs(month):
                try:
                    files = [f for f in day.iterdir() if f.name.startswith("rollout-") and f.suffix == ".jsonl"]
                except OSError:
                    continue
                for f in files:
                    try:
                        mt = f.stat().st_mtime
                    except OSError:
                        continue
                    if best is None or mt > best[0]:
                        best = (mt, f)
                days_checked += 1
                # A session started on an earlier day can still be the newest one written to,
                # so look back a few days once something is found.
                if best is not None and days_checked >= 3:
                    return best[1]
    if best is None:
        # Flat layouts (older builds): rollout files directly under sessions/.
        try:
            for f in sessions.glob("rollout-*.jsonl"):
                mt = f.stat().st_mtime
                if best is None or mt > best[0]:
                    best = (mt, f)
        except OSError:
            pass
    return best[1] if best else None


def _read_tail_lines(path: Path) -> list:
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
        lines = lines[1:]  # first line is probably cut in half
    return lines


def _window_label(minutes: Optional[float]) -> str:
    if not minutes:
        return "Limit"
    m = int(minutes)
    if m == 300:
        return "5-hour"
    if m == 10080:
        return "This week"
    if m % 1440 == 0:
        return f"{m // 1440}-day"
    if m % 60 == 0:
        return f"{m // 60}-hour"
    return f"{m}-min"


def _parse_window(obj: object, event_ts: Optional[datetime]) -> Optional[dict]:
    if not isinstance(obj, dict):
        return None
    try:
        pct = max(0.0, min(100.0, float(obj.get("used_percent"))))
    except (TypeError, ValueError):
        return None
    minutes = obj.get("window_minutes")
    reset_dt: Optional[datetime] = None
    if isinstance(obj.get("resets_at"), (int, float)):
        reset_dt = datetime.fromtimestamp(float(obj["resets_at"]), tz=timezone.utc)
    elif isinstance(obj.get("resets_in_seconds"), (int, float)) and event_ts is not None:
        reset_dt = datetime.fromtimestamp(event_ts.timestamp() + float(obj["resets_in_seconds"]), tz=timezone.utc)

    reset_label = reset_mins = None
    has_reset = False
    if reset_dt is not None:
        if reset_dt <= datetime.now(timezone.utc):
            has_reset = True
            pct = 0.0
        else:
            long_window = isinstance(minutes, (int, float)) and minutes > 1440
            reset_label, reset_mins = _format_reset_label(reset_dt.isoformat(), include_date=long_window)
    return {
        "label": _window_label(minutes if isinstance(minutes, (int, float)) else None),
        "windowMinutes": minutes,
        "utilization": round(pct, 1),
        "resetLabel": reset_label,
        "resetInMins": reset_mins,
        "hasReset": has_reset,
    }


def _scan() -> dict:
    installed = is_installed()
    base = {
        "installed": installed,
        "status": "not_installed",
        "model": None,
        "plan": None,
        "primary": None,
        "secondary": None,
        "asOfMs": None,
        "error": None,
    }
    if not installed:
        base["error"] = "Codex CLI not found"
        return base

    rollout = _newest_rollout(codex_home() / "sessions")
    if rollout is None:
        base["status"] = "no_data"
        base["error"] = "No Codex sessions yet"
        return base

    model = None
    limits = None
    event_ts = None
    for line in reversed(_read_tail_lines(rollout)):
        if limits is not None and model is not None:
            break
        if '"rate_limits"' not in line and '"model"' not in line:
            continue
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            continue
        payload = obj.get("payload") if isinstance(obj, dict) else None
        if not isinstance(payload, dict):
            continue
        if model is None and isinstance(payload.get("model"), str):
            model = payload["model"]
        if limits is None and isinstance(payload.get("rate_limits"), dict):
            limits = payload["rate_limits"]
            event_ts = _parse_iso_utc(obj.get("timestamp"))

    base["model"] = model
    if limits is None:
        base["status"] = "no_data"
        base["error"] = "No rate limits in the last session yet"
        return base

    base["status"] = "ok"
    base["plan"] = limits.get("plan_type") if isinstance(limits.get("plan_type"), str) else None
    base["primary"] = _parse_window(limits.get("primary"), event_ts)
    base["secondary"] = _parse_window(limits.get("secondary"), event_ts)
    if event_ts is not None:
        base["asOfMs"] = int(event_ts.timestamp() * 1000)
    else:
        try:
            base["asOfMs"] = int(rollout.stat().st_mtime * 1000)
        except OSError:
            pass
    return base


def scan_codex_usage(force: bool = False) -> dict:
    now = time.time()
    with _lock:
        if not force and _cache["data"] is not None and now - _cache["at"] < CACHE_TTL_SECS:
            return _cache["data"]
    data = _scan()
    with _lock:
        _cache["at"] = now
        _cache["data"] = data
    return data
