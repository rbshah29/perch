"""Native GTK3 + WebKit2GTK transparent always-on-top HUD window."""

from __future__ import annotations

import json
import os
import shutil
import signal
import sys
import threading
from pathlib import Path
from typing import Any, Optional

# Must be set BEFORE importing GTK so XWayland gives always-on-top, rounded
# transparency, and edge snapping out of the box on Ubuntu GNOME Wayland.
if os.environ.get("PERCH_WAYLAND", "0") != "1":
    os.environ.setdefault("GDK_BACKEND", "x11")
os.environ.setdefault("WEBKIT_DISABLE_DMABUF_RENDERER", "1")

import cairo  # type: ignore  # noqa: E402
import gi  # type: ignore  # noqa: E402

gi.require_version("Gtk", "3.0")
gi.require_version("Gdk", "3.0")
try:
    gi.require_version("WebKit2", "4.1")
except ValueError:
    gi.require_version("WebKit2", "4.0")

from gi.repository import Gdk, GLib, Gtk, WebKit2  # type: ignore  # noqa: E402

from . import (  # noqa: E402
    antigravity,
    apps,
    claude,
    codex,
    devstatus,
    ipc,
    media,
    monitors,
    settings,
    shortcuts,
    toggles,
)
from .watchers import (  # noqa: E402
    Debouncer,
    DockerWatcher,
    MprisWatcher,
    PipeWireWatcher,
    PulseWatcher,
)
from .notifications import NotificationMonitor  # noqa: E402
from .system import SystemMonitor, detect_running_apps  # noqa: E402


# Sizes must match MIN_SIZE / DEFAULT_SIZE / MAX_WIDTH in ui/app.js
MIN_W = 304
MIN_H = 220
DEFAULT_W = 420
DEFAULT_H = 388
MAX_W = 720
PILL_MAX_W = 420
DEFAULT_MAX_H = 1200
PILL_H = 48
SNAP_MARGIN = 14
CORNER_MAGNET = 48

# Page ids (must match PAGE_DEFS in ui/app.js)
MEDIA_PAGE = "media"
DEV_PAGE = "dev"


def _migrate_from_corner_hud(data_dir: Path) -> None:
    """Perch used to be called Corner HUD: carry over saved settings (theme, dock, size) once."""
    old = Path.home() / ".local/share/corner-hud/webdata"
    if old.is_dir() and not data_dir.exists():
        try:
            shutil.copytree(old, data_dir)
        except OSError:
            pass


def _clamp(v: float, lo: float, hi: float) -> float:
    return max(lo, min(hi, v))


