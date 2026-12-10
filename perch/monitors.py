"""Optional monitors for custom pages: disk, network, processes, system health, logs, maintenance.

Each monitor returns one display-ready dict, so the UI renders them all the same way:

    {"title": str, "value": str | None, "level": "" | "warn" | "high", "sub": str | None,
     "bar": 0..100 | None, "spark": [0..100, ...] | None,
     "rows": [{"label": str, "value": str, "level": str}] | None,
     "note": str | None, "pending": bool}

Fast monitors read /proc and /sys on each call (rates come from the previous call). Slow ones
(subprocesses, network checks) refresh in a background thread on their own timer and return
their last result meanwhile, so a poll never blocks. Nothing here needs root.
"""

from __future__ import annotations

import os
import socket
import ssl
import subprocess
import threading
import time
import urllib.error
import urllib.request
from collections import deque
from datetime import datetime, timezone
from typing import Any, Callable, Dict, List, Optional, Tuple

# (id, group, title, description). Order here is the order shown in Settings.
CATALOG: List[Tuple[str, str, str, str]] = [
    ("mounts", "Disk & storage", "Disk per mount", "Used space on every mounted disk."),
    ("inodes", "Disk & storage", "Inode usage", "A disk can run out of inodes while it still has free space."),
    ("diskio", "Disk & storage", "Disk I/O", "Read and write throughput and IOPS, with a short history."),
    ("iowait", "Disk & storage", "I/O wait", "CPU time spent waiting on disk. Explains 'slow but CPU is idle'."),
    ("disklat", "Disk & storage", "Disk latency", "Average time per read and write (await)."),
    ("diskfull", "Disk & storage", "Disk full forecast", "When / fills up at the current rate of growth."),
    ("net", "Network", "Bandwidth", "Download and upload speed across real interfaces."),
    ("neterr", "Network", "Packet errors & drops", "Errors and dropped packets per interface."),
    ("conns", "Network", "TCP connections", "Connections by state. Piling-up CLOSE_WAIT usually means an app bug."),
    ("listen", "Network", "Listening ports", "Every TCP port something on this machine is listening on."),
    ("ping", "Network", "Latency", "Connect time to the hosts you list in Monitor options."),
    ("topcpu", "Processes", "Top processes by CPU", "The three busiest processes right now."),
    ("topmem", "Processes", "Top processes by memory", "The three largest processes by resident memory (RSS)."),
    ("procs", "Processes", "Processes & threads", "Process and thread counts, zombies included."),
    ("fds", "Processes", "Open files", "File handles in use against the system limit."),
    ("load3", "System health", "Load 1 / 5 / 15", "Load averages compared with your core count."),
    ("swap", "System health", "Swap activity", "Swap used, and pages swapped in and out per second."),
    ("oom", "System health", "OOM kills", "Processes the kernel killed for lack of memory."),
    ("ctxt", "System health", "Context switches & interrupts", "Kernel scheduling activity per second."),
    ("boot", "System health", "Last reboot", "When this machine last started."),
    ("temps", "System health", "All temperatures", "Every temperature sensor: CPU, NVMe, Wi-Fi and more."),
    ("fans", "System health", "Fan speed", "Fan speeds from the hardware sensors."),
    ("entropy", "System health", "Entropy pool", "Random-number entropy available to the kernel."),
    ("failedunits", "Logs & events", "Failed systemd units", "Services that failed, system and user."),
    ("journalerr", "Logs & events", "Journal errors (1 h)", "Error-level log lines in the last hour, with the latest ones."),
    ("authfail", "Logs & events", "Failed logins (24 h)", "Failed password and authentication attempts."),
    ("updates", "Security & maintenance", "Pending updates", "Package updates waiting, security updates counted apart."),
    ("reboot", "Security & maintenance", "Reboot required", "Whether an update needs a restart to take effect."),
    ("users", "Security & maintenance", "Logged-in users", "Who is signed in, and where."),
    ("certs", "Security & maintenance", "Certificate expiry", "Days until the TLS certificates of your hosts expire."),
    ("ntp", "Security & maintenance", "Time sync", "Whether the clock is synchronised over NTP."),
    ("containers", "Containers", "Container resources", "CPU and memory of each running Docker container."),
    ("endpoints", "Quality of life", "Health checks", "HTTP status and response time of the URLs you list."),
    ("commands", "Quality of life", "Command output", "Your own commands' output, for app or business metrics."),
]
TITLES = {mid: title for mid, _g, title, _d in CATALOG}

# Shown in Settings so it's clear what was left out and why.
UNAVAILABLE = [
    ("SMART disk health", "needs root to read the drive"),
    ("Request rate, errors, latency, queue depth, DB pool, cache hit ratio",
     "app-specific: expose them on an HTTP endpoint (Health checks) or a command (Command output)"),
    ("cgroup limits vs usage", "per-app: use Container resources for Docker containers"),
]

CLK_TCK = os.sysconf("SC_CLK_TCK") if hasattr(os, "sysconf") else 100
PAGE_SIZE = os.sysconf("SC_PAGE_SIZE") if hasattr(os, "sysconf") else 4096
SPARK_LEN = 30
VIRTUAL_IFACES = ("lo", "veth", "docker", "br-", "virbr", "vnet")
REAL_FS = {"ext2", "ext3", "ext4", "xfs", "btrfs", "zfs", "vfat", "exfat", "ntfs", "ntfs3", "f2fs", "fuseblk"}
TCP_STATES = {"01": "ESTABLISHED", "06": "TIME_WAIT", "08": "CLOSE_WAIT", "0A": "LISTEN"}


