"""Pure Linux /proc and /sys system telemetry and running-app detection."""

from __future__ import annotations

import os
import threading
from typing import Dict, Optional, Tuple


class SystemMonitor:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._prev_cpu: Optional[Tuple[int, int]] = _read_cpu_times()
        # Static for the life of the process: count once, locate the temp sensor once.
        self._cpu_cores = _count_cpu_cores()
        self._temp_path: Optional[str] = _find_cpu_temp_path()

    def snapshot(self) -> dict:
        cpu_pct = self._sample_cpu()
        cpu_cores = self._cpu_cores
        cpu_temp = _read_temp_file(self._temp_path)
        ram_used, ram_total, ram_pct, swap_used, swap_total = _read_meminfo()
        load_1m, load_5m = _read_loadavg()
        uptime_secs = _read_uptime()
        disk_pct, disk_free, disk_total = _read_disk("/")

        return {
            "cpuPercent": cpu_pct,
            "cpuCores": cpu_cores,
            "cpuTempC": cpu_temp,
            "ramUsedGb": ram_used,
            "ramTotalGb": ram_total,
            "ramPercent": ram_pct,
            "swapUsedGb": swap_used,
            "swapTotalGb": swap_total,
            "load1m": load_1m,
            "load5m": load_5m,
            "uptimeSecs": uptime_secs,
            "diskPercent": disk_pct,
            "diskFreeGb": disk_free,
            "diskTotalGb": disk_total,
        }

    def _sample_cpu(self) -> float:
        cur = _read_cpu_times()
        if cur is None:
            return 0.0
        with self._lock:
            prev = self._prev_cpu
            self._prev_cpu = cur

        if prev is None:
            return 0.0
        total_delta = max(0, cur[0] - prev[0])
        idle_delta = max(0, cur[1] - prev[1])
        if total_delta <= 0:
            return 0.0
        busy = max(0, total_delta - idle_delta)
        pct = min(100.0, max(0.0, (busy / total_delta) * 100.0))
        return round(pct, 1)


def _read_cpu_times() -> Optional[Tuple[int, int]]:
    try:
        with open("/proc/stat", "r", encoding="utf-8") as f:
            first = f.readline().split()
    except OSError:
        return None
    if not first or first[0] != "cpu" or len(first) < 5:
        return None
    nums = [int(x) for x in first[1:] if x.isdigit()]
    if len(nums) < 4:
        return None
    idle = nums[3] + (nums[4] if len(nums) > 4 else 0)
    return sum(nums), idle


def _count_cpu_cores() -> int:
    try:
        with open("/proc/stat", "r", encoding="utf-8") as f:
            lines = f.readlines()[1:]
    except OSError:
        return os.cpu_count() or 1
    count = 0
    for line in lines:
        if line.startswith("cpu") and len(line) > 3 and line[3].isdigit():
            count += 1
        else:
            break
    return max(1, count)


def _read_meminfo() -> Tuple[float, float, float, float, float]:
    vals: Dict[str, int] = {}
    try:
        with open("/proc/meminfo", "r", encoding="utf-8") as f:
            for line in f:
                parts = line.split()
                if len(parts) >= 2 and parts[1].isdigit():
                    vals[parts[0]] = int(parts[1])
    except OSError:
        return 0.0, 0.0, 0.0, 0.0, 0.0

    mem_total = vals.get("MemTotal:", 0)
    mem_avail = vals.get("MemAvailable:", 0) or vals.get("MemFree:", 0)
    swap_total = vals.get("SwapTotal:", 0)
    swap_free = vals.get("SwapFree:", 0)

    used_kb = max(0, mem_total - mem_avail)
    swap_used_kb = max(0, swap_total - swap_free)

    kb_to_gb = lambda kb: round(kb / 1_048_576.0, 1)
    ram_pct = round((used_kb / mem_total) * 100.0, 1) if mem_total > 0 else 0.0

    return (
        kb_to_gb(used_kb),
        kb_to_gb(mem_total),
        ram_pct,
        kb_to_gb(swap_used_kb),
        kb_to_gb(swap_total),
    )


def _read_disk(path: str) -> Tuple[Optional[float], Optional[float], Optional[float]]:
    """Used % (as `df` reports it), free GB and size GB of the filesystem holding `path`."""
    try:
        st = os.statvfs(path)
    except OSError:
        return None, None, None
    used = (st.f_blocks - st.f_bfree) * st.f_frsize
    avail = st.f_bavail * st.f_frsize
    total = st.f_blocks * st.f_frsize
    if used + avail <= 0:
        return None, None, None
    gib = 1024 ** 3
    return round(used / (used + avail) * 100.0, 1), round(avail / gib, 1), round(total / gib, 1)


def _read_loadavg() -> Tuple[float, float]:
    try:
        with open("/proc/loadavg", "r", encoding="utf-8") as f:
            parts = f.read().split()
        return float(parts[0]), float(parts[1])
    except (OSError, ValueError, IndexError):
        return 0.0, 0.0


def _read_uptime() -> int:
    try:
        with open("/proc/uptime", "r", encoding="utf-8") as f:
            return int(float(f.read().split()[0]))
    except (OSError, ValueError, IndexError):
        return 0


def _read_temp_file(path: Optional[str]) -> Optional[float]:
    if path is None:
        return None
    try:
        with open(path, "r", encoding="utf-8") as f:
            raw = float(f.read().strip())
    except (OSError, ValueError):
        return None
    temp_c = raw / 1000.0 if raw > 1000.0 else raw
    if not (15.0 <= temp_c <= 115.0):
        return None
    return round(temp_c, 1)


def _find_cpu_temp_path() -> Optional[str]:
    """Pick the best thermal zone once (CPU package if present, else first sane zone)."""
    base = "/sys/class/thermal"
    try:
        entries = sorted(os.listdir(base))
    except OSError:
        return None

    fallback: Optional[str] = None
    for name in entries:
        if not name.startswith("thermal_zone"):
            continue
        zpath = os.path.join(base, name)
        temp_path = os.path.join(zpath, "temp")
        try:
            with open(os.path.join(zpath, "type"), "r", encoding="utf-8") as f:
                ztype = f.read().strip().lower()
        except OSError:
            continue
        if _read_temp_file(temp_path) is None:
            continue
        if any(k in ztype for k in ("x86_pkg", "cpu", "k10", "coretemp")):
            return temp_path
        if fallback is None:
            fallback = temp_path
    return fallback


def detect_running_apps() -> Dict[str, bool]:
    """Running state for each configured shortcut (see shortcuts.py)."""
    from . import shortcuts

    return shortcuts.detect_running()
