"""Quick system toggles: Battery and Power Profile."""

from __future__ import annotations

import shutil
import subprocess
from pathlib import Path
from typing import List, Optional, Tuple


POWER_CYCLE = ["balanced", "performance", "power-saver"]

# The set of supported power profiles never changes at runtime: query it once.
_AVAILABLE_PROFILES: Optional[List[str]] = None


def _read_battery() -> Tuple[Optional[int], Optional[bool]]:
    base = Path("/sys/class/power_supply")
    if not base.is_dir():
        return None, None
    try:
        entries = sorted(base.iterdir())
    except OSError:
        return None, None

    for entry in entries:
        if not entry.name.startswith("BAT"):
            continue
        try:
            cap = int((entry / "capacity").read_text(encoding="utf-8").strip())
            status = (entry / "status").read_text(encoding="utf-8").strip().lower()
            charging = status in ("charging", "full")
            return max(0, min(100, cap)), charging
        except (OSError, ValueError):
            continue
    return None, None


def _get_power_profile() -> Tuple[Optional[str], List[str]]:
    if shutil.which("powerprofilesctl") is None:
        return None, []
    try:
        cur = subprocess.run(
            ["powerprofilesctl", "get"],
            capture_output=True,
            text=True,
            timeout=1.5,
            check=False,
        )
        profile = cur.stdout.strip() if cur.returncode == 0 else None

        global _AVAILABLE_PROFILES
        if _AVAILABLE_PROFILES is None:
            lst = subprocess.run(
                ["powerprofilesctl", "list"],
                capture_output=True,
                text=True,
                timeout=1.5,
                check=False,
            )
            if lst.returncode == 0:
                _AVAILABLE_PROFILES = [n for n in POWER_CYCLE if f"{n}:" in lst.stdout]
        avail = list(_AVAILABLE_PROFILES or [])
        if not avail and profile:
            avail = [profile]
        return profile, avail
    except (OSError, subprocess.SubprocessError):
        return None, []


def cycle_power_profile() -> dict:
    cur, avail = _get_power_profile()
    choices = avail if len(avail) >= 2 else POWER_CYCLE
    if cur in choices:
        nxt = choices[(choices.index(cur) + 1) % len(choices)]
    else:
        nxt = choices[0]

    if shutil.which("powerprofilesctl"):
        subprocess.run(
            ["powerprofilesctl", "set", nxt],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=2.0,
            check=False,
        )
    return get_quick_toggles()


def get_quick_toggles() -> dict:
    bat_pct, bat_charging = _read_battery()
    profile, avail_profiles = _get_power_profile()

    return {
        "batteryPercent": bat_pct,
        "batteryCharging": bat_charging,
        "powerProfile": profile,
        "powerProfiles": avail_profiles,
    }
