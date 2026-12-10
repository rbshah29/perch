"""Media (MPRIS over D-Bus) and Call/Audio (PipeWire wpctl / PulseAudio pactl) controls."""

from __future__ import annotations

import re
import shutil
import subprocess
import threading
from typing import Any, Dict, List, Optional, Tuple

from gi.repository import Gio, GLib  # type: ignore


_VOL_PCT_RE = re.compile(r"(\d+)%")
_MPRIS_PREFIX = "org.mpris.MediaPlayer2."
_MPRIS_PATH = "/org/mpris/MediaPlayer2"
_PLAYER_IFACE = "org.mpris.MediaPlayer2.Player"


# ---------- MPRIS (in-process D-Bus: no gdbus/playerctl subprocesses) ----------

_bus_lock = threading.Lock()
_bus: Optional[Gio.DBusConnection] = None


def _session_bus() -> Optional[Gio.DBusConnection]:
    global _bus
    with _bus_lock:
        if _bus is None or _bus.is_closed():
            try:
                _bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
            except GLib.Error:
                _bus = None
        return _bus


def _dbus_call(dest: str, path: str, iface: str, method: str, params: Any = None, reply: Optional[str] = None) -> Any:
    bus = _session_bus()
    if bus is None:
        return None
    try:
        res = bus.call_sync(
            dest,
            path,
            iface,
            method,
            params,
            GLib.VariantType.new(reply) if reply else None,
            Gio.DBusCallFlags.NONE,
            1200,  # ms
            None,
        )
        return res.unpack() if res is not None else None
    except GLib.Error:
        return None


def _list_mpris_buses() -> List[str]:
    res = _dbus_call(
        "org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "ListNames", None, "(as)"
    )
    return sorted(n for n in (res[0] if res else []) if n.startswith(_MPRIS_PREFIX))


def _player_props(bus_name: str) -> Dict[str, Any]:
    res = _dbus_call(
        bus_name,
        _MPRIS_PATH,
        "org.freedesktop.DBus.Properties",
        "GetAll",
        GLib.Variant("(s)", (_PLAYER_IFACE,)),
        "(a{sv})",
    )
    return res[0] if res else {}


def _first_str(val: Any) -> str:
    if isinstance(val, (list, tuple)):
        return str(val[0]) if val else ""
    return str(val) if val else ""


def _friendly_player_name(bus_or_name: str) -> str:
    short = bus_or_name.replace(_MPRIS_PREFIX, "").split(".")[0]
    mapping = {
        "spotify": "Spotify",
        "chromium": "Chrome",
        "chrome": "Chrome",
        "firefox": "Firefox",
        "vlc": "VLC",
        "rhythmbox": "Rhythmbox",
        "brave": "Brave",
    }
    return mapping.get(short.lower(), short.capitalize() or "Media")


def _get_mpris_info() -> dict:
    """The playing player if any, else the first one that has a title."""
    best: Optional[dict] = None
    for bus_name in _list_mpris_buses():
        props = _player_props(bus_name)
        meta = props.get("Metadata") or {}
        info = {
            "hasPlayer": True,
            "bus": bus_name,
            "player": _friendly_player_name(bus_name),
            "status": str(props.get("PlaybackStatus") or "Stopped"),
            "title": _first_str(meta.get("xesam:title")),
            "artist": _first_str(meta.get("xesam:artist")),
            "album": _first_str(meta.get("xesam:album")),
        }
        if info["status"] == "Playing":
            return info
        if best is None or (info["title"] and not best["title"]):
            best = info

    if best is not None:
        return best
    return {
        "hasPlayer": False,
        "bus": None,
        "player": None,
        "status": "Stopped",
        "title": "",
        "artist": "",
        "album": "",
    }


def media_action(action: str) -> dict:
    method = {"play-pause": "PlayPause", "next": "Next", "prev": "Previous"}.get(action)
    if method:
        bus_name = _get_mpris_info().get("bus")
        if bus_name:
            _dbus_call(bus_name, _MPRIS_PATH, _PLAYER_IFACE, method)
    return get_media_and_audio()


# ---------- Snapshot cache (kept fresh by watchers instead of polling) ----------

_cache_lock = threading.Lock()
_cache: Optional[dict] = None
_cache_valid = False


