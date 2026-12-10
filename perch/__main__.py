"""CLI entrypoint for Perch."""

from __future__ import annotations

import argparse
import os
import subprocess
import sys

from . import __version__, apps, build_revision, claude, ipc

INSTALLER_URL = "https://raw.githubusercontent.com/rbshah29/perch/main/install.sh"
APT_SOURCES = "/etc/apt/sources.list.d/perch.list"


def _run_installer(*installer_args: str) -> int:
    print("perch: downloading the latest installer...")
    cmd = f"set -o pipefail; curl -fsSL {INSTALLER_URL} | bash -s -- {' '.join(installer_args)}"
    if subprocess.run(["bash", "-c", cmd], check=False).returncode != 0:
        print("perch: installer failed", file=sys.stderr)
        return 1
    return 0


def self_update() -> int:
    """Update in place: apt for the .deb install, the installer for a user install."""
    print(f"perch: current version {__version__} ({build_revision()})")
    here = os.path.realpath(__file__)
    if here.startswith("/usr/lib/perch/"):
        if os.path.exists(APT_SOURCES):
            # Refresh only the perch source so this is quick, then upgrade.
            steps = [
                ["sudo", "apt-get", "update",
                 "-o", f"Dir::Etc::sourcelist={APT_SOURCES}",
                 "-o", "Dir::Etc::sourceparts=-",
                 "-o", "APT::Get::List-Cleanup=0"],
                ["sudo", "apt-get", "install", "--only-upgrade", "-y", "perch"],
            ]
            for step in steps:
                if subprocess.run(step, check=False).returncode != 0:
                    print("perch: update failed while running: " + " ".join(step), file=sys.stderr)
                    return 1
            ipc.send_command("quit")
        elif _run_installer("--deb") != 0:  # installed from a locally built .deb
            return 1
    elif here.startswith(os.path.expanduser("~/.local/lib/perch/")):
        if _run_installer("--user") != 0:
            return 1
    else:
        print("perch: running from a source checkout; update it with `git pull`.")
        return 0
    res = subprocess.run(["perch", "--version"], capture_output=True, text=True, check=False)
    print("perch: now at " + (res.stdout.strip().replace("perch ", "") or "unknown version"))
    print("Run `perch` to start the new version.")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="perch",
        description="Always-on-top Linux corner & edge HUD widget (GTK3 + WebKit2GTK).",
    )
    parser.add_argument(
        "--version",
        action="version",
        version=f"perch {__version__} ({build_revision()})",
    )
    parser.add_argument("--toggle", action="store_true", help="Toggle compact pill mode on running HUD")
    parser.add_argument("--pill", action="store_true", help="Collapse running HUD to pill mode")
    parser.add_argument("--expand", action="store_true", help="Expand running HUD")
    parser.add_argument("--next", action="store_true", help="Switch running HUD to next page")
    parser.add_argument("--prev", action="store_true", help="Switch running HUD to previous page")
    parser.add_argument("--snap", action="store_true", help="Cycle running HUD dock edge/corner")
    parser.add_argument("--quit", action="store_true", help="Quit running HUD instance")
    parser.add_argument("--settings", action="store_true", help="Open the settings window")
    parser.add_argument(
        "--install-bridge",
        action="store_true",
        help="Install & enable the Ubuntu GNOME Wayland bridge extension",
    )
    parser.add_argument(
        "--init-shortcuts",
        action="store_true",
        help="Write ~/.config/perch/shortcuts.json to customise the Shortcuts page",
    )
    parser.add_argument("--update", action="store_true", help="Update Perch to the latest version")
    parser.add_argument("--uninstall", action="store_true", help="Uninstall Perch")
    parser.add_argument("--autostart", action="store_true", help="Start Perch automatically on login")
    parser.add_argument("--no-autostart", action="store_true", help="Disable login autostart")
    parser.add_argument(
        "--debug-focus",
        action="store_true",
        help="Print GNOME Wayland bridge & wmctrl window diagnostics",
    )
    parser.add_argument(
        "--debug-claude",
        action="store_true",
        help="Print Claude CLI OAuth usage percentage diagnostics",
    )

    args = parser.parse_args(argv)

    if args.update:
        return self_update()
    if args.uninstall:
        return _run_installer("--uninstall")
    if args.install_bridge:
        return apps.install_gnome_bridge()
    if args.init_shortcuts:
        from . import shortcuts

        return shortcuts.write_default_config()
    if args.autostart:
        return apps.set_autostart(True)
    if args.no_autostart:
        return apps.set_autostart(False)
    if args.debug_focus:
        return apps.debug_focus()
    if args.debug_claude:
        return claude.debug_claude()

    for flag, cmd in (
        (args.toggle, "toggle"),
        (args.pill, "pill"),
        (args.expand, "expand"),
        (args.next, "next"),
        (args.prev, "prev"),
        (args.snap, "snap"),
        (args.quit, "quit"),
    ):
        if flag:
            if ipc.send_command(cmd):
                return 0
            print("Perch is not currently running.", file=sys.stderr)
            return 1

    if args.settings:
        if ipc.send_command("settings"):
            return 0
        from .app import run_gui

        return run_gui(open_settings=True)

    # Single-instance convenience: if already running, expand/toggle it instead of opening a duplicate
    if ipc.send_command("expand"):
        return 0

    from .app import run_gui

    return run_gui()


if __name__ == "__main__":
    sys.exit(main())
