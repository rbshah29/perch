"""Focus-or-Launch shortcuts, GNOME Wayland bridge helpers, and autostart management."""

from __future__ import annotations

import os
import shutil
import subprocess
from pathlib import Path
from typing import List, Optional, Tuple

from . import shortcuts


def _run_gdbus(method: str, *extra_args: str) -> Tuple[bool, str]:
    try:
        proc = subprocess.run(
            [
                "gdbus",
                "call",
                "--session",
                "--dest",
                "org.gnome.Shell",
                "--object-path",
                "/org/perch/WindowBridge",
                "--method",
                f"org.perch.WindowBridge.{method}",
                *extra_args,
            ],
            capture_output=True,
            text=True,
            timeout=1.5,
            check=False,
        )
        return proc.returncode == 0, proc.stdout
    except (OSError, subprocess.SubprocessError):
        return False, ""


def is_gnome_bridge_active() -> bool:
    ok, out = _run_gdbus("Ping")
    return ok and "pong" in out


def pin_window_via_gnome_bridge() -> None:
    _run_gdbus("PinHud", "Perch")


def dock_window_via_gnome_bridge(
    edge: str, x_ratio: float, y_ratio: float, margin: int = 14
) -> bool:
    xr = max(0.0, min(1.0, float(x_ratio)))
    yr = max(0.0, min(1.0, float(y_ratio)))
    ok, out = _run_gdbus("DockHud", "Perch", edge, f"{xr:.4f}", f"{yr:.4f}", str(int(margin)))
    return ok and "true" in out


def sample_backdrop() -> Optional[float]:
    """Luminance (0..1) of the desktop just around the HUD, or None if the bridge can't tell."""
    ok, out = _run_gdbus("SampleBackdrop", "Perch")
    if not ok:
        return None
    try:
        lum = float(out.strip().strip("(),"))
    except ValueError:
        return None
    return lum if 0.0 <= lum <= 1.0 else None


def _try_gnome_bridge_focus(wm_patterns: List[str], title_patterns: List[str]) -> bool:
    combined: List[str] = []
    for p in wm_patterns + title_patterns:
        quoted = f"'{p}'"
        if quoted not in combined:
            combined.append(quoted)
    ok, out = _run_gdbus("FocusApp", f"[{', '.join(combined)}]")
    return ok and "true" in out


