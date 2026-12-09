#!/usr/bin/env bash
# Corner HUD installer.
#   curl -fsSL https://raw.githubusercontent.com/rbshah29/corner-hud/main/install.sh | bash
set -euo pipefail

REPO_URL="https://github.com/rbshah29/corner-hud.git"
MODE="auto" # auto | deb | user | uninstall

for arg in "$@"; do
    case "$arg" in
        --deb|--system) MODE="deb" ;;
        --user) MODE="user" ;;
        --uninstall) MODE="uninstall" ;;
        -h|--help)
            cat << 'EOF'
Usage: ./install.sh [OPTIONS]

Options:
  --deb, --system   Build and install the .deb package via apt (default on Debian/Ubuntu)
  --user            Install for the current user only (~/.local/bin/corner-hud)
  --uninstall       Remove Corner HUD from the system and user directories
  -h, --help        Show this help message
EOF
            exit 0
            ;;
        *)
            echo "Unknown option: $arg" >&2
            exit 1
            ;;
    esac
done

USER_LIB="$HOME/.local/lib/corner-hud"
USER_SHARE="$HOME/.local/share/corner-hud"
USER_BIN="$HOME/.local/bin/corner-hud"
USER_DESKTOP="$HOME/.local/share/applications/corner-hud.desktop"
USER_ICON="$HOME/.local/share/icons/hicolor/256x256/apps/corner-hud.png"

stop_running_hud() {
    if command -v corner-hud >/dev/null 2>&1; then
        corner-hud --quit >/dev/null 2>&1 && echo "Stopped the running Corner HUD." || true
    fi
}

if [ "$MODE" = "uninstall" ]; then
    stop_running_hud
    if dpkg -s corner-hud >/dev/null 2>&1; then
        echo "Removing system package corner-hud via apt..."
        sudo apt-get remove -y corner-hud
    fi
    rm -rf "$USER_LIB" "$USER_SHARE" "$USER_BIN" "$USER_DESKTOP" "$USER_ICON"
    rm -f "$HOME/.config/autostart/corner-hud.desktop"
    echo "Corner HUD uninstalled. (Settings in ~/.config/corner-hud were kept.)"
    exit 0
fi

# Use the local checkout when run from one, else clone into a temp dir.
SCRIPT_DIR=""
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
    CANDIDATE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
    if [ -f "$CANDIDATE/corner-hud" ] && [ -f "$CANDIDATE/corner_hud/__main__.py" ]; then
        SCRIPT_DIR="$CANDIDATE"
    fi
fi

TMP_DIR=""
cleanup() {
    if [ -n "$TMP_DIR" ] && [ -d "$TMP_DIR" ]; then
        rm -rf "$TMP_DIR"
    fi
}
trap cleanup EXIT

if [ -z "$SCRIPT_DIR" ]; then
    echo "Downloading Corner HUD from $REPO_URL..."
    TMP_DIR="$(mktemp -d)"
    git clone --quiet "$REPO_URL" "$TMP_DIR/corner-hud"
    SCRIPT_DIR="$TMP_DIR/corner-hud"
fi

if [ "$MODE" = "auto" ]; then
    if command -v dpkg-deb >/dev/null 2>&1 && command -v apt-get >/dev/null 2>&1; then
        MODE="deb"
    else
        MODE="user"
    fi
fi

stop_running_hud

if [ "$MODE" = "deb" ]; then
    echo "Building .deb package..."
    bash "$SCRIPT_DIR/packaging/build-deb.sh"
    DEB_FILE="$(cat "$SCRIPT_DIR/dist/LATEST")"
    echo "Installing $DEB_FILE via apt (pulls in GTK/WebKit dependencies)..."
    sudo apt-get update -qq || true
    sudo apt-get install -y --allow-downgrades "$DEB_FILE"
    echo ""
    echo "Corner HUD installed! Run 'corner-hud' or search \"Corner HUD\" in your apps."
else
    # User-local install: no sudo, no dependency handling.
    rm -rf "$USER_LIB" "$USER_SHARE"
    mkdir -p "$USER_LIB" "$USER_SHARE/gnome-extension" "$(dirname "$USER_BIN")" \
        "$(dirname "$USER_DESKTOP")" "$(dirname "$USER_ICON")"
    cp -r "$SCRIPT_DIR/corner_hud" "$USER_LIB/corner_hud"
    find "$USER_LIB" -name "__pycache__" -type d -prune -exec rm -rf {} +
    git -C "$SCRIPT_DIR" rev-parse --short HEAD > "$USER_LIB/corner_hud/BUILD" 2>/dev/null \
        || echo local > "$USER_LIB/corner_hud/BUILD"
    cp -r "$SCRIPT_DIR/gnome-extension/corner-hud-bridge@local" "$USER_SHARE/gnome-extension/"
    install -m 0755 "$SCRIPT_DIR/corner-hud" "$USER_BIN"
    install -m 0644 "$SCRIPT_DIR/packaging/corner-hud.png" "$USER_ICON"
    sed "s|^Exec=.*|Exec=$USER_BIN|" "$SCRIPT_DIR/packaging/corner-hud.desktop" > "$USER_DESKTOP"
    echo ""
    echo "Corner HUD installed to $USER_BIN"
    if ! python3 -c 'import gi; gi.require_version("Gtk", "3.0"); from gi.repository import Gtk' >/dev/null 2>&1; then
        echo "Note: GTK3 Python bindings are missing. Install python3-gi, gir1.2-gtk-3.0 and gir1.2-webkit2-4.1 (or your distro's equivalents)."
    fi
    case ":$PATH:" in
        *":$HOME/.local/bin:"*) ;;
        *) echo "Note: Add ~/.local/bin to your PATH: export PATH=\"\$HOME/.local/bin:\$PATH\"" ;;
    esac
fi
