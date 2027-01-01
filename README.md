# Perch

A small always-on-top widget that perches on the edge of your Linux desktop (GTK3 + WebKit2GTK): memory, CPU temperature and disk at a glance, Focus-or-Launch app shortcuts, AI usage (Claude CLI and Codex limits, Antigravity activity), media and call controls, dev ports and Docker containers, and a notification glow for Slack & Chrome. Ghost mode, pill mode and magnetic edge/corner docking.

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
perch --settings       # open the settings window
perch --autostart      # start automatically on login (--no-autostart to undo)
perch --install-bridge # Ubuntu GNOME on Wayland: enable focus / always-on-top / snapping
perch --init-shortcuts # write ~/.config/perch/shortcuts.json to customise shortcuts
perch --update         # update to the latest version
perch --version
```

Bind `perch --toggle` to a keyboard shortcut in your desktop settings for quick access.

When the CPU goes above 80°C, all of Perch turns orange as a warning. It goes back to normal once the CPU has stayed below 80°C for about 6 seconds.

To switch pages, click a dot, press Left or Right, or scroll over the footer. A touchpad swipe or a sideways drag works too. Scrolling over the page scrolls its content. Drag the bottom-right corner to resize; wider windows use two columns.

## Settings and monitors

Click the sliders button in the header, or run `perch --settings`, to open the settings window. Changes save to `~/.config/perch/settings.json` and show up in the widget right away.

- **Pages:** switch pages on or off, reorder them, and choose what each built-in page shows. For example, only Memory and Disk on System.
- **Your own pages:** create pages (a **Health** page comes by default), rename them, and fill them with monitors.
- **Monitors:** a catalog to add from, grouped by category. Each monitor sits on one page.
  - **Disk & storage:** per mount, inodes, I/O and IOPS, I/O wait, latency, a disk-full forecast
  - **Network:** bandwidth, packet errors and drops, TCP connections by state, listening ports, latency to your hosts
  - **Processes:** top by CPU and by memory, process and thread counts with zombies, open file handles against the limit
  - **System health:** load 1/5/15, swap activity, OOM kills, context switches, last reboot, every temperature sensor, fans, entropy
  - **Logs & events:** failed systemd units, journal errors in the last hour, failed logins
  - **Security & maintenance:** pending and security updates, reboot required, logged-in users, certificate expiry, NTP sync
  - **Containers:** Docker container CPU and memory
  - **Your own checks:** HTTP health checks, and command output for app or business metrics
- **Behavior:** ghost mode (shrink to the small bar when idle), position on the screen, and a test notification.
- **Collapsed bar:** pick up to three metrics.

Everything runs as your user, without root. A few things aren't included:
- SMART health, because it needs root.
- App-level metrics such as request rate, queue depth or DB pool. Expose those through a health-check URL or a command.

**AI tools**

| Page | What it shows | Where it comes from |
| --- | --- | --- |
| Claude CLI | Session, weekly and per-model limits | Claude Code's sign-in, via Anthropic's usage endpoint |
| Codex | 5-hour and weekly limits | Codex's own session logs in `~/.codex/sessions`, as of your last Codex run. Nothing is sent over the network. |
| Antigravity | Running or not, prompts today and over 7 days, last project | `~/.gemini/antigravity-cli` |

Antigravity doesn't store its quota on disk, so for that run `/usage` in `agy`.

On first start, the Codex and Antigravity pages are on only if those tools are installed.

## Development

Run straight from the checkout, no install needed:

```bash
./bin/perch    # or: make run, or: python3 -m perch
make deb            # build dist/perch_<version>_all.deb only
make clean
```

Each push to `main` builds the `.deb` in GitHub Actions and publishes it to the apt repository on the `gh-pages` branch. Pushing a `v*` tag also attaches the `.deb` to a GitHub Release. Bump `__version__` in `perch/__init__.py` for new releases; the build appends `+git<commit count>` so apt always sees a newer version.