def invalidate_cache() -> None:
    global _cache_valid
    with _cache_lock:
        _cache_valid = False


def get_media_and_audio_cached(trust_cache: bool) -> dict:
    """Serve the last snapshot while change watchers are running and nothing has changed."""
    with _cache_lock:
        if trust_cache and _cache_valid and _cache is not None:
            return _cache
    return get_media_and_audio()


# ---------- Mic & Audio Output (wpctl / pactl) ----------


def _get_mic_status() -> Tuple[bool, Optional[int]]:
    """Returns (muted, volume_percent)."""
    if shutil.which("wpctl"):
        try:
            proc = subprocess.run(
                ["wpctl", "get-volume", "@DEFAULT_AUDIO_SOURCE@"],
                capture_output=True,
                text=True,
                timeout=1.2,
                check=False,
            )
            if proc.returncode == 0 and proc.stdout:
                out = proc.stdout.strip()
                muted = "[MUTED]" in out
                m = re.search(r"Volume:\s*([0-9.]+)", out)
                vol = int(round(float(m.group(1)) * 100)) if m else None
                return muted, vol
        except (OSError, subprocess.SubprocessError, ValueError):
            pass

    if shutil.which("pactl"):
        try:
            m_proc = subprocess.run(
                ["pactl", "get-source-mute", "@DEFAULT_SOURCE@"],
                capture_output=True,
                text=True,
                timeout=1.2,
                check=False,
            )
            muted = "yes" in m_proc.stdout.lower() if m_proc.returncode == 0 else False
            v_proc = subprocess.run(
                ["pactl", "get-source-volume", "@DEFAULT_SOURCE@"],
                capture_output=True,
                text=True,
                timeout=1.2,
                check=False,
            )
            m = _VOL_PCT_RE.search(v_proc.stdout)
            vol = int(m.group(1)) if m else None
            return muted, vol
        except (OSError, subprocess.SubprocessError):
            pass

    return False, None