class PerchWindow(Gtk.Window):
    def __init__(self) -> None:
        super().__init__(type=Gtk.WindowType.TOPLEVEL)
        self.set_title("Perch")
        self.set_wmclass("perch", "Perch")
        self.set_decorated(False)
        self.set_resizable(True)
        self.set_keep_above(True)
        self.set_skip_taskbar_hint(True)
        self.set_skip_pager_hint(True)
        self.set_accept_focus(True)
        self.stick()

        # Enable RGBA transparency for rounded corners + outer green glow
        screen = self.get_screen()
        visual = screen.get_rgba_visual()
        if visual is not None and screen.is_composited():
            self.set_visual(visual)
        self.set_app_paintable(True)
        self.connect("draw", self._on_draw_clear)

        self._sys = SystemMonitor()
        self._is_pill = False
        self._target_pos: Optional[tuple[int, int]] = None  # where a collapse / expand should land
        self._pill_offset: Optional[int] = None  # pill's top, measured from the panel's top
        self._expanded_w = DEFAULT_W
        self._expanded_h = DEFAULT_H
        self._cur_w = DEFAULT_W
        self._cur_h = DEFAULT_H
        self._dock = {"edge": "right", "xRatio": 1.0, "yRatio": 0.0}
        self._programmatic_move = True
        self._snap_timer_id: Optional[int] = None
        self._last_pos: Optional[tuple[int, int]] = None

        self._apply_expanded_geometry_hints()
        self.set_default_size(DEFAULT_W, DEFAULT_H)
        self.resize(DEFAULT_W, DEFAULT_H)

        # Persistent WebKit storage (keeps localStorage dock/size/ghost/profile settings)
        data_dir = Path.home() / ".local/share/perch/webdata"
        cache_dir = Path.home() / ".cache/perch/webcache"
        _migrate_from_corner_hud(data_dir)
        data_dir.mkdir(parents=True, exist_ok=True)
        cache_dir.mkdir(parents=True, exist_ok=True)

        data_mgr = WebKit2.WebsiteDataManager(
            base_data_directory=str(data_dir),
            base_cache_directory=str(cache_dir),
        )
        web_ctx = WebKit2.WebContext.new_with_website_data_manager(data_mgr)
        self._web_ctx = web_ctx  # shared with the settings window (same localStorage)
        self._settings_win: Optional["SettingsWindow"] = None
        self._mon = monitors.Monitors()

        ucm = WebKit2.UserContentManager()
        ucm.register_script_message_handler("hud")
        ucm.connect("script-message-received::hud", self._on_js_message)

        try:
            self.webview = WebKit2.WebView(
                web_context=web_ctx, user_content_manager=ucm
            )
        except TypeError:
            self.webview = WebKit2.WebView.new_with_user_content_manager(ucm)

        self.webview.set_background_color(Gdk.RGBA(0.0, 0.0, 0.0, 0.0))
        settings = self.webview.get_settings()
        settings.set_allow_file_access_from_file_urls(True)
        settings.set_allow_universal_access_from_file_urls(True)
        settings.set_enable_write_console_messages_to_stdout(False)
        self.webview.connect("context-menu", lambda *_args: True)

        self.add(self.webview)
        self.webview.connect("enter-notify-event", self._on_pointer_crossing, True)
        self.webview.connect("leave-notify-event", self._on_pointer_crossing, False)
        self.connect("configure-event", self._on_configure)
        self.connect("destroy", self._on_destroy)

        ui_index = Path(__file__).resolve().parent / "ui" / "index.html"
        self.webview.load_uri(ui_index.as_uri())

        # Start background D-Bus notification & local socket IPC listeners
        self._notif_monitor = NotificationMonitor(self._on_dbus_notification)
        self._notif_monitor.start()

        self._ipc_server = ipc.ControlServer(self._on_ipc_command)
        self._ipc_server.start()

        # Event-driven refresh instead of polling. Watchers run only while their page is on
        # screen; each change invalidates a cache and pushes a fresh snapshot to the UI.
        self._view = {"page": "system", "pill": False}
        self._media_push = Debouncer(0.25, self._push_media)
        self._dev_push = Debouncer(0.4, self._push_dev)
        audio_cls = PulseWatcher if PulseWatcher(lambda: None).available else PipeWireWatcher
        self._audio_watch = audio_cls(self._on_media_change)
        self._mpris_watch = MprisWatcher(self._on_media_change)
        self._docker_watch = DockerWatcher(self._on_docker_change)

        # Ask GNOME Wayland bridge (if enabled) to pin HUD above all windows
        GLib.timeout_add(650, self._pin_wayland_once)

    def _max_allowed_height(self) -> int:
        wa = self._current_workarea()
        return max(MIN_H + 200, min(DEFAULT_MAX_H, wa.height - 2 * SNAP_MARGIN))

    def _apply_expanded_geometry_hints(self) -> None:
        geom = Gdk.Geometry()
        geom.min_width = MIN_W
        geom.min_height = MIN_H
        geom.max_width = MAX_W
        geom.max_height = self._max_allowed_height()
        self.set_geometry_hints(
            None,
            geom,
            Gdk.WindowHints.MIN_SIZE | Gdk.WindowHints.MAX_SIZE,
        )

    def _apply_pill_geometry_hints(self, width: int) -> None:
        geom = Gdk.Geometry()
        geom.min_width = width
        geom.max_width = width
        geom.min_height = PILL_H
        geom.max_height = PILL_H
        self.set_geometry_hints(
            None,
            geom,
            Gdk.WindowHints.MIN_SIZE | Gdk.WindowHints.MAX_SIZE,
        )

    def _pin_wayland_once(self) -> bool:
        threading.Thread(target=apps.pin_window_via_gnome_bridge, daemon=True).start()
        return False

    def _on_draw_clear(self, _widget: Gtk.Widget, cr: cairo.Context) -> bool:
        cr.save()
        cr.set_operator(cairo.OPERATOR_SOURCE)
        cr.set_source_rgba(0.0, 0.0, 0.0, 0.0)
        cr.paint()
        cr.restore()
        return False

    def _eval_js(self, script: str, view: Optional[WebKit2.WebView] = None) -> None:
        target = view or self.webview

        def _run() -> bool:
            try:
                target.run_javascript(script, None, None, None)
            except Exception:
                if hasattr(target, "evaluate_javascript"):
                    try:
                        target.evaluate_javascript(script, -1, None, None, None, None)
                    except Exception:
                        pass
            return False

        GLib.idle_add(_run)

    def _emit_event(self, event_name: str, payload: Any) -> None:
        encoded_name = json.dumps(event_name)
        encoded_payload = json.dumps(payload)
        self._eval_js(
            f"window.__hudEmit && window.__hudEmit({encoded_name}, {encoded_payload});"
        )

    def _reply_js(self, req_id: int, ok: bool, data: Any, view: Optional[WebKit2.WebView] = None) -> None:
        encoded = json.dumps(data)
        self._eval_js(
            f"window.__hudResolve && window.__hudResolve({req_id}, {'true' if ok else 'false'}, {encoded});",
            view,
        )

    # ---------- Settings window ----------

    def open_settings(self) -> bool:
        if self._settings_win is None:
            self._settings_win = SettingsWindow(self)
            self._settings_win.connect("destroy", self._on_settings_closed)
            self._settings_win.show_all()
        self._settings_win.present()
        return False

    def _on_settings_closed(self, *_args: Any) -> None:
        self._settings_win = None
        self._emit_event("hud:settings-window", False)

    def _on_settings_message(self, _ucm: WebKit2.UserContentManager, js_result: Any) -> None:
        win = self._settings_win
        if win is None:
            return
        try:
            js_val = js_result.get_js_value()
            msg = json.loads(js_val.to_string() if js_val is not None else "")
        except Exception:
            return
        req_id = int(msg.get("id", 0))
        cmd = str(msg.get("cmd", ""))
        args = msg.get("args") or {}
        if cmd == "close_window":
            win.destroy()
            return
        if cmd == "set_ghost":
            self._emit_event("hud:ghost", bool(args.get("on")))
            self._reply_js(req_id, True, None, win.webview)
            return
        if cmd == "dock_window":
            dock = self._apply_dock(
                str(args.get("edge", "right")),
                float(args.get("xRatio", 1.0)),
                float(args.get("yRatio", 0.0)),
            )
            self._emit_event("hud:dock-changed", dock)
            self._reply_js(req_id, True, dock, win.webview)
            return
        if cmd == "trigger_test_notification":
            self._emit_test_notification(str(args.get("appKind", "slack")))
            self._reply_js(req_id, True, None, win.webview)
            return
        if cmd not in SETTINGS_WINDOW_CMDS:
            if req_id:
                self._reply_js(req_id, False, f"Not available here: {cmd}", win.webview)
            return
        threading.Thread(
            target=self._handle_async_cmd, args=(req_id, cmd, args, win.webview), daemon=True
        ).start()

    def _emit_test_notification(self, app_kind: str) -> None:
        self._emit_event("hud:notification", self._notif_monitor.create_test_notification(app_kind))

    # ---------- Change watchers ----------

    def _set_view(self, page: str, pill: bool) -> None:
        self._view = {"page": page, "pill": pill}
        media_on = not pill and page == MEDIA_PAGE
        dev_on = not pill and page == DEV_PAGE
        if media_on:
            self._audio_watch.start()
            self._mpris_watch.start()
        else:
            self._audio_watch.stop()
            self._mpris_watch.stop()
            self._media_push.cancel()
            media.invalidate_cache()
        if dev_on:
            self._docker_watch.start()
        else:
            self._docker_watch.stop()
            self._dev_push.cancel()
            devstatus.invalidate_docker_cache()

    def _media_watched(self) -> bool:
        return self._audio_watch.alive and self._mpris_watch.alive

    def _on_media_change(self) -> None:
        media.invalidate_cache()
        self._media_push()

    def _on_docker_change(self) -> None:
        devstatus.invalidate_docker_cache()
        self._dev_push()

    def _push_media(self) -> None:
        if self._view["page"] == MEDIA_PAGE and not self._view["pill"]:
            self._emit_event("hud:media", media.get_media_and_audio())

    def _push_dev(self) -> None:
        if self._view["page"] == DEV_PAGE and not self._view["pill"]:
            self._emit_event(
                "hud:dev", devstatus.get_dev_status(trust_docker_cache=self._docker_watch.alive)
            )

    def _on_dbus_notification(self, event: dict) -> None:
        self._emit_event("hud:notification", event)

    def _on_ipc_command(self, cmd: str) -> None:
        if cmd == "quit":
            GLib.idle_add(self.destroy)
            return
        if cmd == "settings":
            GLib.idle_add(self.open_settings)
            return
        self._emit_event("hud:control", cmd)

    # ---------- Window Sizing & Edge/Corner Magnetic Docking ----------

    def _current_workarea(self) -> Gdk.Rectangle:
        display = self.get_display()
        gdk_win = self.get_window()
        monitor = (
            display.get_monitor_at_window(gdk_win)
            if gdk_win is not None
            else display.get_primary_monitor()
        )
        if monitor is None and display.get_n_monitors() > 0:
            monitor = display.get_monitor(0)
        if monitor is not None:
            return monitor.get_workarea()
        rect = Gdk.Rectangle()
        rect.x, rect.y, rect.width, rect.height = 0, 32, 1920, 1048
        return rect

    def _apply_dock(self, edge: str, x_ratio: float, y_ratio: float) -> dict:
        self._dock = {
            "edge": edge if edge in ("top", "right", "bottom", "left") else "right",
            "xRatio": _clamp(float(x_ratio), 0.0, 1.0),
            "yRatio": _clamp(float(y_ratio), 0.0, 1.0),
        }
        self._programmatic_move = True
        self._target_pos = None
        self._pill_offset = None  # placed somewhere new: forget where the pill sat in the panel

        # 1. Native GNOME Wayland bridge if active
        moved_by_bridge = apps.dock_window_via_gnome_bridge(
            self._dock["edge"], self._dock["xRatio"], self._dock["yRatio"], SNAP_MARGIN
        )

        # 2. Direct GTK3 positioning (respects monitor workarea / Ubuntu dock & top bar)
        if not moved_by_bridge:
            wa = self._current_workarea()
            min_x = wa.x + SNAP_MARGIN
            max_x = max(min_x, wa.x + wa.width - self._cur_w - SNAP_MARGIN)
            min_y = wa.y + SNAP_MARGIN
            max_y = max(min_y, wa.y + wa.height - self._cur_h - SNAP_MARGIN)

            x = min_x + (max_x - min_x) * self._dock["xRatio"]
            y = min_y + (max_y - min_y) * self._dock["yRatio"]

            if self._dock["edge"] == "left":
                x = min_x
            elif self._dock["edge"] == "right":
                x = max_x
            elif self._dock["edge"] == "top":
                y = min_y
            elif self._dock["edge"] == "bottom":
                y = max_y

            self.move(int(round(x)), int(round(y)))
            self._last_pos = (int(round(x)), int(round(y)))

        self.set_keep_above(True)
        self.stick()

        def _clear_flag() -> bool:
            self._programmatic_move = False
            return False

        GLib.timeout_add(360, _clear_flag)
        return self._dock

    def _snap_to_nearest_edge_or_corner(self) -> bool:
        self._snap_timer_id = None
        if self._programmatic_move:
            return False

        px, py = self.get_position()
        wa = self._current_workarea()
        min_x = wa.x + SNAP_MARGIN
        max_x = max(min_x, wa.x + wa.width - self._cur_w - SNAP_MARGIN)
        min_y = wa.y + SNAP_MARGIN
        max_y = max(min_y, wa.y + wa.height - self._cur_h - SNAP_MARGIN)

        d_left = abs(px - min_x)
        d_right = abs(px - max_x)
        d_top = abs(py - min_y)
        d_bottom = abs(py - max_y)
        min_dist = min(d_left, d_right, d_top, d_bottom)

        target_x = _clamp(px, min_x, max_x)
        target_y = _clamp(py, min_y, max_y)

        if min_dist == d_left:
            edge = "left"
            target_x = min_x
            if d_top <= CORNER_MAGNET:
                target_y = min_y
            elif d_bottom <= CORNER_MAGNET:
                target_y = max_y
        elif min_dist == d_right:
            edge = "right"
            target_x = max_x
            if d_top <= CORNER_MAGNET:
                target_y = min_y
            elif d_bottom <= CORNER_MAGNET:
                target_y = max_y
        elif min_dist == d_top:
            edge = "top"
            target_y = min_y
            if d_left <= CORNER_MAGNET:
                target_x = min_x
            elif d_right <= CORNER_MAGNET:
                target_x = max_x
        else:
            edge = "bottom"
            target_y = max_y
            if d_left <= CORNER_MAGNET:
                target_x = min_x
            elif d_right <= CORNER_MAGNET:
                target_x = max_x

        span_x = max(1, max_x - min_x)
        span_y = max(1, max_y - min_y)
        x_ratio = (target_x - min_x) / span_x
        y_ratio = (target_y - min_y) / span_y

        dock = self._apply_dock(edge, x_ratio, y_ratio)
        self._emit_event("hud:dock-changed", dock)
        return False

    def _on_configure(self, _widget: Gtk.Widget, event: Gdk.EventConfigure) -> bool:
        pos = (event.x, event.y)
        size_changed = (event.width != self._cur_w) or (event.height != self._cur_h)

        if size_changed and not self._is_pill:
            clamped_w = int(_clamp(event.width, MIN_W, MAX_W))
            clamped_h = int(_clamp(event.height, MIN_H, self._max_allowed_height()))
            self._cur_w = clamped_w
            self._cur_h = clamped_h
            self._expanded_w = clamped_w
            self._expanded_h = clamped_h
            self._emit_event("hud:size-changed", {"width": clamped_w, "height": clamped_h})

        if self._programmatic_move:
            self._last_pos = pos
            # The window manager may have clamped the move using the old height: ask again now
            # that the new size is in place (once, so a refusal can't loop).
            target, at_size = self._target_pos, event.height == self._cur_h
            if target is not None and at_size:
                self._target_pos = None
                if pos != target:
                    self.move(*target)
            return False

        if pos != self._last_pos or size_changed:
            self._last_pos = pos
            if self._snap_timer_id is not None:
                GLib.source_remove(self._snap_timer_id)
            self._snap_timer_id = GLib.timeout_add(280, self._snap_to_nearest_edge_or_corner)
        return False

    def _on_pointer_crossing(
        self, _widget: Gtk.Widget, event: Gdk.EventCrossing, inside: bool
    ) -> bool:
        """Tell the UI when the cursor enters or leaves (WebKitGTK sends the page no mouseleave)."""
        # A grab (dragging or resizing the window) also reports a leave, but the cursor is still here.
        if event.mode != Gdk.CrossingMode.GRAB and event.detail != Gdk.NotifyType.INFERIOR:
            self._emit_event("hud:pointer", inside)
        return False

    def _pointer_root_pos(self) -> Optional[tuple[int, int]]:
        display = self.get_display()
        seat = display.get_default_seat()
        pointer = seat.get_pointer() if seat is not None else None
        if pointer is None:
            return None
        _screen, rx, ry = pointer.get_position()
        return int(rx), int(ry)

    def _start_native_drag(self) -> None:
        pos = self._pointer_root_pos()
        if pos is not None:
            self.begin_move_drag(1, pos[0], pos[1], Gdk.CURRENT_TIME)

    def _start_native_resize(self, edge: str = "se") -> None:
        if self._is_pill:
            return
        pos = self._pointer_root_pos()
        if pos is not None:
            gdk_edge = Gdk.WindowEdge.SOUTH if edge == "s" else Gdk.WindowEdge.SOUTH_EAST
            self.begin_resize_drag(gdk_edge, 1, pos[0], pos[1], Gdk.CURRENT_TIME)

    def _set_expanded_size(self, width: int, height: int) -> dict:
        w = int(_clamp(width, MIN_W, MAX_W))
        h = int(_clamp(height, MIN_H, self._max_allowed_height()))
        self._expanded_w = w
        self._expanded_h = h
        if not self._is_pill:
            self._cur_w = w
            self._cur_h = h
            self._programmatic_move = True
            self._apply_expanded_geometry_hints()
            self.resize(w, h)
            self._apply_dock(self._dock["edge"], self._dock["xRatio"], self._dock["yRatio"])
        return {"width": w, "height": h}

    def _place_window(self, x: int, y: int, w: int, h: int) -> None:
        """Position and size in one request, so the window doesn't visibly jump between the two."""
        gdk_win = self.get_window()
        if gdk_win is None:
            self.move(x, y)
            return
        # GTK applies new size limits later; the window manager needs them before this request.
        geom = Gdk.Geometry()
        geom.min_width = geom.max_width = w
        geom.min_height = geom.max_height = h
        gdk_win.set_geometry_hints(geom, Gdk.WindowHints.MIN_SIZE | Gdk.WindowHints.MAX_SIZE)
        gdk_win.move_resize(x, y, w, h)

    def _set_pill_size(self, is_pill: bool) -> None:
        """Collapse / expand in place: the pill sits where the panel's header was (or its bottom
        edge, when docked to the bottom), and expanding puts the panel back where it came from."""
        if is_pill == self._is_pill:
            return
        self._is_pill = is_pill
        self._programmatic_move = True
        x, y = self.get_position()
        wa = self._current_workarea()
        min_y = wa.y + SNAP_MARGIN
        offset = self._pill_offset
        if offset is None:
            at_bottom = self._dock["edge"] == "bottom" or self._dock["yRatio"] >= 0.99
            offset = self._expanded_h - PILL_H if at_bottom else 0
        offset = int(_clamp(offset, 0, self._expanded_h - PILL_H))
        old_w = self._cur_w
        if is_pill:
            self._cur_w = min(self._expanded_w, PILL_MAX_W)
            self._cur_h = PILL_H
            self._apply_pill_geometry_hints(self._cur_w)
            self.resize(self._cur_w, PILL_H)
        else:
            self._cur_w = self._expanded_w
            self._cur_h = self._expanded_h
            self._apply_expanded_geometry_hints()
            self.resize(self._cur_w, self._cur_h)

        if self._cur_w != old_w:
            # A wide panel collapses to a narrower pill: keep the docked side where it was.
            min_x = wa.x + SNAP_MARGIN
            max_x = max(min_x, wa.x + wa.width - self._cur_w - SNAP_MARGIN)
            x = int(round(min_x + (max_x - min_x) * self._dock["xRatio"]))
        max_y = max(min_y, wa.y + wa.height - self._cur_h - SNAP_MARGIN)
        new_y = int(_clamp(y + offset if is_pill else y - offset, min_y, max_y))
        # Near the bottom of the screen the panel opens upwards: remember where the pill was in it.
        self._pill_offset = new_y - y if is_pill else y - new_y
        # Same place, new height: the ratio is a share of the free space, so it changes too.
        self._dock["yRatio"] = (new_y - min_y) / max(1, max_y - min_y)
        # Moved directly, not through the bridge: that would place it using the old height.
        self._place_window(x, new_y, self._cur_w, self._cur_h)
        self._target_pos = (x, new_y)
        self._last_pos = (x, new_y)

        def _clear_flag() -> bool:
            self._programmatic_move = False
            self._target_pos = None
            return False

        GLib.timeout_add(360, _clear_flag)

    # ---------- JS -> Python RPC Dispatcher ----------

    def _on_js_message(self, _ucm: WebKit2.UserContentManager, js_result: Any) -> None:
        try:
            js_val = js_result.get_js_value()
            raw = js_val.to_string() if js_val is not None else ""
            msg = json.loads(raw)
        except Exception:
            return

        req_id = int(msg.get("id", 0))
        cmd = str(msg.get("cmd", ""))
        args = msg.get("args") or {}

        # UI-thread GTK commands
        if cmd == "start_drag":
            self._start_native_drag()
            if req_id:
                self._reply_js(req_id, True, None)
            return
        if cmd == "start_resize":
            self._start_native_resize(str(args.get("edge", "se")))
            if req_id:
                self._reply_js(req_id, True, None)
            return
        if cmd == "set_size":
            res = self._set_expanded_size(
                int(args.get("width", DEFAULT_W)), int(args.get("height", DEFAULT_H))
            )
            if req_id:
                self._reply_js(req_id, True, res)
            return
        if cmd == "set_pill":
            self._set_pill_size(bool(args.get("pill", False)))
            if req_id:
                self._reply_js(req_id, True, self._dock)
            return
        if cmd == "dock_window":
            dock = self._apply_dock(
                str(args.get("edge", "right")),
                float(args.get("xRatio", 1.0)),
                float(args.get("yRatio", 0.0)),
            )
            if req_id:
                self._reply_js(req_id, True, dock)
            return
        if cmd == "set_view":
            self._set_view(str(args.get("page", "")), bool(args.get("pill", False)))
            if req_id:
                self._reply_js(req_id, True, None)
            return
        if cmd == "close_window":
            self.destroy()
            return
        if cmd == "open_settings":
            self.open_settings()
            if req_id:
                self._reply_js(req_id, True, None)
            return
        # Background worker thread for I/O / subprocess commands
        threading.Thread(
            target=self._handle_async_cmd, args=(req_id, cmd, args), daemon=True
        ).start()

    def _handle_async_cmd(
        self, req_id: int, cmd: str, args: dict, view: Optional[WebKit2.WebView] = None
    ) -> None:
        try:
            if cmd == "get_system_stats":
                res: Any = self._sys.snapshot()
                self._mon.sample_disk()
            elif cmd == "get_metrics":
                ids = args.get("ids")
                res = self._mon.collect(
                    [str(i) for i in ids] if isinstance(ids, list) else [], args.get("config")
                )
            elif cmd == "get_monitor_catalog":
                res = monitors.catalog()
            elif cmd == "get_running_apps":
                res = detect_running_apps()
            elif cmd == "get_shortcuts":
                res = shortcuts.get_shortcuts_for_ui()
            elif cmd == "get_claude_usage":
                res = claude.scan_claude_usage(
                    args.get("profile"), force=bool(args.get("force", False))
                )
            elif cmd == "get_codex_usage":
                res = codex.scan_codex_usage(force=bool(args.get("force", False)))
            elif cmd == "get_antigravity_status":
                res = antigravity.scan_antigravity(force=bool(args.get("force", False)))
            elif cmd == "detect_ai_tools":
                res = {"codex": codex.is_installed(), "antigravity": antigravity.is_installed()}
            elif cmd == "get_settings":
                res = settings.load_settings()
            elif cmd == "save_settings":
                res = settings.save_settings(args.get("settings"))
                if view is not None and view is not self.webview:
                    self._emit_event("hud:settings", res["settings"])  # apply live in the HUD
            elif cmd == "focus_or_launch_app":
                res = apps.focus_or_launch(str(args.get("appId", "")))
            elif cmd == "check_gnome_bridge":
                res = apps.is_gnome_bridge_active()
            elif cmd == "install_gnome_bridge":
                code = apps.install_gnome_bridge()
                res = {"ok": code == 0, "active": apps.is_gnome_bridge_active()}
            elif cmd == "get_quick_toggles":
                res = toggles.get_quick_toggles()
            elif cmd == "cycle_power_profile":
                res = toggles.cycle_power_profile()
            elif cmd == "get_media_audio":
                res = media.get_media_and_audio_cached(self._media_watched())
            elif cmd == "media_action":
                res = media.media_action(str(args.get("action", "")))
            elif cmd == "toggle_mic_mute":
                res = media.toggle_mic_mute()
            elif cmd == "toggle_output_mute":
                res = media.toggle_output_mute()
            elif cmd == "set_volume":
                res = media.set_output_volume(int(args.get("percent", 0)))
            elif cmd == "set_audio_output":
                res = media.set_audio_output(str(args.get("name", "")))
            elif cmd == "get_dev_status":
                raw_ports = args.get("ports")
                watched = [int(p) for p in raw_ports] if isinstance(raw_ports, list) else None
                res = devstatus.get_dev_status(watched, trust_docker_cache=self._docker_watch.alive)
            elif cmd == "open_local_port":
                res = devstatus.open_local_port(int(args.get("port", 3000)))
            elif cmd == "docker_action":
                res = devstatus.docker_container_action(
                    str(args.get("id", "")), str(args.get("action", "restart"))
                )
            else:
                raise ValueError(f"Unknown command: {cmd}")
            if req_id:
                self._reply_js(req_id, True, res, view)
        except Exception as exc:
            if req_id:
                self._reply_js(req_id, False, str(exc), view)

    def _on_destroy(self, *_args: Any) -> None:
        if self._settings_win is not None:
            self._settings_win.destroy()
        self._audio_watch.stop()
        self._mpris_watch.stop()
        self._docker_watch.stop()
        self._media_push.cancel()
        self._dev_push.cancel()
        self._notif_monitor.stop()
        self._ipc_server.stop()
        Gtk.main_quit()