def catalog() -> dict:
    return {
        "monitors": [{"id": m, "group": g, "title": t, "desc": d} for m, g, t, d in CATALOG],
        "unavailable": [{"title": t, "why": w} for t, w in UNAVAILABLE],
    }


# ---------- formatting ----------

def _rate(bps: Optional[float]) -> str:
    if bps is None:
        return "…"
    for unit, size in (("GB/s", 1e9), ("MB/s", 1e6), ("KB/s", 1e3)):
        if bps >= size:
            return f"{bps / size:.1f} {unit}"
    return f"{bps:.0f} B/s"


def _bytes(n: float) -> str:
    for unit, size in (("TB", 1e12), ("GB", 1e9), ("MB", 1e6), ("KB", 1e3)):
        if n >= size:
            return f"{n / size:.1f} {unit}"
    return f"{n:.0f} B"


def _per_s(v: Optional[float]) -> str:
    if v is None:
        return "…"
    if v >= 1e6:
        return f"{v / 1e6:.1f}M/s"
    if v >= 1e4:
        return f"{v / 1e3:.0f}k/s"
    return f"{v:.0f}/s"


def _lvl(v: Optional[float], warn: float, high: float) -> str:
    if v is None:
        return ""
    return "high" if v >= high else "warn" if v >= warn else ""


def _ago(ts: float) -> str:
    secs = max(0, time.time() - ts)
    if secs < 3600:
        return f"{int(secs // 60)}m ago"
    if secs < 172800:
        return f"{int(secs // 3600)}h ago"
    return f"{int(secs // 86400)}d ago"


def _out(title: str, **kw: Any) -> dict:
    d = {"title": title, "value": None, "level": "", "sub": None, "bar": None, "spark": None,
         "rows": None, "note": None, "pending": False}
    d.update(kw)
    return d


def _row(label: str, value: str, level: str = "") -> dict:
    return {"label": label, "value": value, "level": level}


def _read(path: str) -> Optional[str]:
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as fh:
            return fh.read()
    except OSError:
        return None


def _run(cmd: List[str], timeout: float = 5.0) -> Tuple[int, str, str]:
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
        return p.returncode, p.stdout, p.stderr
    except (OSError, subprocess.TimeoutExpired) as exc:
        return 127, "", str(exc)


# ---------- raw readers ----------

def _proc_stat() -> dict:
    out: dict = {}
    for line in (_read("/proc/stat") or "").splitlines():
        parts = line.split()
        if not parts:
            continue
        if parts[0] == "cpu":
            out["cpu"] = [int(x) for x in parts[1:]]
        elif parts[0] in ("ctxt", "btime", "procs_running", "procs_blocked"):
            out[parts[0]] = int(parts[1])
        elif parts[0] == "intr":
            out["intr"] = int(parts[1])
    return out


def _block_devices() -> List[str]:
    try:
        names = os.listdir("/sys/block")
    except OSError:
        return []
    return [n for n in names if not n.startswith(("loop", "ram", "zram", "dm-", "sr", "fd"))]


def _diskstats() -> Tuple[int, int, int, int, int, int]:
    """Summed over physical disks: (reads, sectors_read, ms_reading, writes, sectors_written, ms_writing)."""
    disks = set(_block_devices())
    tot = [0, 0, 0, 0, 0, 0]
    for line in (_read("/proc/diskstats") or "").splitlines():
        f = line.split()
        if len(f) < 11 or f[2] not in disks:
            continue
        vals = (int(f[3]), int(f[5]), int(f[6]), int(f[7]), int(f[9]), int(f[10]))
        tot = [a + b for a, b in zip(tot, vals)]
    return tuple(tot)  # type: ignore[return-value]


def _netdev() -> Dict[str, List[int]]:
    out: Dict[str, List[int]] = {}
    for line in (_read("/proc/net/dev") or "").splitlines()[2:]:
        if ":" not in line:
            continue
        name, rest = line.split(":", 1)
        name = name.strip()
        if name.startswith(VIRTUAL_IFACES):
            continue
        out[name] = [int(x) for x in rest.split()]
    return out


def _vmstat() -> Dict[str, int]:
    out = {}
    for line in (_read("/proc/vmstat") or "").splitlines():
        k, _, v = line.partition(" ")
        if k in ("pswpin", "pswpout", "oom_kill"):
            out[k] = int(v)
    return out


def _tcp() -> Tuple[Dict[str, int], List[int]]:
    states: Dict[str, int] = {}
    listening = set()
    for path in ("/proc/net/tcp", "/proc/net/tcp6"):
        for line in (_read(path) or "").splitlines()[1:]:
            f = line.split()
            if len(f) < 4:
                continue
            st = TCP_STATES.get(f[3], "OTHER")
            states[st] = states.get(st, 0) + 1
            if f[3] == "0A":
                try:
                    listening.add(int(f[1].rsplit(":", 1)[1], 16))
                except (IndexError, ValueError):
                    pass
    return states, sorted(listening)


