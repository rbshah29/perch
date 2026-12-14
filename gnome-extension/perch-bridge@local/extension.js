import Gio from "gi://Gio";
import GLib from "gi://GLib";
import Shell from "gi://Shell";
import { Extension } from "resource:///org/gnome/shell/extensions/extension.js";
import * as Main from "resource:///org/gnome/shell/ui/main.js";

Gio._promisify(Shell.Screenshot.prototype, "pick_color");

const DBUS_IFACE = `
<node>
  <interface name="org.perch.WindowBridge">
    <method name="Ping">
      <arg type="s" direction="out" name="reply"/>
    </method>
    <method name="ListWindows">
      <arg type="as" direction="out" name="windows"/>
    </method>
    <method name="FocusApp">
      <arg type="as" direction="in" name="patterns"/>
      <arg type="b" direction="out" name="focused"/>
    </method>
    <method name="PinHud">
      <arg type="s" direction="in" name="title"/>
      <arg type="b" direction="out" name="pinned"/>
    </method>
    <method name="DockHud">
      <arg type="s" direction="in" name="title"/>
      <arg type="s" direction="in" name="edge"/>
      <arg type="d" direction="in" name="xRatio"/>
      <arg type="d" direction="in" name="yRatio"/>
      <arg type="i" direction="in" name="margin"/>
      <arg type="b" direction="out" name="moved"/>
    </method>
    <method name="SampleBackdrop">
      <arg type="s" direction="in" name="title"/>
      <arg type="d" direction="out" name="luminance"/>
    </method>
  </interface>
</node>
`;

export default class PerchBridgeExtension extends Extension {
  enable() {
    this._dbus = Gio.DBusExportedObject.wrapJSObject(DBUS_IFACE, this);
    this._dbus.export(Gio.DBus.session, "/org/perch/WindowBridge");

    // Automatically keep Perch above all windows & visible on all workspaces
    this._windowCreatedId = global.display.connect(
      "window-created",
      (_display, metaWindow) => {
        if (!metaWindow) return;
        const title = (metaWindow.get_title() || "").toLowerCase();
        if (title === "perch") {
          metaWindow.make_above();
          metaWindow.stick();
        }
      }
    );
  }

  disable() {
    if (this._windowCreatedId) {
      global.display.disconnect(this._windowCreatedId);
      this._windowCreatedId = null;
    }
    if (this._dbus) {
      this._dbus.unexport();
      this._dbus = null;
    }
  }

  Ping() {
    return "pong";
  }

  ListWindows() {
    const out = [];
    for (const actor of global.get_window_actors()) {
      const win = actor.get_meta_window();
      if (!win || win.is_skip_taskbar()) continue;
      out.push(
        `${win.get_wm_class() || ""} | ${win.get_wm_class_instance() || ""} | ${win.get_gtk_application_id() || ""} | ${win.get_title() || ""}`
      );
    }
    return out;
  }

  FocusApp(patterns) {
    const needles = (patterns || []).map((p) => String(p).toLowerCase());
    const actors = global.get_window_actors();

    const matches = [];
    for (const actor of actors) {
      const win = actor.get_meta_window();
      if (!win || win.is_skip_taskbar()) continue;

      const wmClass = (win.get_wm_class() || "").toLowerCase();
      const wmInst = (win.get_wm_class_instance() || "").toLowerCase();
      const gtkAppId = (win.get_gtk_application_id() || "").toLowerCase();
      const title = (win.get_title() || "").toLowerCase();

      // Never match Perch itself
      if (title === "perch" || wmClass.includes("perch")) continue;

      const classMatch = needles.some(
        (n) => wmClass.includes(n) || wmInst.includes(n) || gtkAppId.includes(n)
      );
      const titleMatch = needles.some((n) => title.includes(n));

      if (classMatch || titleMatch) {
        matches.push({
          win,
          priority: classMatch ? 2 : 1,
          userTime: win.get_user_time ? win.get_user_time() : 0,
        });
      }
    }

    if (matches.length === 0) return false;

    // Prefer exact class/app-id match, then most recently used window
    matches.sort((a, b) => b.priority - a.priority || b.userTime - a.userTime);
    const target = matches[0].win;
    const now = global.get_current_time();

    if (target.minimized) {
      target.unminimize();
    }

    const ws = target.get_workspace();
    if (ws) {
      ws.activate_with_focus(target, now);
    }
    target.raise();
    Main.activateWindow(target, now);
    return true;
  }

