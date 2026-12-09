"""Session D-Bus desktop notification listener (org.freedesktop.Notifications.Notify)."""

from __future__ import annotations

import html
import re
import subprocess
import threading
import time
from typing import Callable, Optional

from gi.repository import Gio, GLib  # type: ignore


_TAG_RE = re.compile(r"<[^>]+>")
_NOTIFY_RULE = "type='method_call',interface='org.freedesktop.Notifications',member='Notify'"


def categorize_app(app_name: str, summary: str) -> str:
    app_l = app_name.lower()
    sum_l = summary.lower()
    if "slack" in app_l or "slack" in sum_l:
        return "slack"
    if any(k in app_l for k in ("chrome", "chromium", "brave", "edge")):
        return "chrome"
    return "other"


def _strip_closing_quote(s: str) -> Optional[str]:
    if not s.endswith('"'):
        return None
    backslashes = 0
    idx = len(s) - 2
    while idx >= 0 and s[idx] == "\\":
        backslashes += 1
        idx -= 1
    if backslashes % 2 == 1:
        return None
    return s[:-1]


def _clean_body(text: str) -> str:
    return html.unescape(_TAG_RE.sub("", text)).strip()


class NotificationMonitor:
    def __init__(self, on_event: Callable[[dict], None]) -> None:
        self._on_event = on_event
        self._stop = threading.Event()
        self._proc: Optional[subprocess.Popen] = None
        self._next_id = 1
        self._id_lock = threading.Lock()
        self._thread: Optional[threading.Thread] = None
        self._conn: Optional[Gio.DBusConnection] = None
        self._recent: dict = {}

    def next_id(self) -> int:
        with self._id_lock:
            val = self._next_id
            self._next_id += 1
            return val

    def create_test_notification(self, app_kind: str) -> dict:
        now_ms = int(time.time() * 1000)
        if app_kind == "chrome":
            return {
                "id": self.next_id(),
                "appName": "Google Chrome",
                "category": "chrome",
                "summary": "GitHub · PR #142 Ready",
                "body": "All CI checks passed on feat/corner-hud",
                "timestampMs": now_ms,
            }
        return {
            "id": self.next_id(),
            "appName": "Slack",
            "category": "slack",
            "summary": "#engineering · Alex",
            "body": "Hey, got 2 mins to review the deployment?",
            "timestampMs": now_ms,
        }

    def start(self) -> None:
        # Preferred: a dedicated D-Bus monitor connection. Fields arrive as typed values,
        # so there is no text parsing (quotes, multi-line bodies, markup all survive).
        if self._start_gio_monitor():
            return
        # Fallback for buses without the Monitoring interface: parse dbus-monitor output.
        self._thread = threading.Thread(target=self._run, name="dbus-notif", daemon=True)
        self._thread.start()

    def _start_gio_monitor(self) -> bool:
        try:
            address = Gio.dbus_address_get_for_bus_sync(Gio.BusType.SESSION, None)
            conn = Gio.DBusConnection.new_for_address_sync(
                address,
                Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT
                | Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION,
                None,
                None,
            )
            # If the bus ever drops us, never take the whole app down with it.
            conn.set_exit_on_close(False)
            # Must be installed before BecomeMonitor so no observed call is ever answered:
            # a monitor that sends anything is disconnected by the bus.
            conn.add_filter(self._monitor_filter)
            conn.call_sync(
                "org.freedesktop.DBus",
                "/org/freedesktop/DBus",
                "org.freedesktop.DBus.Monitoring",
                "BecomeMonitor",
                GLib.Variant("(asu)", ([_NOTIFY_RULE], 0)),
                None,
                Gio.DBusCallFlags.NONE,
                3000,
                None,
            )
        except GLib.Error:
            return False
        conn.connect("closed", self._on_monitor_closed)
        self._conn = conn
        return True

    def _monitor_filter(self, _conn, message: Gio.DBusMessage, incoming: bool):
        if not incoming:
            return message
        if message.get_message_type() != Gio.DBusMessageType.METHOD_CALL:
            return message  # e.g. the reply to BecomeMonitor, NameLost
        if message.get_member() == "Notify":
            body = message.get_body()
            # (susssasa{sv}i): read only the strings; hints may carry large image data.
            if body is not None and body.n_children() >= 5:
                try:
                    self._emit(
                        body.get_child_value(0).get_string(),
                        body.get_child_value(3).get_string(),
                        body.get_child_value(4).get_string(),
                    )
                except Exception:
                    pass
        return None  # drop every observed call so GDBus never auto-replies

    def _on_monitor_closed(self, *_args) -> None:
        self._conn = None
        if self._stop.is_set():
            return

        def retry() -> bool:
            if self._stop.is_set() or self._start_gio_monitor():
                return False
            return True  # keep retrying every few seconds

        GLib.timeout_add_seconds(3, retry)

    def stop(self) -> None:
        self._stop.set()
        conn = self._conn
        self._conn = None
        if conn is not None:
            try:
                conn.close_sync(None)
            except GLib.Error:
                pass
        proc = self._proc
        if proc is not None:
            try:
                proc.terminate()
            except OSError:
                pass

    def _emit(self, app_name: str, summary: str, body: str) -> None:
        app_name = app_name.strip()
        summary = summary.strip()
        body = _clean_body(body)
        if not app_name and not summary:
            return
        # Some desktops relay each notification through a proxy (e.g. a portal), so the
        # monitor sees the same Notify call twice. Drop repeats within a short window.
        now = time.monotonic()
        key = (app_name, summary, body)
        with self._id_lock:
            self._recent = {k: t for k, t in self._recent.items() if now - t < 2.0}
            if key in self._recent:
                return
            self._recent[key] = now
        self._on_event(
            {
                "id": self.next_id(),
                "appName": app_name or "Notification",
                "category": categorize_app(app_name, summary),
                "summary": summary or "New notification",
                "body": body,
                "timestampMs": int(time.time() * 1000),
            }
        )

    def _run(self) -> None:
        while not self._stop.is_set():
            try:
                proc = subprocess.Popen(
                    [
                        "dbus-monitor",
                        "--session",
                        "type='method_call',interface='org.freedesktop.Notifications',member='Notify'",
                    ],
                    stdout=subprocess.PIPE,
                    stderr=subprocess.DEVNULL,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    bufsize=1,
                )
                self._proc = proc
            except OSError:
                self._stop.wait(5.0)
                continue

            if proc.stdout is not None:
                self._parse_stream(proc.stdout)

            try:
                proc.terminate()
                proc.wait(timeout=1.0)
            except (OSError, subprocess.SubprocessError):
                pass
            self._proc = None

            if not self._stop.is_set():
                self._stop.wait(3.0)

    def _parse_stream(self, stream) -> None:
        active = False
        arg_index = 0
        in_multiline = False
        buf = ""
        app_name = ""
        summary = ""
        body = ""

        def reset() -> None:
            nonlocal active, arg_index, in_multiline, buf, app_name, summary, body
            active = False
            arg_index = 0
            in_multiline = False
            buf = ""
            app_name = ""
            summary = ""
            body = ""

        def finish_str(val: str) -> None:
            nonlocal arg_index, app_name, summary, body
            if arg_index == 0:
                app_name = val
            elif arg_index == 3:
                summary = val
            elif arg_index == 4:
                body = val
                self._emit(app_name, summary, body)
                reset()
                return
            arg_index += 1

        for raw_line in stream:
            if self._stop.is_set():
                break
            line = raw_line.rstrip("\r\n")

            if line.startswith("method call") and "member=Notify" in line:
                reset()
                active = True
                continue

            if not active:
                continue

            if not in_multiline and line and not line[0].isspace():
                if summary:
                    self._emit(app_name, summary, body)
                reset()
                continue

            if in_multiline:
                end_part = _strip_closing_quote(line)
                if end_part is not None:
                    buf += "\n" + end_part
                    in_multiline = False
                    completed = buf
                    buf = ""
                    finish_str(completed)
                else:
                    buf += "\n" + line
                continue

            trimmed = line.lstrip()
            if trimmed.startswith('string "'):
                rest = trimmed[len('string "') :]
                val = _strip_closing_quote(rest)
                if val is not None:
                    finish_str(val)
                else:
                    in_multiline = True
                    buf = rest
            elif trimmed.startswith("uint32 "):
                arg_index += 1
            elif trimmed.startswith("array ["):
                if summary:
                    self._emit(app_name, summary, body)
                reset()
