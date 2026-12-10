#!/usr/bin/env bash
# Build dist/perch_<version>_all.deb from this source tree.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PKG_NAME="perch"
ARCH="all"

BASE_VERSION="$(sed -n 's/^__version__ = "\(.*\)"$/\1/p' "$ROOT_DIR/perch/__init__.py")"
if [ -z "$BASE_VERSION" ]; then
    echo "Could not read __version__ from perch/__init__.py" >&2
    exit 1
fi

# Every build needs a higher version than the last, or apt won't upgrade.
# Append the commit count (needs full git history): 0.5.0 -> 0.5.0+git42.
if [ -n "${PERCH_VERSION:-}" ]; then
    VERSION="$PERCH_VERSION"
elif COUNT="$(git -C "$ROOT_DIR" rev-list --count HEAD 2>/dev/null)"; then
    VERSION="${BASE_VERSION}+git${COUNT}"
else
    VERSION="$BASE_VERSION"
fi
REVISION="$(git -C "$ROOT_DIR" rev-parse --short HEAD 2>/dev/null || echo local)"

BUILD_ROOT="$ROOT_DIR/build/${PKG_NAME}_${VERSION}_${ARCH}"
DIST_DIR="$ROOT_DIR/dist"
DEB_FILE="$DIST_DIR/${PKG_NAME}_${VERSION}_${ARCH}.deb"
LIB_DIR="$BUILD_ROOT/usr/lib/perch"
EXT_DIR="$BUILD_ROOT/usr/share/perch/gnome-extension"

rm -rf "$BUILD_ROOT"
mkdir -p \
    "$BUILD_ROOT/DEBIAN" \
    "$BUILD_ROOT/usr/bin" \
    "$LIB_DIR" \
    "$EXT_DIR" \
    "$BUILD_ROOT/usr/share/applications" \
    "$BUILD_ROOT/usr/share/icons/hicolor/256x256/apps" \
    "$DIST_DIR"

# Python package (without bytecode caches)
cp -r "$ROOT_DIR/perch" "$LIB_DIR/perch"
find "$LIB_DIR" -name "__pycache__" -type d -prune -exec rm -rf {} +
find "$LIB_DIR" -type d -exec chmod 0755 {} +
find "$LIB_DIR" -type f -exec chmod 0644 {} +
# Stamp the full package version so `perch --version` matches apt.
sed -i "s/^__version__ = \".*\"$/__version__ = \"$VERSION\"/" "$LIB_DIR/perch/__init__.py"
echo "$REVISION" > "$LIB_DIR/perch/BUILD"
chmod 0644 "$LIB_DIR/perch/BUILD"

# Launcher (it finds /usr/lib/perch on its own)
install -m 0755 "$ROOT_DIR/bin/perch" "$BUILD_ROOT/usr/bin/perch"

# GNOME Wayland bridge extension (installed per-user by `perch --install-bridge`)
cp -r "$ROOT_DIR/gnome-extension/perch-bridge@local" "$EXT_DIR/"
find "$EXT_DIR" -type d -exec chmod 0755 {} +
find "$EXT_DIR" -type f -exec chmod 0644 {} +

# Icon and desktop entry
install -m 0644 "$ROOT_DIR/packaging/perch.png" \
    "$BUILD_ROOT/usr/share/icons/hicolor/256x256/apps/perch.png"
install -m 0644 "$ROOT_DIR/packaging/perch.desktop" \
    "$BUILD_ROOT/usr/share/applications/perch.desktop"

INSTALLED_SIZE="$(du -sk "$BUILD_ROOT/usr" | cut -f1)"

# Perch used to be called corner-hud: Conflicts/Replaces make apt swap the old package out.
cat > "$BUILD_ROOT/DEBIAN/control" << EOF
Package: $PKG_NAME
Version: $VERSION
Section: utils
Priority: optional
Architecture: $ARCH
Installed-Size: $INSTALLED_SIZE
Depends: python3 (>= 3.8), python3-gi, python3-gi-cairo, gir1.2-gtk-3.0, gir1.2-webkit2-4.1 | gir1.2-webkit2-4.0, dbus
Conflicts: corner-hud
Replaces: corner-hud
Recommends: wmctrl, xdotool, pulseaudio-utils | wireplumber
Maintainer: Rutvik <rutvik@local>
Homepage: https://github.com/rbshah29/perch
Description: Always-on-top corner & edge HUD for Linux desktops
 Compact multi-page GTK3 + WebKit2GTK overlay widget featuring live CPU/RAM
 telemetry, Focus-or-Launch app shortcuts, local Claude CLI usage tracking,
 D-Bus notification glow for Slack & Chrome, ghost mode, pill mode, and
 magnetic edge/corner docking.
EOF
chmod 0644 "$BUILD_ROOT/DEBIAN/control"

dpkg-deb --root-owner-group --build "$BUILD_ROOT" "$DEB_FILE" >/dev/null
echo "$DEB_FILE" > "$DIST_DIR/LATEST"
echo "Built Debian package: $DEB_FILE"
