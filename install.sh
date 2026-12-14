#!/usr/bin/env bash
# Perch installer.
#   curl -fsSL https://raw.githubusercontent.com/rbshah29/perch/main/install.sh | bash
set -euo pipefail

REPO_URL="https://github.com/rbshah29/perch.git"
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
  --user            Install for the current user only (~/.local/bin/perch)
  --uninstall       Remove Perch from the system and user directories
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

USER_LIB="$HOME/.local/lib/perch"
USER_SHARE="$HOME/.local/share/perch"
USER_BIN="$HOME/.local/bin/perch"
USER_DESKTOP="$HOME/.local/share/applications/perch.desktop"
USER_ICON="$HOME/.local/share/icons/hicolor/256x256/apps/perch.png"

stop_running_hud() {
    local cmd  # corner-hud: Perch's old name
    for cmd in perch corner-hud; do
        if command -v "$cmd" >/dev/null 2>&1; then
            "$cmd" --quit >/dev/null 2>&1 && echo "Stopped the running $cmd." || true
        fi
    done
}

if [ "$MODE" = "uninstall" ]; then
    stop_running_hud
    for pkg in perch corner-hud; do  # corner-hud: Perch's old name
        if dpkg -s "$pkg" >/dev/null 2>&1; then
            echo "Removing system package $pkg via apt..."
            sudo apt-get remove -y "$pkg"
        fi
    done
    rm -rf "$USER_LIB" "$USER_SHARE" "$USER_BIN" "$USER_DESKTOP" "$USER_ICON"
    rm -f "$HOME/.config/autostart/perch.desktop"
    echo "Perch uninstalled. (Settings in ~/.config/perch were kept.)"
    exit 0
fi

# Use the local checkout when run from one, else clone into a temp dir.
SCRIPT_DIR=""
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
    CANDIDATE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
    if [ -f "$CANDIDATE/bin/perch" ] && [ -f "$CANDIDATE/perch/__main__.py" ]; then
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
    echo "Downloading Perch from $REPO_URL..."
    TMP_DIR="$(mktemp -d)"
    git clone --quiet "$REPO_URL" "$TMP_DIR/perch"
    SCRIPT_DIR="$TMP_DIR/perch"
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
    # --reinstall: uncommitted changes build with the same version, and apt would skip them.
    sudo apt-get install -y --allow-downgrades --reinstall "$DEB_FILE"
    echo ""
    echo "Perch installed! Run 'perch' or search \"Perch\" in your apps."
else
    # User-local install: no sudo, no dependency handling.
    rm -rf "$USER_LIB" "$USER_SHARE"
    mkdir -p "$USER_LIB" "$USER_SHARE/gnome-extension" "$(dirname "$USER_BIN")" \
        "$(dirname "$USER_DESKTOP")" "$(dirname "$USER_ICON")"
    cp -r "$SCRIPT_DIR/perch" "$USER_LIB/perch"
    find "$USER_LIB" -name "__pycache__" -type d -prune -exec rm -rf {} +
    git -C "$SCRIPT_DIR" rev-parse --short HEAD > "$USER_LIB/perch/BUILD" 2>/dev/null \
        || echo local > "$USER_LIB/perch/BUILD"
    cp -r "$SCRIPT_DIR/gnome-extension/perch-bridge@local" "$USER_SHARE/gnome-extension/"
    install -m 0755 "$SCRIPT_DIR/bin/perch" "$USER_BIN"
    install -m 0644 "$SCRIPT_DIR/packaging/perch.png" "$USER_ICON"
    sed "s|^Exec=.*|Exec=$USER_BIN|" "$SCRIPT_DIR/packaging/perch.desktop" > "$USER_DESKTOP"
    echo ""
    echo "Perch installed to $USER_BIN"
    if ! python3 -c 'import gi; gi.require_version("Gtk", "3.0"); from gi.repository import Gtk' >/dev/null 2>&1; then
        echo "Note: GTK3 Python bindings are missing. Install python3-gi, gir1.2-gtk-3.0 and gir1.2-webkit2-4.1 (or your distro's equivalents)."
    fi
    case ":$PATH:" in
        *":$HOME/.local/bin:"*) ;;
        *) echo "Note: Add ~/.local/bin to your PATH: export PATH=\"\$HOME/.local/bin:\$PATH\"" ;;
    esac
fi
