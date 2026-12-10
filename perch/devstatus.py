"""Dev Status Panel: local listening dev ports (/proc/net/tcp*) & Docker containers."""

from __future__ import annotations

import re
import shutil
import subprocess
import threading
from typing import Dict, List, Optional, Set


DEFAULT_WATCHED_PORTS = [3000, 5173, 8000, 8080, 5432, 3306, 6379]

PORT_LABELS: Dict[int, str] = {
    3000: "App",
    3001: "App",
    4200: "Angular",
    5000: "Flask",
    5173: "Vite",
    5432: "Postgres",
    3306: "MySQL",
    6379: "Redis",
    8000: "API",
    8080: "HTTP",
    8081: "Metro",
    9000: "Dev",
    27017: "Mongo",
}

NON_HTTP_PORTS = {5432, 3306, 6379, 27017, 5672, 9092}

_DOCKER_PORT_RE = re.compile(r"(?:0\.0\.0\.0|127\.0\.0\.1|\[::\]|:::):(\d+)->")


def _read_listening_tcp_ports() -> Set[int]:
    """Reads Linux /proc/net/tcp and /proc/net/tcp6 for LISTEN sockets (state 0A)."""
    ports: Set[int] = set()
    for path in ("/proc/net/tcp", "/proc/net/tcp6"):
        try:
            with open(path, "r", encoding="utf-8") as f:
                next(f, None)  # skip header
                for line in f:
                    parts = line.split()
                    if len(parts) < 4:
                        continue
                    if parts[3] != "0A":  # 0A == TCP_LISTEN
                        continue
                    local_addr = parts[1]
                    if ":" not in local_addr:
                        continue
                    hex_port = local_addr.rsplit(":", 1)[1]
                    try:
                        ports.add(int(hex_port, 16))
                    except ValueError:
                        continue
        except OSError:
            continue
    return ports


def _get_docker_containers() -> dict:
    if shutil.which("docker") is None:
        return {"available": False, "error": "Docker not installed", "containers": []}
    try:
        proc = subprocess.run(
            [
                "docker",
                "ps",
                "-a",
                "--format",
                "{{.ID}}\t{{.Names}}\t{{.State}}\t{{.Status}}\t{{.Ports}}",
            ],
            capture_output=True,
            text=True,
            timeout=2.2,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return {"available": False, "error": "Docker timed out", "containers": []}

    if proc.returncode != 0:
        err = (proc.stderr or "").strip().splitlines()
        short_err = err[0] if err else "Docker daemon unavailable"
        if "permission denied" in short_err.lower():
            short_err = "Docker permission denied"
        elif "cannot connect" in short_err.lower() or "is the docker daemon running" in short_err.lower():
            short_err = "Docker daemon stopped"
        return {"available": False, "error": short_err, "containers": []}

    containers: List[dict] = []
    for line in proc.stdout.splitlines():
        parts = line.split("\t")
        if len(parts) < 4:
            continue
        cid = parts[0].strip()
        name = parts[1].strip()
        state = parts[2].strip().lower()
        status = parts[3].strip()
        ports_str = parts[4].strip() if len(parts) > 4 else ""
        m = _DOCKER_PORT_RE.search(ports_str)
        host_port = int(m.group(1)) if m else None
        containers.append(
            {
                "id": cid,
                "name": name,
                "state": state,
                "running": state == "running",
                "status": status,
                "hostPort": host_port,
            }
        )

    # Sort running containers first, then alphabetically
    containers.sort(key=lambda c: (0 if c["running"] else 1, c["name"].lower()))
    return {"available": True, "error": None, "containers": containers[:12]}


# `docker ps` is the expensive part of a dev-status refresh. While `docker events` is being
# watched, reuse the last result until an event says a container changed.
_docker_lock = threading.Lock()
_docker_cache: Optional[dict] = None
_docker_valid = False


def invalidate_docker_cache() -> None:
    global _docker_valid
    with _docker_lock:
        _docker_valid = False


def _docker_snapshot(trust_cache: bool) -> dict:
    global _docker_cache, _docker_valid
    with _docker_lock:
        if trust_cache and _docker_valid and _docker_cache is not None:
            return _docker_cache
        _docker_valid = True
    result = _get_docker_containers()
    with _docker_lock:
        _docker_cache = result
    return result


def get_dev_status(watched_ports: Optional[List[int]] = None, trust_docker_cache: bool = False) -> dict:
    listening = _read_listening_tcp_ports()
    watched = watched_ports if watched_ports else list(DEFAULT_WATCHED_PORTS)

    seen: Set[int] = set()
    port_items: List[dict] = []

    for p in watched:
        if p in seen:
            continue
        seen.add(p)
        port_items.append(
            {
                "port": p,
                "label": PORT_LABELS.get(p, "Port"),
                "up": p in listening,
                "http": p not in NON_HTTP_PORTS,
                "extra": False,
            }
        )

    # Auto-discover up to 8 extra active local dev ports (3000..9999); the UI shows
    # the first 4 at the default size and the rest when the window is tall.
    extras = sorted(p for p in listening if 3000 <= p <= 9999 and p not in seen)[:8]
    for p in extras:
        port_items.append(
            {
                "port": p,
                "label": PORT_LABELS.get(p, "Live"),
                "up": True,
                "http": p not in NON_HTTP_PORTS,
                "extra": True,
            }
        )

    docker = _docker_snapshot(trust_docker_cache)
    return {
        "ports": port_items,
        "docker": docker,
    }


def open_local_port(port: int) -> bool:
    url = f"http://localhost:{int(port)}"
    if shutil.which("xdg-open"):
        subprocess.Popen(
            ["xdg-open", url],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        return True
    return False


def docker_container_action(container_id: str, action: str) -> dict:
    if action not in ("restart", "start", "stop"):
        raise ValueError(f"Unsupported docker action: {action}")
    if shutil.which("docker"):
        subprocess.run(
            ["docker", action, container_id],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=10.0,
            check=False,
        )
    return get_dev_status()
