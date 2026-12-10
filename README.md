# Perch

A small always-on-top widget that perches on the edge of your Linux desktop (GTK3 + WebKit2GTK): memory, CPU temperature and disk at a glance, Focus-or-Launch app shortcuts, Claude CLI usage, media and call controls, dev ports and Docker containers, and a notification glow for Slack & Chrome. Ghost mode, pill mode and magnetic edge/corner docking.

Install with one command:

```bash
curl -fsSL https://raw.githubusercontent.com/rbshah29/perch/main/install.sh | bash
```

_Perch was previously called Corner HUD; installing it replaces the old `corner-hud` package and keeps your settings._

## Installation

### Option 1: One-line installer (Ubuntu / Debian / Linux)

Builds and installs the `.deb` package (including GTK/WebKit dependencies and the desktop launcher) on Debian/Ubuntu, or installs to `~/.local/bin` on other Linux distros:

```bash
curl -fsSL https://raw.githubusercontent.com/rbshah29/perch/main/install.sh | bash
```

### Option 2: Install via apt repository (Ubuntu / Debian)

```bash
echo "deb [trusted=yes] https://rbshah29.github.io/perch ./" | sudo tee /etc/apt/sources.list.d/perch.list
sudo apt update
sudo apt install perch
```

To update later, run `perch --update` (or `sudo apt update && sudo apt upgrade`).

### Option 3: Build & install the .deb from source

```bash
git clone https://github.com/rbshah29/perch.git
cd perch
make install-deb   # builds dist/perch_<version>_all.deb and runs sudo apt install
```

For a user-local install without sudo, run `./install.sh --user`. To uninstall, run `./install.sh --uninstall` (or `perch --uninstall`).

## Usage

```bash
perch                  # start the HUD (or bring the running one back)
perch --toggle         # switch between compact pill and full view
perch --next / --prev  # switch page
perch --snap           # move it to the next edge or corner
perch --quit           # close it
perch --autostart      # start automatically on login (--no-autostart to undo)
perch --install-bridge # Ubuntu GNOME on Wayland: enable focus / always-on-top / snapping
perch --init-shortcuts # write ~/.config/perch/shortcuts.json to customise shortcuts
perch --update         # update to the latest version
perch --version
```

Bind `perch --toggle` to a keyboard shortcut in your desktop settings for quick access.

## Development

Run straight from the checkout, no install needed:

```bash
./bin/perch    # or: make run, or: python3 -m perch
make deb            # build dist/perch_<version>_all.deb only
make clean
```

Each push to `main` builds the `.deb` in GitHub Actions and publishes it to the apt repository on the `gh-pages` branch. Pushing a `v*` tag also attaches the `.deb` to a GitHub Release. Bump `__version__` in `perch/__init__.py` for new releases; the build appends `+git<commit count>` so apt always sees a newer version.
