"""Claude Code CLI quota usage (% used + reset times) via local OAuth credentials.

Reads `~/.claude/.credentials.json` (and sibling `~/.claude-*` profiles) to query
`https://api.anthropic.com/api/oauth/usage` — the same quota source displayed by
Claude Code's `/usage` screen (Current session 5h % + Current week 7d %).
"""

from __future__ import annotations

import json
import os
import threading
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Dict, List, Optional, Tuple


USAGE_URL = "https://api.anthropic.com/api/oauth/usage"
CACHE_TTL_SECS = 90.0
FORCE_MIN_GAP_SECS = 12.0
RATE_LIMIT_BACKOFF_SECS = 300.0

_cache_lock = threading.Lock()
# profile_name -> {"fetched_at": float, "backoff_until": float, "data": dict}
_cache: Dict[str, dict] = {}


def _discover_profiles() -> List[Tuple[str, Path]]:
    home = Path.home()
    profiles: List[Tuple[str, Path]] = []
    try:
        entries = list(home.iterdir())
    except OSError:
        return profiles

    for entry in entries:
        name = entry.name
        if not entry.is_dir():
            continue
        if name == ".claude" or name.startswith(".claude-"):
            if (entry / ".credentials.json").is_file() or (entry / "projects").is_dir():
                label = "default" if name == ".claude" else name[len(".claude-") :]
                profiles.append((label, entry))

    profiles.sort(key=lambda item: (0 if item[0] == "default" else 1, item[0]))
    return profiles


def _read_credentials(profile_dir: Path) -> Tuple[Optional[str], Optional[str], Optional[int]]:
    """Returns (access_token, subscription_type, expires_at_ms)."""
    cred_file = profile_dir / ".credentials.json"
    if not cred_file.is_file():
        return None, None, None
    try:
        data = json.loads(cred_file.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None, None, None

    oauth = data.get("claudeAiOauth")
    if not isinstance(oauth, dict):
        return None, None, None

    token = oauth.get("accessToken")
    sub_type = oauth.get("subscriptionType") or oauth.get("rateLimitTier")
    expires_at = oauth.get("expiresAt")
    return (
        token if isinstance(token, str) and token else None,
        str(sub_type) if sub_type else None,
        int(expires_at) if isinstance(expires_at, (int, float)) else None,
    )


def _format_subscription(raw: Optional[str]) -> Optional[str]:
    if not raw:
        return None
    low = raw.lower()
    if "max" in low:
        return "Max"
    if "pro" in low:
        return "Pro"
    if "team" in low:
        return "Team"
    if "enterprise" in low:
        return "Enterprise"
    return raw.capitalize()


def _parse_iso_utc(ts_str: Optional[str]) -> Optional[datetime]:
    if not ts_str or not isinstance(ts_str, str):
        return None
    try:
        if ts_str.endswith("Z"):
            ts_str = ts_str[:-1] + "+00:00"
        dt = datetime.fromisoformat(ts_str)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc)
    except ValueError:
        return None


