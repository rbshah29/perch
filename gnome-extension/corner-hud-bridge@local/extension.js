import Gio from "gi://Gio";
import { Extension } from "resource:///org/gnome/shell/extensions/extension.js";
import * as Main from "resource:///org/gnome/shell/ui/main.js";

const DBUS_IFACE = `
<node>
  <interface name="org.cornerhud.WindowBridge">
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
  </interface>
</node>
`;

export default class CornerHudBridgeExtension extends Extension {
  enable() {
    this._dbus = Gio.DBusExportedObject.wrapJSObject(DBUS_IFACE, this);
    this._dbus.export(Gio.DBus.session, "/org/cornerhud/WindowBridge");

    // Automatically keep Corner HUD above all windows & visible on all workspaces
    this._windowCreatedId = global.display.connect(
      "window-created",
      (_display, metaWindow) => {
        if (!metaWindow) return;
        const title = (metaWindow.get_title() || "").toLowerCase();
        if (title === "corner hud") {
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

      // Never match Corner HUD itself
      if (title === "corner hud" || wmClass.includes("corner-hud")) continue;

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
}