def _mounts() -> List[Tuple[str, str]]:
    seen = set()
    out = []
    for line in (_read("/proc/mounts") or "").splitlines():
        f = line.split()
        if len(f) < 3 or f[2] not in REAL_FS or f[0] in seen:
            continue
        mp = f[1].replace("\\040", " ")
        if mp.startswith(("/snap/", "/boot/efi", "/var/snap")):
            continue
        seen.add(f[0])
        out.append((f[0], mp))
    return out


def _hwmon(kind: str) -> List[Tuple[str, float]]:
    """kind 'temp' (°C) or 'fan' (RPM): [(label, value)]."""
    base = "/sys/class/hwmon"
    out = []
    try:
        mons = sorted(os.listdir(base))
    except OSError:
        return out
    for mon in mons:
        d = os.path.join(base, mon)
        chip = (_read(os.path.join(d, "name")) or mon).strip()
        try:
            files = sorted(f for f in os.listdir(d) if f.startswith(kind) and f.endswith("_input"))
        except OSError:
            continue
        for f in files:
            raw = _read(os.path.join(d, f))
            if raw is None:
                continue
            try:
                v = float(raw.strip())
            except ValueError:
                continue
            label = (_read(os.path.join(d, f.replace("_input", "_label"))) or "").strip()
            if not label and kind == "fan" and len(files) > 1:
                label = f.split("_")[0]  # fan1, fan2: tell a chip's fans apart
            if kind == "temp":
                v /= 1000.0
                if v <= 0 or v > 150:
                    continue
            out.append((f"{chip} {label}".strip() if label else chip, v))
    return out


def _procs() -> Tuple[Dict[int, Tuple[str, int, int, int, str]], int]:
    """{pid: (name, cpu_jiffies, rss_bytes, threads, state)}, and total threads."""
    out = {}
    threads = 0
    try:
        pids = [p for p in os.listdir("/proc") if p.isdigit()]
    except OSError:
        return out, 0
    for pid in pids:
        raw = _read(f"/proc/{pid}/stat")
        if not raw:
            continue
        try:
            name = raw[raw.index("(") + 1: raw.rindex(")")]
            f = raw[raw.rindex(")") + 2:].split()
            jiffies = int(f[11]) + int(f[12])
            nthreads = int(f[17])
            rss = int(f[21]) * PAGE_SIZE
        except (ValueError, IndexError):
            continue
        threads += nthreads
        out[int(pid)] = (name, jiffies, rss, nthreads, f[0])
    return out, threads


# ---------- collector ----------