  _findWindowByTitle(title) {
    const needle = String(title || "").toLowerCase();
    for (const actor of global.get_window_actors()) {
      const win = actor.get_meta_window();
      if (!win) continue;
      if ((win.get_title() || "").toLowerCase() === needle) {
        return win;
      }
    }
    return null;
  }

  PinHud(title) {
    const win = this._findWindowByTitle(title);
    if (!win) return false;
    win.make_above();
    win.stick();
    return true;
  }

  DockHud(title, edge, xRatio, yRatio, margin) {
    const win = this._findWindowByTitle(title);
    if (!win) return false;

    const monIdx = win.get_monitor();
    const workArea = Main.layoutManager.getWorkAreaForMonitor(monIdx);
    const rect = win.get_frame_rect();
    const pad = Math.max(0, Number(margin) || 14);

    const minX = workArea.x + pad;
    const maxX = Math.max(minX, workArea.x + workArea.width - rect.width - pad);
    const minY = workArea.y + pad;
    const maxY = Math.max(minY, workArea.y + workArea.height - rect.height - pad);

    const xr = Math.max(0, Math.min(1, Number(xRatio) || 0));
    const yr = Math.max(0, Math.min(1, Number(yRatio) || 0));

    let x = minX + (maxX - minX) * xr;
    let y = minY + (maxY - minY) * yr;

    if (edge === "left") x = minX;
    else if (edge === "right") x = maxX;
    else if (edge === "top") y = minY;
    else if (edge === "bottom") y = maxY;

    win.move_frame(true, Math.round(x), Math.round(y));
    win.make_above();
    win.stick();
    return true;
  }

  // Average luminance (0 = black, 1 = white) of the screen just outside the HUD window, so the
  // HUD can pick ink that reads on whatever is behind it. -1 when it can't tell.
  async SampleBackdropAsync([title], invocation) {
    let lum = -1;
    try {
      lum = await this._sampleAround(this._findWindowByTitle(title));
    } catch (e) {
      lum = -1;
    }
    invocation.return_value(new GLib.Variant("(d)", [lum]));
  }

  async _sampleAround(win) {
    if (!win) return -1;
    const r = win.get_frame_rect();
    const mon = Main.layoutManager.monitors[win.get_monitor()];
    if (!mon) return -1;
    const gap = 6;
    const xs = [r.x + r.width * 0.2, r.x + r.width * 0.5, r.x + r.width * 0.8];
    const ys = [r.y + r.height * 0.25, r.y + r.height * 0.5, r.y + r.height * 0.75];
    const points = [
      ...xs.map((x) => [x, r.y - gap]),
      ...xs.map((x) => [x, r.y + r.height + gap]),
      ...ys.map((y) => [r.x - gap, y]),
      ...ys.map((y) => [r.x + r.width + gap, y]),
    ].filter(
      ([x, y]) => x >= mon.x && y >= mon.y && x < mon.x + mon.width && y < mon.y + mon.height
    );
    if (!points.length) return -1;

    const shooter = new Shell.Screenshot();
    const lin = (c) => {
      const v = c / 255;
      return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    };
    let sum = 0;
    let n = 0;
    for (const [x, y] of points) {
      const [color] = await shooter.pick_color(Math.round(x), Math.round(y));
      if (!color) continue;
      sum += 0.2126 * lin(color.red) + 0.7152 * lin(color.green) + 0.0722 * lin(color.blue);
      n += 1;
    }
    return n ? sum / n : -1;
  }
}
