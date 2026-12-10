"""Event sources that replace polling: long-running CLI monitors and D-Bus signals.

Each watcher calls `on_change()` when something relevant changed. The app debounces those
calls and refreshes the affected page, so idle pages cost nothing between events.
"""

from __future__ import annotations

import shutil
import subprocess
import threading
import time
from typing import Callable, List, Optional

from gi.repository import Gio, GLib  # type: ignore


class LineWatcher:
    """Runs a monitor command and feeds its stdout lines to `on_line`; restarts with backoff."""

    def __init__(
        self,
        argv: List[str],
        on_line: Callable[[str], None],
        warmup_s: float = 0.0,
        on_start: Optional[Callable[[], None]] = None,
    ) -> None:
        self._argv = argv
        self._on_start = on_start
        self._on_line = on_line
        self._warmup_s = warmup_s
        self._proc: Optional[subprocess.Popen] = None
        self._stop = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._alive = False

    @property
    def available(self) -> bool:
        return shutil.which(self._argv[0]) is not None

    @property
    def alive(self) -> bool:
        """True while the monitor process is running (callers may trust their caches)."""
        return self._alive

    def start(self) -> None:
        if self._thread is not None or not self.available:
            return
        self._stop.clear()
        self._thread = threading.Thread(target=self._run, daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        proc = self._proc
        if proc is not None and proc.poll() is None:
            try:
                proc.terminate()
            except OSError:
                pass
        self._thread = None
        self._alive = False

    def _run(self) -> None:
        backoff = 2.0
        while not self._stop.is_set():
            started = time.monotonic()
            try:
                self._proc = subprocess.Popen(
                    self._argv,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.DEVNULL,
                    stdin=subprocess.DEVNULL,
                    text=True,
                    bufsize=1,
                )
            except OSError:
                return
            self._alive = True
            if self._on_start is not None:
                self._on_start()  # anything cached while we weren't watching may be stale
            assert self._proc.stdout is not None
            for line in self._proc.stdout:
                if self._stop.is_set():
                    break
                if time.monotonic() - started < self._warmup_s:
                    continue  # skip the initial state dump some monitors print
                try:
                    self._on_line(line.rstrip("\n"))
                except Exception:
                    pass
            self._alive = False
            if self._proc.poll() is None:
                try:
                    self._proc.terminate()
                except OSError:
                    pass
            # Monitor died (daemon restart, docker stopped…): retry, backing off up to a minute.
            if self._stop.wait(backoff):
                break
            backoff = 2.0 if time.monotonic() - started > 30 else min(60.0, backoff * 2)


class PipeWireWatcher(LineWatcher):
    """`pw-mon` → on_change for device/volume/default-output changes only.

    pw-mon also reports every client connecting (including our own wpctl calls); those are
    ignored, otherwise refreshing the volume would trigger another refresh forever.
    """

    _RELEVANT = ("PipeWire:Interface:Node", "PipeWire:Interface:Device", "PipeWire:Interface:Metadata")

    def __init__(self, on_change: Callable[[], None]) -> None:
        self._event_kind = ""
        self._notify = on_change
        super().__init__(["pw-mon", "--no-colors"], self._on_pw_line, warmup_s=1.5, on_start=on_change)

    def _on_pw_line(self, line: str) -> None:
        stripped = line.strip()
        if stripped in ("added:", "changed:", "removed:"):
            self._event_kind = stripped
            return
        if stripped.startswith("type:") and self._event_kind:
            kind, self._event_kind = self._event_kind, ""
            if any(t in stripped for t in self._RELEVANT) and kind == "changed:":
                self._notify()
            elif "PipeWire:Interface:Node" in stripped:
                self._notify()  # a device or stream appeared/disappeared


class PulseWatcher(LineWatcher):
    """`pactl subscribe` (PulseAudio or pipewire-pulse): sink/source/server events."""

    def __init__(self, on_change: Callable[[], None]) -> None:
        def on_line(line: str) -> None:
            low = line.lower()
            if " on sink" in low or " on source" in low or " on server" in low or " on card" in low:
                on_change()

        super().__init__(["pactl", "subscribe"], on_line, on_start=on_change)


class DockerWatcher(LineWatcher):
    """`docker events` for containers: start/stop/die/rename… → on_change."""

    # Only events that change what the Dev page shows. Health-checked containers emit
    # exec_create/exec_start/exec_die every few seconds; those must not trigger refreshes.
    _EVENTS = ("create", "start", "restart", "stop", "die", "kill", "pause", "unpause",
               "rename", "destroy", "health_status")

    def __init__(self, on_change: Callable[[], None]) -> None:
        argv = ["docker", "events", "--filter", "type=container", "--format", "{{.Action}}"]
        for ev in self._EVENTS:
            argv += ["--filter", f"event={ev}"]
        super().__init__(
            argv,
            lambda _line: on_change(),
            on_start=on_change,
        )


class MprisWatcher:
    """MPRIS players over D-Bus: PropertiesChanged and players appearing/disappearing."""

    def __init__(self, on_change: Callable[[], None]) -> None:
        self._on_change = on_change
        self._conn: Optional[Gio.DBusConnection] = None
        self._subs: List[int] = []

    def start(self) -> None:
        if self._subs:
            return
        try:
            self._conn = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        except GLib.Error:
            return
        cb = lambda *_args: self._on_change()  # noqa: E731
        self._subs.append(
            self._conn.signal_subscribe(
                None,
                "org.freedesktop.DBus.Properties",
                "PropertiesChanged",
                "/org/mpris/MediaPlayer2",
                None,
                Gio.DBusSignalFlags.NONE,
                cb,
            )
        )
        self._subs.append(
            self._conn.signal_subscribe(
                "org.freedesktop.DBus",
                "org.freedesktop.DBus",
                "NameOwnerChanged",
                "/org/freedesktop/DBus",
                "org.mpris.MediaPlayer2",
                Gio.DBusSignalFlags.MATCH_ARG0_NAMESPACE,
                cb,
            )
        )

    def stop(self) -> None:
        if self._conn is not None:
            for sid in self._subs:
                self._conn.signal_unsubscribe(sid)
        self._subs = []

    @property
    def alive(self) -> bool:
        return bool(self._subs)


class Debouncer:
    """Collapses bursts of change events into one call after `delay_s` of quiet."""

    def __init__(self, delay_s: float, fn: Callable[[], None]) -> None:
        self._delay = delay_s
        self._fn = fn
        self._lock = threading.Lock()
        self._timer: Optional[threading.Timer] = None

    def __call__(self) -> None:
        with self._lock:
            if self._timer is not None:
                self._timer.cancel()
            self._timer = threading.Timer(self._delay, self._fn)
            self._timer.daemon = True
            self._timer.start()

    def cancel(self) -> None:
        with self._lock:
            if self._timer is not None:
                self._timer.cancel()
                self._timer = None