SETTINGS_WINDOW_CMDS = {
    "get_settings",
    "save_settings",
    "detect_ai_tools",
    "get_monitor_catalog",
}


class SettingsWindow(Gtk.Window):
    """An ordinary desktop window for settings; shares the HUD's web storage and Python side."""

    def __init__(self, hud: PerchWindow) -> None:
        super().__init__(type=Gtk.WindowType.TOPLEVEL)
        self.set_title("Perch Settings")
        self.set_wmclass("perch-settings", "Perch")
        self.set_icon_name("perch")
        self.set_default_size(720, 800)
        self.set_position(Gtk.WindowPosition.CENTER)

        ucm = WebKit2.UserContentManager()
        ucm.register_script_message_handler("hud")
        ucm.connect("script-message-received::hud", hud._on_settings_message)
        try:
            self.webview = WebKit2.WebView(web_context=hud._web_ctx, user_content_manager=ucm)
        except TypeError:
            self.webview = WebKit2.WebView.new_with_user_content_manager(ucm)
        ws = self.webview.get_settings()
        ws.set_allow_file_access_from_file_urls(True)
        ws.set_allow_universal_access_from_file_urls(True)
        self.webview.connect("context-menu", lambda *_args: True)
        self.add(self.webview)
        page = Path(__file__).resolve().parent / "ui" / "settings.html"
        self.webview.load_uri(page.as_uri())


def run_gui(open_settings: bool = False) -> int:
    win = PerchWindow()
    if open_settings:
        GLib.timeout_add(400, win.open_settings)

    def _sig_quit(*_args: Any) -> bool:
        win.destroy()
        return False

    try:
        GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signal.SIGINT, _sig_quit)
        GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signal.SIGTERM, _sig_quit)
    except Exception:
        signal.signal(signal.SIGINT, signal.SIG_DFL)

    win.show_all()
    Gtk.main()
    return 0


if __name__ == "__main__":
    sys.exit(run_gui())
