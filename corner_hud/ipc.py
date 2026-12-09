"""Local Unix domain socket IPC for Wayland global hotkeys and CLI control."""

from __future__ import annotations

import os
import socket
import threading
from pathlib import Path
from typing import Callable, Optional


def socket_path() -> Path:
    runtime_dir = os.environ.get("XDG_RUNTIME_DIR")
    if runtime_dir:
        return Path(runtime_dir) / "corner-hud.sock"
    return Path(f"/tmp/corner-hud-{os.getuid()}.sock")


def send_command(cmd: str) -> bool:
    sock_file = socket_path()
    if not sock_file.exists():
        return False
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
            s.settimeout(1.0)
            s.connect(str(sock_file))
            s.sendall(cmd.strip().encode("utf-8"))
        return True
    except OSError:
        return False


class ControlServer:
    def __init__(self, on_command: Callable[[str], None]) -> None:
        self._on_command = on_command
        self._stop = threading.Event()
        self._sock: Optional[socket.socket] = None
        self._path = socket_path()

    def start(self) -> None:
        thread = threading.Thread(target=self._run, name="hud-ipc", daemon=True)
        thread.start()

    def stop(self) -> None:
        self._stop.set()
        if self._sock is not None:
            try:
                self._sock.close()
            except OSError:
                pass
        try:
            if self._path.exists():
                self._path.unlink()
        except OSError:
            pass

    def _run(self) -> None:
        try:
            if self._path.exists():
                self._path.unlink()
            srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            srv.bind(str(self._path))
            srv.listen(8)
            srv.settimeout(1.0)
            self._sock = srv
        except OSError:
            return

        while not self._stop.is_set():
            try:
                conn, _ = srv.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            with conn:
                try:
                    data = conn.recv(256).decode("utf-8", errors="ignore").strip().lower()
                    if data:
                        self._on_command(data)
                except OSError:
                    continue
