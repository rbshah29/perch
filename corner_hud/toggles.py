"""Quick system toggles: Battery, Power Profile, and VPN / Tailscale status."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
from concurrent.futures import ThreadPoolExecutor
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


def _get_tailscale_status() -> Tuple[bool, bool, Optional[str]]:
    """Returns (installed, running, ipv4)."""
    if shutil.which("tailscale") is None:
        return False, False, None
    try:
        proc = subprocess.run(
            ["tailscale", "status", "--json"],
            capture_output=True,
            text=True,
            timeout=1.8,
            check=False,
        )
        if proc.returncode != 0 or not proc.stdout.strip():
            return True, False, None
        data = json.loads(proc.stdout)
        backend_state = str(data.get("BackendState") or "")
        running = backend_state == "Running"
        ips = data.get("TailscaleIPs") or []
        ip4 = next((ip for ip in ips if isinstance(ip, str) and "." in ip), None)
        return True, running, ip4
    except (OSError, subprocess.SubprocessError, json.JSONDecodeError):
        return True, False, None


def _get_nm_vpn_status() -> Tuple[bool, Optional[str]]:
    """Checks NetworkManager active VPN/WireGuard connections or tun/wg net interfaces."""
    if shutil.which("nmcli"):
        try:
            proc = subprocess.run(
                ["nmcli", "-t", "-f", "TYPE,NAME", "connection", "show", "--active"],
                capture_output=True,
                text=True,
                timeout=1.5,
                check=False,
            )
            if proc.returncode == 0:
                for line in proc.stdout.splitlines():
                    parts = line.split(":", 1)
                    if len(parts) == 2 and parts[0] in ("vpn", "wireguard"):
                        return True, parts[1]
        except (OSError, subprocess.SubprocessError):
            pass

    # Fallback: check /sys/class/net for tun/wg interfaces
    net_dir = Path("/sys/class/net")
    if net_dir.is_dir():
        try:
            for iface in os.listdir(net_dir):
                if iface.startswith(("tun", "wg", "proton", "nordlynx")):
                    return True, iface
        except OSError:
            pass
    return False, None


def toggle_vpn() -> dict:
    ts_installed, ts_running, _ = _get_tailscale_status()
    if ts_installed:
        cmd = ["tailscale", "down"] if ts_running else ["tailscale", "up"]
        subprocess.run(
            cmd,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=5.0,
            check=False,
        )
        return get_quick_toggles()

    # Fallback: toggle configured NetworkManager VPN if one exists
    if shutil.which("nmcli"):
        active, name = _get_nm_vpn_status()
        if active and name:
            subprocess.run(
                ["nmcli", "connection", "down", name],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=4.0,
                check=False,
            )
        else:
            proc = subprocess.run(
                ["nmcli", "-t", "-f", "TYPE,NAME", "connection", "show"],
                capture_output=True,
                text=True,
                timeout=2.0,
                check=False,
            )
            if proc.returncode == 0:
                for line in proc.stdout.splitlines():
                    parts = line.split(":", 1)
                    if len(parts) == 2 and parts[0] in ("vpn", "wireguard"):
                        subprocess.run(
                            ["nmcli", "connection", "up", parts[1]],
                            stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL,
                            timeout=5.0,
                            check=False,
                        )
                        break
    return get_quick_toggles()


def get_quick_toggles() -> dict:
    bat_pct, bat_charging = _read_battery()
    # The three probes each spawn a subprocess; run them side by side.
    with ThreadPoolExecutor(max_workers=3) as pool:
        f_prof = pool.submit(_get_power_profile)
        f_ts = pool.submit(_get_tailscale_status)
        f_vpn = pool.submit(_get_nm_vpn_status)
        profile, avail_profiles = f_prof.result()
        ts_installed, ts_running, ts_ip = f_ts.result()
        vpn_active, vpn_name = f_vpn.result()

    if ts_running:
        net_active = True
        net_label = "Tailscale"
        net_detail = f"Tailscale ({ts_ip})" if ts_ip else "Tailscale connected"
    elif vpn_active:
        net_active = True
        net_label = "VPN"
        net_detail = f"VPN: {vpn_name}" if vpn_name else "VPN connected"
    elif ts_installed:
        net_active = False
        net_label = "Tailscale"
        net_detail = "Tailscale disconnected (click to connect)"
    else:
        net_active = False
        net_label = "VPN"
        net_detail = "No active VPN or Tailscale"

    return {
        "batteryPercent": bat_pct,
        "batteryCharging": bat_charging,
        "powerProfile": profile,
        "powerProfiles": avail_profiles,
        "netActive": net_active,
        "netLabel": net_label,
        "netDetail": net_detail,
        "tailscaleInstalled": ts_installed,
    }