def _try_wmctrl_focus(wm_patterns: List[str], title_patterns: List[str]) -> bool:
    if shutil.which("wmctrl") is None:
        return False
    try:
        proc = subprocess.run(
            ["wmctrl", "-lx"], capture_output=True, text=True, timeout=1.5, check=False
        )
    except (OSError, subprocess.SubprocessError):
        return False
    if proc.returncode != 0:
        return False

    matched_id: Optional[str] = None
    for line in proc.stdout.splitlines():
        parts = line.split()
        if len(parts) < 4:
            continue
        win_id = parts[0]
        wm_class = parts[2].lower()
        title = " ".join(parts[4:]).lower()

        if title == "perch" or "perch" in wm_class:
            continue

        if any(p in wm_class for p in wm_patterns):
            matched_id = win_id
            break
        if matched_id is None and any(p in title for p in title_patterns):
            matched_id = win_id

    if not matched_id:
        return False

    subprocess.run(
        ["wmctrl", "-i", "-r", matched_id, "-b", "remove,hidden,shaded"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        check=False,
    )
    res = subprocess.run(
        ["wmctrl", "-i", "-a", matched_id],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        check=False,
    )
    if shutil.which("xdotool"):
        subprocess.run(
            ["xdotool", "windowactivate", matched_id],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
        )
    return res.returncode == 0


def _try_gtk_launch(desktop_ids: List[str]) -> bool:
    if shutil.which("gtk-launch") is None:
        return False
    for desktop_id in desktop_ids:
        res = subprocess.run(
            ["gtk-launch", desktop_id],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
        )
        if res.returncode == 0:
            return True
    return False


def _try_direct_launch(launch_cmds: List[List[str]]) -> bool:
    for cmd in launch_cmds:
        if not cmd:
            continue
        exe = cmd[0]
        if shutil.which(exe) is None and not (os.path.isfile(exe) and os.access(exe, os.X_OK)):
            continue
        try:
            subprocess.Popen(
                cmd,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                start_new_session=True,
            )
            return True
        except OSError:
            continue
    return False


def focus_or_launch(app_id: str) -> str:
    spec = shortcuts.get_spec(app_id)
    if not spec:
        raise ValueError(f"Unknown app shortcut: {app_id}")
    wm = [p.lower() for p in spec["wm_class"]]
    titles = [t.lower() for t in spec["title"]]

    if _try_gnome_bridge_focus(wm, titles):
        return "focused"

    if _try_wmctrl_focus(wm, titles):
        return "focused"

    if _try_gtk_launch(spec["desktop"]) or _try_direct_launch(spec["launch"]):
        return "launched"

    raise RuntimeError(f"Could not focus or launch '{app_id}'")


def find_gnome_extension_source() -> Optional[Path]:
    pkg_root = Path(__file__).resolve().parent.parent
    candidates = [
        pkg_root / "gnome-extension" / "perch-bridge@local",
        Path("/usr/share/perch/gnome-extension/perch-bridge@local"),
        Path.home() / ".local/share/perch/gnome-extension/perch-bridge@local",
    ]
    for path in candidates:
        if (path / "extension.js").is_file() and (path / "metadata.json").is_file():
            return path
    return None


def install_gnome_bridge() -> int:
    src = find_gnome_extension_source()
    if src is None:
        print("Error: Could not find perch-bridge@local extension files.")
        return 1

    ext_uuid = "perch-bridge@local"
    dest = Path.home() / ".local/share/gnome-shell/extensions" / ext_uuid
    dest.parent.mkdir(parents=True, exist_ok=True)
    if dest.exists():
        shutil.rmtree(dest)
    shutil.copytree(src, dest)
    print(f"Installed GNOME Wayland bridge to {dest}")

    if shutil.which("gnome-extensions"):
        res = subprocess.run(
            ["gnome-extensions", "enable", ext_uuid],
            capture_output=True,
            text=True,
            check=False,
        )
        if res.returncode == 0:
            print(f"Enabled {ext_uuid}!")
            return 0

    print("\nNote: On Wayland, GNOME Shell scans newly installed extensions on next login.")
    print("Log out and log back in once, then run:")
    print(f"  gnome-extensions enable {ext_uuid}")
    return 0


def set_autostart(enabled: bool) -> int:
    autostart_dir = Path.home() / ".config/autostart"
    desktop_file = autostart_dir / "perch.desktop"
    if not enabled:
        if desktop_file.exists():
            desktop_file.unlink()
            print(f"Removed autostart entry: {desktop_file}")
        else:
            print("Autostart entry was not present.")
        return 0

    exec_cmd = shutil.which("perch") or str(
        Path(__file__).resolve().parent.parent / "bin" / "perch"
    )
    autostart_dir.mkdir(parents=True, exist_ok=True)
    desktop_file.write_text(
        "\n".join(
            [
                "[Desktop Entry]",
                "Type=Application",
                "Name=Perch",
                "Comment=Always-on-top Linux corner & edge HUD widget",
                f"Exec={exec_cmd}",
                "Icon=perch",
                "Terminal=false",
                "X-GNOME-Autostart-enabled=true",
                "",
            ]
        ),
        encoding="utf-8",
    )
    print(f"Enabled autostart: {desktop_file}")
    return 0


def debug_focus() -> int:
    ext_dir = Path.home() / ".local/share/gnome-shell/extensions/perch-bridge@local"
    bridge_ok = is_gnome_bridge_active()
    print(f"XDG_SESSION_TYPE    : {os.environ.get('XDG_SESSION_TYPE', '(unset)')}")
    print(f"XDG_CURRENT_DESKTOP : {os.environ.get('XDG_CURRENT_DESKTOP', '(unset)')}")
    print(f"GNOME bridge folder : {'installed' if ext_dir.is_dir() else 'NOT installed'} ({ext_dir})")
    print(f"GNOME bridge active : {'YES (Wayland focus ready)' if bridge_ok else 'NO'}")

    if bridge_ok:
        ok, out = _run_gdbus("ListWindows")
        print("\nGNOME Shell windows:")
        print(" ", out.strip() if ok else "(failed)")
    else:
        print("\nTip: On Ubuntu GNOME Wayland, native Wayland windows are hidden from wmctrl.")
        print("Run `perch --install-bridge`, log out/in once, then run:")
        print("  gnome-extensions enable perch-bridge@local")

    print("\nwmctrl -lx windows (XWayland only):")
    if shutil.which("wmctrl"):
        proc = subprocess.run(["wmctrl", "-lx"], capture_output=True, text=True, check=False)
        out = proc.stdout.strip()
        print(out if out else "  (none visible to wmctrl)")
    else:
        print("  wmctrl not installed")
    return 0