class Monitors:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._prev: Dict[str, Tuple[float, Any]] = {}
        self._spark: Dict[str, deque] = {}
        self._slow: Dict[str, Tuple[float, str, dict]] = {}  # id -> (fetched_at, config_key, data)
        self._running: set = set()
        self._disk_hist: deque = deque(maxlen=240)  # (t, used_bytes) for "/", one per minute
        self._oom_at_start = _vmstat().get("oom_kill", 0)
        self._cores = os.cpu_count() or 1

    # Rate helper: (current - previous) / seconds, per key. None on the first call.
    def _delta(self, key: str, cur: Any) -> Tuple[Optional[float], Any]:
        now = time.monotonic()
        prev = self._prev.get(key)
        self._prev[key] = (now, cur)
        if prev is None or now - prev[0] < 0.2:
            return None, None
        return now - prev[0], prev[1]

    def _push_spark(self, key: str, v: float) -> List[float]:
        d = self._spark.setdefault(key, deque(maxlen=SPARK_LEN))
        d.append(v)
        peak = max(d) or 1.0
        return [round(x / peak * 100, 1) for x in d]

    def sample_disk(self) -> None:
        """Called with every system snapshot; keeps one sample a minute for the forecast."""
        now = time.time()
        if self._disk_hist and now - self._disk_hist[-1][0] < 60:
            return
        try:
            st = os.statvfs("/")
        except OSError:
            return
        used = (st.f_blocks - st.f_bfree) * st.f_frsize
        with self._lock:
            self._disk_hist.append((now, used))

    def collect(self, ids: List[str], config: Optional[dict] = None) -> dict:
        cfg = _clean_config(config)
        out = {}
        with self._lock:
            for mid in ids[:40]:
                fn = getattr(self, f"_m_{mid}", None)
                if mid not in TITLES or fn is None:
                    continue
                try:
                    out[mid] = fn(cfg)
                except Exception as exc:  # one broken sensor shouldn't blank the page
                    out[mid] = _out(TITLES[mid], value="—", note=f"Error: {exc}")
        return out

    # Slow monitors: refreshed in a thread every `ttl` seconds; returns the last result now.
    def _slow_get(self, mid: str, ttl: float, fn: Callable[[], dict], key: str = "") -> dict:
        now = time.time()
        cached = self._slow.get(mid)
        fresh = cached is not None and cached[1] == key and now - cached[0] < ttl
        if not fresh and mid not in self._running:
            self._running.add(mid)

            def work() -> None:
                try:
                    data = fn()
                except Exception as exc:
                    data = _out(TITLES[mid], value="—", note=f"Error: {exc}")
                with self._lock:
                    self._slow[mid] = (time.time(), key, data)
                    self._running.discard(mid)

            threading.Thread(target=work, daemon=True).start()
        if cached is not None and cached[1] == key:
            return cached[2]
        return _out(TITLES[mid], value="…", pending=True)

    # ----- Disk & storage -----

    def _m_mounts(self, _c: dict) -> dict:
        rows = []
        worst = 0.0
        for _dev, mp in _mounts()[:6]:
            try:
                st = os.statvfs(mp)
            except OSError:
                continue
            if st.f_blocks == 0:
                continue
            pct = (st.f_blocks - st.f_bfree) / (st.f_blocks - st.f_bfree + st.f_bavail) * 100
            worst = max(worst, pct)
            rows.append(_row(mp, f"{pct:.0f}% · {_bytes(st.f_bavail * st.f_frsize)} free", _lvl(pct, 80, 90)))
        return _out(TITLES["mounts"], value=f"{len(rows)} disk{'s' if len(rows) != 1 else ''}",
                    level=_lvl(worst, 80, 90), rows=rows or None)

    def _m_inodes(self, _c: dict) -> dict:
        rows = []
        worst = 0.0
        for _dev, mp in _mounts()[:6]:
            try:
                st = os.statvfs(mp)
            except OSError:
                continue
            if st.f_files == 0:
                continue  # btrfs/vfat have no fixed inode table
            pct = (st.f_files - st.f_ffree) / st.f_files * 100
            worst = max(worst, pct)
            rows.append(_row(mp, f"{pct:.0f}%", _lvl(pct, 80, 90)))
        if not rows:
            return _out(TITLES["inodes"], value="—", note="These filesystems don't use a fixed inode table")
        return _out(TITLES["inodes"], value=f"{worst:.0f}%", level=_lvl(worst, 80, 90), bar=round(worst, 1), rows=rows)

    def _m_diskio(self, _c: dict) -> dict:
        cur = _diskstats()
        dt, prev = self._delta("disk", cur)
        if dt is None:
            return _out(TITLES["diskio"], value="…", sub="Measuring…")
        rd = (cur[1] - prev[1]) * 512 / dt
        wr = (cur[4] - prev[4]) * 512 / dt
        iops = ((cur[0] - prev[0]) + (cur[3] - prev[3])) / dt
        return _out(TITLES["diskio"], value=_rate(rd + wr), sub=f"Read {_rate(rd)} · Write {_rate(wr)} · {iops:.0f} IOPS",
                    spark=self._push_spark("diskio", rd + wr))

    def _m_iowait(self, _c: dict) -> dict:
        cpu = _proc_stat().get("cpu") or []
        if len(cpu) < 5:
            return _out(TITLES["iowait"], value="—")
        dt, prev = self._delta("iowait", cpu)
        if dt is None:
            return _out(TITLES["iowait"], value="…", sub="Measuring…")
        total = sum(cpu) - sum(prev)
        pct = (cpu[4] - prev[4]) / total * 100 if total > 0 else 0.0
        return _out(TITLES["iowait"], value=f"{pct:.1f}%", level=_lvl(pct, 10, 25),
                    sub="Share of CPU time waiting on disk", spark=self._push_spark("iowait", pct))

    def _m_disklat(self, _c: dict) -> dict:
        cur = _diskstats()
        dt, prev = self._delta("disklat", cur)
        if dt is None:
            return _out(TITLES["disklat"], value="…", sub="Measuring…")
        reads, writes = cur[0] - prev[0], cur[3] - prev[3]
        r_ms = (cur[2] - prev[2]) / reads if reads else 0.0
        w_ms = (cur[5] - prev[5]) / writes if writes else 0.0
        worst = max(r_ms, w_ms)
        if not reads and not writes:
            return _out(TITLES["disklat"], value="idle", sub="No disk activity right now")
        return _out(TITLES["disklat"], value=f"{worst:.1f} ms", level=_lvl(worst, 20, 100),
                    sub=f"Read {r_ms:.1f} ms · Write {w_ms:.1f} ms per I/O")

    def _m_diskfull(self, _c: dict) -> dict:
        hist = list(self._disk_hist)
        try:
            st = os.statvfs("/")
            free = st.f_bavail * st.f_frsize
        except OSError:
            return _out(TITLES["diskfull"], value="—")
        if len(hist) < 10:
            mins = len(hist)
            return _out(TITLES["diskfull"], value="Learning…", sub=f"Needs 10 minutes of samples ({mins} so far)")
        (t0, u0), (t1, u1) = hist[0], hist[-1]
        rate = (u1 - u0) / (t1 - t0) if t1 > t0 else 0.0  # bytes per second
        span = f"based on the last {int((t1 - t0) // 60)} min"
        if rate <= 1024:  # under 1 KB/s: effectively flat
            return _out(TITLES["diskfull"], value="Not filling", sub=f"/ has {_bytes(free)} free · {span}")
        days = free / rate / 86400
        when = f"{days * 24:.0f} h" if days < 2 else f"{days:.0f} days"
        return _out(TITLES["diskfull"], value=f"~{when}", level=_lvl(-days, -7, -1),
                    sub=f"Growing {_bytes(rate * 3600)}/h · {_bytes(free)} free · {span}")

    # ----- Network -----

    def _m_net(self, _c: dict) -> dict:
        nd = _netdev()
        cur = (sum(v[0] for v in nd.values()), sum(v[8] for v in nd.values()))
        dt, prev = self._delta("net", cur)
        if dt is None:
            return _out(TITLES["net"], value="…", sub="Measuring…")
        down = max(0, cur[0] - prev[0]) / dt
        up = max(0, cur[1] - prev[1]) / dt
        return _out(TITLES["net"], value=f"↓ {_rate(down)}", sub=f"↑ {_rate(up)} · {', '.join(sorted(nd)) or 'no interfaces'}",
                    spark=self._push_spark("net", down + up))

    def _m_neterr(self, _c: dict) -> dict:
        nd = _netdev()
        rows = []
        total_now = 0
        for name, v in sorted(nd.items()):
            errs, drops = v[2] + v[10], v[3] + v[11]
            total_now += errs + drops
            rows.append(_row(name, f"{errs} err · {drops} drop", "warn" if errs else ""))
        dt, prev = self._delta("neterr", total_now)
        rate = (total_now - prev) / dt if dt else None
        return _out(TITLES["neterr"], value=_per_s(rate) if rate is not None else f"{total_now}",
                    level="warn" if rate else "", sub="New errors and drops (totals since boot below)", rows=rows or None)

    def _m_conns(self, _c: dict) -> dict:
        states, _ = _tcp()
        cw = states.get("CLOSE_WAIT", 0)
        rows = [_row(s.replace("_", " ").title(), str(states.get(s, 0)), "warn" if s == "CLOSE_WAIT" and cw >= 20 else "")
                for s in ("ESTABLISHED", "TIME_WAIT", "CLOSE_WAIT", "LISTEN")]
        return _out(TITLES["conns"], value=str(states.get("ESTABLISHED", 0)), sub="established", rows=rows,
                    level="warn" if cw >= 20 else "", note="Lots of CLOSE_WAIT: an app isn't closing sockets" if cw >= 20 else None)

    def _m_listen(self, _c: dict) -> dict:
        _, ports = _tcp()
        shown = ", ".join(str(p) for p in ports[:24]) + (" …" if len(ports) > 24 else "")
        return _out(TITLES["listen"], value=str(len(ports)), sub=shown or "Nothing listening")

    def _m_ping(self, c: dict) -> dict:
        targets = c["ping"]
        if not targets:
            return _out(TITLES["ping"], value="—", note="Add hosts in Settings → Monitor options")

        def run() -> dict:
            rows = []
            worst = 0.0
            failed = False
            for t in targets:
                host, _, port = t.partition(":")
                t0 = time.monotonic()
                try:
                    with socket.create_connection((host, int(port or 443)), timeout=3):
                        ms = (time.monotonic() - t0) * 1000
                    worst = max(worst, ms)
                    rows.append(_row(t, f"{ms:.0f} ms", _lvl(ms, 150, 500)))
                except (OSError, ValueError):
                    failed = True
                    rows.append(_row(t, "unreachable", "high"))
            value = "down" if failed and len(rows) == 1 else f"{worst:.0f} ms"
            return _out(TITLES["ping"], value=value, level="high" if failed else _lvl(worst, 150, 500), rows=rows)

        return self._slow_get("ping", 15, run, key="|".join(targets))

    # ----- Processes -----

    def _proc_sample(self) -> Tuple[dict, Optional[dict], Optional[float], int]:
        procs, threads = _procs()
        dt, prev = self._delta("procs", procs)
        return procs, prev, dt, threads

    def _m_topcpu(self, _c: dict) -> dict:
        procs, prev, dt, _ = self._proc_sample()
        if dt is None:
            return _out(TITLES["topcpu"], value="…", sub="Measuring…")
        use = []
        for pid, p in procs.items():
            old = prev.get(pid)
            if old and old[0] == p[0]:
                use.append(((p[1] - old[1]) / CLK_TCK / dt * 100, p[0], pid))
        use.sort(reverse=True)
        rows = [_row(f"{name} ({pid})", f"{pct:.0f}%", _lvl(pct / self._cores, 50, 90)) for pct, name, pid in use[:3]]
        top = use[0][0] if use else 0.0
        return _out(TITLES["topcpu"], value=f"{top:.0f}%", sub="100% = one full core", rows=rows)

    def _m_topmem(self, _c: dict) -> dict:
        procs, _ = _procs()
        top = sorted(((p[2], p[0], pid) for pid, p in procs.items()), reverse=True)[:3]
        rows = [_row(f"{name} ({pid})", _bytes(rss)) for rss, name, pid in top]
        return _out(TITLES["topmem"], value=_bytes(top[0][0]) if top else "—", rows=rows)

    def _m_procs(self, _c: dict) -> dict:
        procs, threads = _procs()
        zombies = [f"{p[0]} ({pid})" for pid, p in procs.items() if p[4] == "Z"]
        st = _proc_stat()
        rows = [_row("Threads", str(threads)), _row("Running now", str(st.get("procs_running", 0))),
                _row("Blocked on I/O", str(st.get("procs_blocked", 0))),
                _row("Zombies", str(len(zombies)), "warn" if zombies else "")]
        return _out(TITLES["procs"], value=str(len(procs)), sub="processes", rows=rows,
                    note=f"Zombie: {', '.join(zombies[:3])}" if zombies else None, level="warn" if zombies else "")

    def _m_fds(self, _c: dict) -> dict:
        raw = (_read("/proc/sys/fs/file-nr") or "0 0 0").split()
        used, limit = int(raw[0]), int(raw[2])
        pct = used / limit * 100 if 0 < limit < 2**62 else None
        soft = _read("/proc/self/limits") or ""
        per_proc = next((ln.split()[3] for ln in soft.splitlines() if ln.startswith("Max open files")), "?")
        return _out(TITLES["fds"], value=f"{used:,}", level=_lvl(pct, 70, 90),
                    sub=f"open handles · {'no system limit' if pct is None else f'{pct:.1f}% of {limit:,}'} · per-process limit {per_proc}",
                    bar=round(pct, 1) if pct is not None else None)

    # ----- System health -----

    def _m_load3(self, _c: dict) -> dict:
        f = (_read("/proc/loadavg") or "0 0 0").split()
        l1, l5, l15 = float(f[0]), float(f[1]), float(f[2])
        ratio = l1 / self._cores
        return _out(TITLES["load3"], value=f"{l1:.2f} · {l5:.2f} · {l15:.2f}", level=_lvl(ratio, 1, 2),
                    sub=f"{ratio * 100:.0f}% of {self._cores} cores · {'rising' if l1 > l15 * 1.2 else 'falling' if l1 < l15 * 0.8 else 'steady'}")

    def _m_swap(self, _c: dict) -> dict:
        mem = {}
        for line in (_read("/proc/meminfo") or "").splitlines():
            k, _, v = line.partition(":")
            mem[k] = int(v.split()[0]) * 1024 if v.split() else 0
        total, free = mem.get("SwapTotal", 0), mem.get("SwapFree", 0)
        vm = _vmstat()
        cur = (vm.get("pswpin", 0), vm.get("pswpout", 0))
        dt, prev = self._delta("swap", cur)
        if total == 0:
            return _out(TITLES["swap"], value="off", sub="No swap configured")
        used = total - free
        sub = "Measuring swap rate…"
        level = ""
        if dt:
            sin, sout = (cur[0] - prev[0]) / dt, (cur[1] - prev[1]) / dt
            level = _lvl(sin + sout, 50, 500)
            sub = f"In {sin:.0f} · Out {sout:.0f} pages/s{' · actively swapping' if sin + sout >= 50 else ''}"
        return _out(TITLES["swap"], value=f"{_bytes(used)} / {_bytes(total)}", level=level, sub=sub,
                    bar=round(used / total * 100, 1))

    def _m_oom(self, _c: dict) -> dict:
        n = _vmstat().get("oom_kill")
        if n is None:
            return _out(TITLES["oom"], value="—", note="Kernel doesn't report OOM kills")
        new = n - self._oom_at_start
        return _out(TITLES["oom"], value=str(n), level="high" if new else "warn" if n else "",
                    sub=f"since boot · {new} since Perch started")

    def _m_ctxt(self, _c: dict) -> dict:
        st = _proc_stat()
        cur = (st.get("ctxt", 0), st.get("intr", 0))
        dt, prev = self._delta("ctxt", cur)
        if dt is None:
            return _out(TITLES["ctxt"], value="…", sub="Measuring…")
        cs, it = (cur[0] - prev[0]) / dt, (cur[1] - prev[1]) / dt
        return _out(TITLES["ctxt"], value=_per_s(cs), sub=f"context switches · {_per_s(it)} interrupts",
                    spark=self._push_spark("ctxt", cs))

    def _m_boot(self, _c: dict) -> dict:
        bt = _proc_stat().get("btime")
        if not bt:
            return _out(TITLES["boot"], value="—")
        dt = datetime.fromtimestamp(bt)
        up = time.time() - bt
        days, hrs = int(up // 86400), int(up % 86400 // 3600)
        return _out(TITLES["boot"], value=dt.strftime("%b %-d, %H:%M"), sub=f"up {days}d {hrs}h" if days else f"up {hrs}h {int(up % 3600 // 60)}m")

    def _m_temps(self, _c: dict) -> dict:
        temps = _hwmon("temp")
        if not temps:
            return _out(TITLES["temps"], value="—", note="No temperature sensors found")
        # One row per chip: its hottest sensor.
        best: Dict[str, Tuple[str, float]] = {}
        for label, v in temps:
            chip = label.split(" ")[0]
            if chip not in best or v > best[chip][1]:
                best[chip] = (label, v)
        rows = [_row(label, f"{v:.0f}°C", _lvl(v, 80, 90)) for label, v in sorted(best.values(), key=lambda x: -x[1])]
        hottest = max(v for _l, v in temps)
        return _out(TITLES["temps"], value=f"{hottest:.0f}°C", level=_lvl(hottest, 80, 90), sub="hottest sensor", rows=rows[:6])

    def _m_fans(self, _c: dict) -> dict:
        fans = [(lbl, v) for lbl, v in _hwmon("fan")]
        if not fans:
            return _out(TITLES["fans"], value="—", note="No fan sensors found")
        rows = [_row(lbl, f"{v:.0f} RPM" if v else "stopped") for lbl, v in fans[:4]]
        return _out(TITLES["fans"], value=f"{max(v for _l, v in fans):.0f} RPM", sub="fastest fan", rows=rows)

    def _m_entropy(self, _c: dict) -> dict:
        n = int((_read("/proc/sys/kernel/random/entropy_avail") or "0").strip() or 0)
        size = int((_read("/proc/sys/kernel/random/poolsize") or "256").strip() or 256)
        return _out(TITLES["entropy"], value=f"{n} bits", level="warn" if n < 128 else "",
                    sub="Modern kernels keep this full; low values stall crypto" if n >= size else None)

    # ----- Logs & events -----

    def _m_failedunits(self, _c: dict) -> dict:
        def run() -> dict:
            rows = []
            for scope, cmd in (("system", ["systemctl", "--failed", "--no-legend", "--plain"]),
                               ("user", ["systemctl", "--user", "--failed", "--no-legend", "--plain"])):
                _rc, out, _err = _run(cmd)
                for line in out.splitlines():
                    if line.strip():
                        rows.append(_row(line.split()[0], scope, "warn"))
            return _out(TITLES["failedunits"], value=str(len(rows)), level="warn" if rows else "",
                        sub="All units running" if not rows else None, rows=rows[:5] or None)

        return self._slow_get("failedunits", 60, run)

    def _m_journalerr(self, _c: dict) -> dict:
        def run() -> dict:
            rc, out, err = _run(["journalctl", "-p", "3", "--since", "-1h", "-q", "--no-pager", "-o", "short", "--no-hostname"], 8)
            lines = [ln for ln in out.splitlines() if ln.strip()]
            note = "Only your own logs: join the adm group to see system errors" if "not seeing messages" in err.lower() else None
            rows = [_row(ln[16:].split(":", 1)[0][:40], ln.split(": ", 1)[-1][:120], "warn") for ln in lines[-3:]][::-1]
            return _out(TITLES["journalerr"], value=str(len(lines)), level=_lvl(len(lines), 20, 200),
                        sub="errors in the last hour, latest first" if lines else "No errors in the last hour",
                        rows=rows or None, note=note)

        return self._slow_get("journalerr", 60, run)

    def _m_authfail(self, _c: dict) -> dict:
        def run() -> dict:
            rc, out, err = _run(["journalctl", "--since", "-24h", "-q", "--no-pager", "-o", "cat",
                                 "-g", "authentication failure|Failed password|Invalid user"], 8)
            n = len([ln for ln in out.splitlines() if ln.strip()])
            note = "Can't read the system log: join the adm group" if rc not in (0, 1) and not out else None
            return _out(TITLES["authfail"], value=str(n), level=_lvl(n, 5, 50), sub="in the last 24 hours", note=note)

        return self._slow_get("authfail", 300, run)

    # ----- Security & maintenance -----

    def _m_updates(self, _c: dict) -> dict:
        def run() -> dict:
            checker = "/usr/lib/update-notifier/apt-check"
            if os.path.exists(checker):
                _rc, out, err = _run([checker], 30)
                try:
                    total, security = (int(x) for x in (err or out).strip().split(";")[:2])
                except ValueError:
                    return _out(TITLES["updates"], value="—", note="apt-check gave no answer")
            else:
                _rc, out, _err = _run(["apt", "list", "--upgradable"], 30)
                lines = [ln for ln in out.splitlines() if "/" in ln]
                total = len(lines)
                security = sum(1 for ln in lines if "-security" in ln)
            return _out(TITLES["updates"], value=str(total), level="high" if security else "warn" if total else "",
                        sub=f"{security} security update{'s' if security != 1 else ''}" if total else "Up to date",
                        note="Checked against apt's last refresh")

        return self._slow_get("updates", 1800, run)

    def _m_reboot(self, _c: dict) -> dict:
        if not os.path.exists("/var/run/reboot-required"):
            return _out(TITLES["reboot"], value="No", sub="Nothing waiting on a restart")
        pkgs = [p for p in (_read("/var/run/reboot-required.pkgs") or "").split() if p]
        return _out(TITLES["reboot"], value="Yes", level="warn",
                    sub=f"For {', '.join(sorted(set(pkgs))[:4])}" if pkgs else "An update needs a restart")

    def _m_users(self, _c: dict) -> dict:
        def run() -> dict:
            _rc, out, _err = _run(["who"])
            rows = []
            for line in out.splitlines():
                f = line.split()
                if len(f) < 2:
                    continue
                where = line[line.index("(") + 1: line.rindex(")")] if "(" in line and ")" in line else ""
                rows.append(_row(f[0], f"{f[1]} · {where}" if where and where != f[1] else f[1]))
            return _out(TITLES["users"], value=str(len({r['label'] for r in rows})), sub=f"{len(rows)} session{'s' if len(rows) != 1 else ''}",
                        rows=rows[:5] or None)

        return self._slow_get("users", 30, run)

    def _m_certs(self, c: dict) -> dict:
        hosts = c["certs"]
        if not hosts:
            return _out(TITLES["certs"], value="—", note="Add hosts in Settings → Monitor options")

        def run() -> dict:
            rows = []
            soonest: Optional[float] = None
            ctx = ssl.create_default_context()
            for h in hosts:
                host, _, port = h.partition(":")
                try:
                    with socket.create_connection((host, int(port or 443)), timeout=5) as sock:
                        with ctx.wrap_socket(sock, server_hostname=host) as tls:
                            cert = tls.getpeercert()
                    exp = ssl.cert_time_to_seconds(cert["notAfter"])
                    days = (exp - time.time()) / 86400
                    soonest = days if soonest is None else min(soonest, days)
                    rows.append(_row(h, f"{days:.0f} days", _lvl(-days, -14, -3)))
                except ssl.SSLCertVerificationError:
                    rows.append(_row(h, "invalid", "high"))
                    soonest = -1
                except (OSError, ValueError, KeyError):
                    rows.append(_row(h, "unreachable", "high"))
            value = "—" if soonest is None else f"{max(0, soonest):.0f} days"
            return _out(TITLES["certs"], value=value, sub="until the first one expires",
                        level=_lvl(-(soonest if soonest is not None else 999), -14, -3), rows=rows)

        return self._slow_get("certs", 3600, run, key="|".join(hosts))

    def _m_ntp(self, _c: dict) -> dict:
        def run() -> dict:
            _rc, out, _err = _run(["timedatectl", "show", "-p", "NTPSynchronized", "-p", "NTP", "-p", "Timezone"])
            vals = dict(ln.split("=", 1) for ln in out.splitlines() if "=" in ln)
            synced = vals.get("NTPSynchronized") == "yes"
            _rc, ts, _err = _run(["timedatectl", "timesync-status"])
            offset = next((ln.split(":", 1)[1].strip() for ln in ts.splitlines() if ln.strip().startswith("Offset:")), None)
            server = next((ln.split(":", 1)[1].strip() for ln in ts.splitlines() if ln.strip().startswith("Server:")), None)
            sub = " · ".join(x for x in (f"offset {offset}" if offset else None, server, vals.get("Timezone")) if x)
            return _out(TITLES["ntp"], value="Synced" if synced else "Not synced", level="" if synced else "warn",
                        sub=sub or None, note=None if vals.get("NTP") != "no" else "NTP is turned off")

        return self._slow_get("ntp", 300, run)

    # ----- Containers -----

    def _m_containers(self, _c: dict) -> dict:
        def run() -> dict:
            rc, out, err = _run(["docker", "stats", "--no-stream", "--format", "{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}"], 15)
            if rc != 0:
                return _out(TITLES["containers"], value="—", note=(err.strip().splitlines() or ["Docker unavailable"])[-1][:120])
            rows = []
            for line in out.splitlines():
                f = line.split("\t")
                if len(f) == 3:
                    try:
                        cpu = float(f[1].rstrip("%"))
                    except ValueError:
                        cpu = 0.0
                    rows.append(_row(f[0], f"{f[1]} · {f[2].split('/')[0].strip()}", _lvl(cpu, 80, 150)))
            return _out(TITLES["containers"], value=str(len(rows)), sub="running" if rows else "No running containers",
                        rows=rows[:6] or None)

        return self._slow_get("containers", 15, run)

    # ----- Quality of life -----

    def _m_endpoints(self, c: dict) -> dict:
        urls = c["endpoints"]
        if not urls:
            return _out(TITLES["endpoints"], value="—", note="Add URLs in Settings → Monitor options")

        def run() -> dict:
            rows = []
            bad = 0
            for url in urls:
                t0 = time.monotonic()
                try:
                    req = urllib.request.Request(url, headers={"User-Agent": "perch-healthcheck"})
                    with urllib.request.urlopen(req, timeout=5) as resp:
                        code = resp.status
                except urllib.error.HTTPError as exc:
                    code = exc.code
                except (urllib.error.URLError, OSError, ValueError):
                    code = 0
                ms = (time.monotonic() - t0) * 1000
                ok = 200 <= code < 400
                bad += 0 if ok else 1
                label = url.split("://", 1)[-1]
                rows.append(_row(label, f"{code} · {ms:.0f} ms" if code else "down", "" if ok else "high"))
            return _out(TITLES["endpoints"], value=f"{len(urls) - bad}/{len(urls)} up", level="high" if bad else "", rows=rows)

        return self._slow_get("endpoints", 30, run, key="|".join(urls))

    def _m_commands(self, c: dict) -> dict:
        cmds = c["commands"]
        if not cmds:
            return _out(TITLES["commands"], value="—", note="Add commands in Settings → Monitor options")

        def run() -> dict:
            rows = []
            for item in cmds:
                rc, out, err = _run(["sh", "-c", item["cmd"]], 5)
                text = (out.strip() or err.strip() or f"exit {rc}").splitlines()[0][:80]
                rows.append(_row(item["label"], text, "" if rc == 0 else "warn"))
            return _out(TITLES["commands"], value=None, rows=rows)

        return self._slow_get("commands", 30, run, key=repr(cmds))


def _clean_config(raw: Any) -> dict:
    """Monitor options from settings.json, size-limited."""
    raw = raw if isinstance(raw, dict) else {}

    def strings(key: str, limit: int, ok: Callable[[str], bool]) -> List[str]:
        vals = raw.get(key) if isinstance(raw.get(key), list) else []
        return [v.strip()[:200] for v in vals if isinstance(v, str) and v.strip() and ok(v.strip())][:limit]

    def hostish(v: str) -> bool:
        host, _, port = v.partition(":")
        return bool(host) and " " not in v and (not port or port.isdigit())

    cmds = []
    for item in raw.get("commands") if isinstance(raw.get("commands"), list) else []:
        if isinstance(item, dict) and isinstance(item.get("cmd"), str) and item["cmd"].strip():
            cmds.append({"label": str(item.get("label") or item["cmd"])[:40], "cmd": item["cmd"].strip()[:500]})
    return {
        "ping": strings("ping", 4, hostish),
        "certs": strings("certs", 6, hostish),
        "endpoints": strings("endpoints", 6, lambda v: v.startswith(("http://", "https://"))),
        "commands": cmds[:4],
    }

