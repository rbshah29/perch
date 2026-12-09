# Corner HUD

An always-on-top Linux corner & edge HUD widget (GTK3 + WebKit2GTK): live CPU/RAM telemetry, Focus-or-Launch app shortcuts, local Claude CLI usage tracking, D-Bus notification glow for Slack & Chrome, ghost mode, pill mode and magnetic edge/corner docking.

## Installation

### Option 1: One-line installer (Ubuntu / Debian / Linux)

Builds and installs the `.deb` package (including GTK/WebKit dependencies and the desktop launcher) on Debian/Ubuntu, or installs to `~/.local/bin` on other Linux distros:

```bash
curl -fsSL https://raw.githubusercontent.com/rbshah29/corner-hud/main/install.sh | bash
```

### Option 2: Install via apt repository (Ubuntu / Debian)

```bash
echo "deb [trusted=yes] https://rbshah29.github.io/corner-hud ./" | sudo tee /etc/apt/sources.list.d/corner-hud.list
sudo apt update
sudo apt install corner-hud
```

To update later, run `corner-hud --update` (or `sudo apt update && sudo apt upgrade`).

### Option 3: Build & install the .deb from source

```bash
git clone https://github.com/rbshah29/corner-hud.git
cd corner-hud
make install-deb   # builds dist/corner-hud_<version>_all.deb and runs sudo apt install
```

For a user-local install without sudo, run `./install.sh --user`. To uninstall, run `./install.sh --uninstall` (or `corner-hud --uninstall`).

## Usage

```bash
corner-hud                  # start the HUD (or bring the running one back)
corner-hud --toggle         # switch between compact pill and full view
corner-hud --next / --prev  # switch page
corner-hud --snap           # move it to the next edge or corner
corner-hud --quit           # close it
corner-hud --autostart      # start automatically on login (--no-autostart to undo)
corner-hud --install-bridge # Ubuntu GNOME on Wayland: enable focus / always-on-top / snapping
corner-hud --init-shortcuts # write ~/.config/corner-hud/shortcuts.json to customise shortcuts
corner-hud --update         # update to the latest version
corner-hud --version
```

Bind `corner-hud --toggle` to a keyboard shortcut in your desktop settings for quick access.

## Development

Run straight from the checkout, no install needed:

```bash
./corner-hud        # or: make run, or: python3 -m corner_hud
make deb            # build dist/corner-hud_<version>_all.deb only
make clean
```

Each push to `main` builds the `.deb` in GitHub Actions and publishes it to the apt repository on the `gh-pages` branch. Pushing a `v*` tag also attaches the `.deb` to a GitHub Release. Bump `__version__` in `corner_hud/__init__.py` for new releases; the build appends `+git<commit count>` so apt always sees a newer version.