def toggle_mic_mute() -> dict:
    if shutil.which("wpctl"):
        subprocess.run(
            ["wpctl", "set-mute", "@DEFAULT_AUDIO_SOURCE@", "toggle"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=1.5,
            check=False,
        )
    elif shutil.which("pactl"):
        subprocess.run(
            ["pactl", "set-source-mute", "@DEFAULT_SOURCE@", "toggle"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=1.5,
            check=False,
        )
    return get_media_and_audio()


def _list_pactl_sinks() -> List[Dict[str, str]]:
    if shutil.which("pactl") is None:
        return []
    try:
        proc = subprocess.run(
            ["pactl", "list", "sinks"],
            capture_output=True,
            text=True,
            timeout=1.5,
            check=False,
        )
        if proc.returncode != 0:
            return []
    except (OSError, subprocess.SubprocessError):
        return []

    sinks: List[Dict[str, str]] = []
    cur: Optional[Dict[str, str]] = None
    for line in proc.stdout.splitlines():
        if line.startswith("Sink #"):
            if cur and cur.get("name"):
                sinks.append(cur)
            cur = {"name": "", "desc": ""}
        elif cur is not None:
            s = line.strip()
            if s.startswith("Name:"):
                cur["name"] = s.split(":", 1)[1].strip()
            elif s.startswith("Description:"):
                cur["desc"] = s.split(":", 1)[1].strip()
    if cur and cur.get("name"):
        sinks.append(cur)
    return sinks


def _get_output_status() -> dict:
    default_name = ""
    vol: Optional[int] = None
    muted = False
    sinks = _list_pactl_sinks()

    if shutil.which("pactl"):
        try:
            d = subprocess.run(
                ["pactl", "get-default-sink"],
                capture_output=True,
                text=True,
                timeout=1.2,
                check=False,
            )
            if d.returncode == 0:
                default_name = d.stdout.strip()
            v = subprocess.run(
                ["pactl", "get-sink-volume", "@DEFAULT_SINK@"],
                capture_output=True,
                text=True,
                timeout=1.2,
                check=False,
            )
            m = _VOL_PCT_RE.search(v.stdout)
            if m:
                vol = int(m.group(1))
            mu = subprocess.run(
                ["pactl", "get-sink-mute", "@DEFAULT_SINK@"],
                capture_output=True,
                text=True,
                timeout=1.2,
                check=False,
            )
            if mu.returncode == 0:
                muted = "yes" in mu.stdout.lower()
        except (OSError, subprocess.SubprocessError):
            pass
    elif shutil.which("wpctl"):
        try:
            proc = subprocess.run(
                ["wpctl", "get-volume", "@DEFAULT_AUDIO_SINK@"],
                capture_output=True,
                text=True,
                timeout=1.2,
                check=False,
            )
            if proc.returncode == 0:
                muted = "[MUTED]" in proc.stdout
                m = re.search(r"Volume:\s*([0-9.]+)", proc.stdout)
                if m:
                    vol = int(round(float(m.group(1)) * 100))
        except (OSError, subprocess.SubprocessError, ValueError):
            pass

    label = "Default Output"
    for s in sinks:
        if s["name"] == default_name and s["desc"]:
            label = s["desc"]
            break

    return {
        "name": default_name,
        "label": label,
        "volume": vol,
        "muted": muted,
        "sinkCount": len(sinks),
        "sinks": [
            {"name": s["name"], "label": s["desc"] or s["name"], "active": s["name"] == default_name}
            for s in sinks[:6]
        ],
    }


def _switch_sink(name: str) -> None:
    """Make `name` the default output and move playing streams onto it."""
    subprocess.run(
        ["pactl", "set-default-sink", name],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        timeout=1.5,
        check=False,
    )
    try:
        inp = subprocess.run(
            ["pactl", "list", "short", "sink-inputs"],
            capture_output=True,
            text=True,
            timeout=1.2,
            check=False,
        )
        if inp.returncode == 0:
            for line in inp.stdout.splitlines():
                parts = line.split()
                if parts and parts[0].isdigit():
                    subprocess.run(
                        ["pactl", "move-sink-input", parts[0], name],
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                        timeout=1.0,
                        check=False,
                    )
    except (OSError, subprocess.SubprocessError):
        pass


def cycle_audio_output() -> dict:
    sinks = _list_pactl_sinks()
    if len(sinks) >= 2 and shutil.which("pactl"):
        cur = _get_output_status().get("name", "")
        names = [s["name"] for s in sinks]
        nxt = names[(names.index(cur) + 1) % len(names)] if cur in names else names[0]
        _switch_sink(nxt)
    return get_media_and_audio()


def set_audio_output(name: str) -> dict:
    # Only accept a sink that actually exists (the name comes from the UI).
    if shutil.which("pactl") and any(s["name"] == name for s in _list_pactl_sinks()):
        _switch_sink(name)
    return get_media_and_audio()


def adjust_output_volume(delta: int) -> dict:
    sign = "+" if delta >= 0 else "-"
    amt = abs(int(delta))
    if shutil.which("pactl"):
        subprocess.run(
            ["pactl", "set-sink-volume", "@DEFAULT_SINK@", f"{sign}{amt}%"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=1.2,
            check=False,
        )
    elif shutil.which("wpctl"):
        subprocess.run(
            ["wpctl", "set-volume", "-l", "1.2", "@DEFAULT_AUDIO_SINK@", f"{amt}%{sign}"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=1.2,
            check=False,
        )
    return get_media_and_audio()


def toggle_output_mute() -> dict:
    if shutil.which("pactl"):
        subprocess.run(
            ["pactl", "set-sink-mute", "@DEFAULT_SINK@", "toggle"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=1.2,
            check=False,
        )
    elif shutil.which("wpctl"):
        subprocess.run(
            ["wpctl", "set-mute", "@DEFAULT_AUDIO_SINK@", "toggle"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=1.2,
            check=False,
        )
    return get_media_and_audio()


def get_media_and_audio() -> dict:
    global _cache, _cache_valid
    with _cache_lock:
        _cache_valid = True  # changes arriving while we read will invalidate again
    media = _get_mpris_info()
    mic_muted, mic_vol = _get_mic_status()
    output = _get_output_status()
    snapshot = {
        "media": {
            "hasPlayer": media["hasPlayer"],
            "player": media["player"],
            "status": media["status"],
            "title": media["title"],
            "artist": media["artist"],
            "album": media.get("album", ""),
        },
        "mic": {
            "muted": mic_muted,
            "volume": mic_vol,
        },
        "output": output,
    }
    with _cache_lock:
        _cache = snapshot
    return snapshot
