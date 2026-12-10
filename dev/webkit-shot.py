"""Dev-only: render a URL with WebKitGTK (the HUD's real engine) offscreen and save a PNG.
   python3 dev/webkit-shot.py <url> <width> <height> <out.png> [report.txt]"""
import os
import sys

# Same environment the HUD itself runs with (see perch/app.py).
os.environ.setdefault("GDK_BACKEND", "x11")
os.environ.setdefault("WEBKIT_DISABLE_DMABUF_RENDERER", "1")
os.environ.setdefault("WEBKIT_DISABLE_COMPOSITING_MODE", "1")

import gi

gi.require_version("Gtk", "3.0")
try:
    gi.require_version("WebKit2", "4.1")
except ValueError:
    gi.require_version("WebKit2", "4.0")
from gi.repository import GLib, Gtk, WebKit2  # noqa: E402

url, w, h, out = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), sys.argv[4]
report_path = sys.argv[5] if len(sys.argv) > 5 else None

win = Gtk.OffscreenWindow()
view = WebKit2.WebView()
view.get_settings().set_allow_file_access_from_file_urls(True)
view.get_settings().set_allow_universal_access_from_file_urls(True)
win.add(view)
win.set_size_request(w, h)
win.show_all()


def finish_report(v, res, _):
    if report_path:
        try:
            js = v.run_javascript_finish(res).get_js_value()
            open(report_path, "w").write(js.to_string())
        except Exception as e:  # noqa: BLE001
            open(report_path, "w").write(f"report error: {e}")
    Gtk.main_quit()


def snap():
    pix = win.get_pixbuf()
    pix.savev(out, "png", [], [])
    view.run_javascript(
        "(document.getElementById('overflow-report')||{}).textContent || 'NO REPORT'", None, finish_report, None
    )
    return False


def on_load(v, ev):
    if ev == WebKit2.LoadEvent.FINISHED:
        GLib.timeout_add(int(os.environ.get("SHOT_DELAY", "1800")), snap)


view.connect("load-changed", on_load)
view.load_uri(url)
GLib.timeout_add(15000, Gtk.main_quit)
Gtk.main()