def _format_reset_label(iso_str: Optional[str], include_date: bool) -> Tuple[Optional[str], Optional[int]]:
    dt = _parse_iso_utc(iso_str)
    if dt is None:
        return None, None
    now = datetime.now(timezone.utc)
    mins_left = max(0, int((dt - now).total_seconds() // 60))
    local_dt = dt.astimezone()

    hour_12 = local_dt.strftime("%I").lstrip("0") or "12"
    ampm = local_dt.strftime("%p").lower()
    time_part = f"{hour_12}:{local_dt.strftime('%M')}{ampm}" if local_dt.minute else f"{hour_12}{ampm}"

    if include_date:
        label = f"{local_dt.strftime('%b')} {local_dt.day}, {time_part}"
    else:
        label = time_part
    return label, mins_left


def _parse_window(obj: object, include_date: bool) -> Optional[dict]:
    if not isinstance(obj, dict):
        return None
    util = obj.get("utilization")
    if util is None:
        return None
    try:
        pct = max(0.0, min(100.0, float(util)))
    except (TypeError, ValueError):
        return None
    resets_at = obj.get("resets_at")
    reset_label, reset_mins = _format_reset_label(resets_at, include_date=include_date)
    return {
        "utilization": round(pct, 1),
        "resetsAt": resets_at,
        "resetLabel": reset_label,
        "resetInMins": reset_mins,
    }


def _find_latest_model(profile_dir: Path) -> Optional[str]:
    projects = profile_dir / "projects"
    if not projects.is_dir():
        return None

    newest_path: Optional[Path] = None
    newest_mtime = 0.0
    for dirpath, _dirnames, filenames in os.walk(projects):
        for fname in filenames:
            if not fname.endswith(".jsonl"):
                continue
            fpath = Path(dirpath) / fname
            try:
                mt = fpath.stat().st_mtime
            except OSError:
                continue
            if mt > newest_mtime:
                newest_mtime = mt
                newest_path = fpath

    if newest_path is None:
        return None

    try:
        with open(newest_path, "rb") as f:
            f.seek(0, os.SEEK_END)
            size = f.tell()
            f.seek(max(0, size - 65536))
            chunk = f.read().decode("utf-8", errors="ignore")
    except OSError:
        return None

    for line in reversed(chunk.splitlines()):
        if '"model"' not in line:
            continue
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            continue
        msg = obj.get("message")
        if isinstance(msg, dict) and isinstance(msg.get("model"), str):
            return _format_model_name(msg["model"])
    return None


def _format_model_name(raw: str) -> str:
    lower = raw.lower()
    mapping = [
        (("opus-4-6", "opus-4.6"), "Opus 4.6"),
        (("opus-4-5", "opus-4.5"), "Opus 4.5"),
        (("opus-4",), "Opus 4"),
        (("sonnet-4-6", "sonnet-4.6"), "Sonnet 4.6"),
        (("sonnet-4-5", "sonnet-4.5"), "Sonnet 4.5"),
        (("sonnet-4",), "Sonnet 4"),
        (("haiku-4-5", "haiku-4.5"), "Haiku 4.5"),
        (("haiku",), "Haiku"),
    ]
    for keys, label in mapping:
        if any(k in lower for k in keys):
            return label
    trimmed = raw.removeprefix("claude-")
    return " ".join(trimmed.split("-")[:3]) or "Claude CLI"


def _fetch_oauth_usage(access_token: str) -> Tuple[Optional[dict], Optional[str], Optional[float]]:
    """Returns (payload_dict, error_message, retry_after_secs)."""
    req = urllib.request.Request(
        USAGE_URL,
        headers={
            "Authorization": f"Bearer {access_token}",
            "anthropic-beta": "oauth-2025-04-20",
            "Accept": "application/json",
            "User-Agent": "claude-code/2.1",
        },
        method="GET",
    )
    try:
        with urllib.request.urlopen(req, timeout=6.0) as resp:
            body = resp.read().decode("utf-8", errors="replace")
            return json.loads(body), None, None
    except urllib.error.HTTPError as err:
        retry_after: Optional[float] = None
        ra_hdr = err.headers.get("Retry-After") if err.headers else None
        if ra_hdr and ra_hdr.isdigit():
            retry_after = float(ra_hdr)
        if err.code == 401:
            return None, "Token expired — run claude to refresh", None
        if err.code == 429:
            return None, "Rate limited — using cached data", retry_after or RATE_LIMIT_BACKOFF_SECS
        return None, f"HTTP {err.code}", None
    except urllib.error.URLError:
        return None, "Offline", None
    except (OSError, json.JSONDecodeError):
        return None, "Parse error", None


def scan_claude_usage(
    requested_profile: Optional[str] = None, force: bool = False
) -> dict:
    discovered = _discover_profiles()
    available = [name for name, _ in discovered]
    profile_map = dict(discovered)

    if requested_profile and requested_profile in profile_map:
        active_profile = requested_profile
    elif available:
        active_profile = available[0]
    else:
        return {
            "activeProfile": "default",
            "availableProfiles": [],
            "subscription": None,
            "activeModel": None,
            "session": None,
            "week": None,
            "weekSonnet": None,
            "weekOpus": None,
            "status": "no_credentials",
            "error": "No ~/.claude/.credentials.json found",
            "updatedAtMs": None,
        }

    profile_dir = profile_map[active_profile]
    token, sub_raw, _expires_at = _read_credentials(profile_dir)
    sub_label = _format_subscription(sub_raw)
    active_model = _find_latest_model(profile_dir)

    if not token:
        return {
            "activeProfile": active_profile,
            "availableProfiles": available,
            "subscription": sub_label,
            "activeModel": active_model,
            "session": None,
            "week": None,
            "weekSonnet": None,
            "weekOpus": None,
            "status": "no_credentials",
            "error": f"Log in via Claude CLI ({active_profile})",
            "updatedAtMs": None,
        }

    now = time.time()
    with _cache_lock:
        entry = _cache.get(active_profile)
        if entry is not None:
            age = now - entry["fetched_at"]
            in_backoff = now < entry.get("backoff_until", 0.0)
            if in_backoff or (not force and age < CACHE_TTL_SECS) or (force and age < FORCE_MIN_GAP_SECS):
                cached = dict(entry["data"])
                cached["availableProfiles"] = available
                if active_model:
                    cached["activeModel"] = active_model
                return cached

    payload, err, backoff_secs = _fetch_oauth_usage(token)

    if payload is not None:
        session_win = _parse_window(payload.get("five_hour"), include_date=False)
        week_win = _parse_window(payload.get("seven_day"), include_date=True)
        sonnet_win = _parse_window(payload.get("seven_day_sonnet"), include_date=True)
        opus_win = _parse_window(payload.get("seven_day_opus"), include_date=True)

        result = {
            "activeProfile": active_profile,
            "availableProfiles": available,
            "subscription": sub_label,
            "activeModel": active_model,
            "session": session_win,
            "week": week_win,
            "weekSonnet": sonnet_win,
            "weekOpus": opus_win,
            "status": "ok",
            "error": None,
            "updatedAtMs": int(now * 1000),
        }
        with _cache_lock:
            _cache[active_profile] = {
                "fetched_at": now,
                "backoff_until": 0.0,
                "data": result,
            }
        return result

    # On transient error / 429, keep last good values if we have them
    with _cache_lock:
        prev = _cache.get(active_profile)
        if prev is not None:
            if backoff_secs:
                prev["backoff_until"] = now + backoff_secs
            stale = dict(prev["data"])
            stale["status"] = "stale"
            stale["error"] = err
            stale["availableProfiles"] = available
            return stale

    return {
        "activeProfile": active_profile,
        "availableProfiles": available,
        "subscription": sub_label,
        "activeModel": active_model,
        "session": None,
        "week": None,
        "weekSonnet": None,
        "weekOpus": None,
        "status": "error",
        "error": err or "Could not fetch usage",
        "updatedAtMs": None,
    }


def debug_claude() -> int:
    discovered = _discover_profiles()
    print("Discovered Claude profiles:", [n for n, _ in discovered] or "(none)")
    for name, pdir in discovered:
        tok, sub, _exp = _read_credentials(pdir)
        print(f"  [{name}] dir={pdir} credentials={'found' if tok else 'missing'} sub={sub}")
    report = scan_claude_usage(force=True)
    print("\nUsage report:")
    print(json.dumps(report, indent=2))
    return 0
