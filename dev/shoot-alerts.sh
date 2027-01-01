#!/usr/bin/env bash
# Dev-only: Alerts page at narrow/min/wide sizes, light and dark wallpaper, with 0 / 1 / 50 / long alerts.
#   dev/shoot-alerts.sh <out-dir>
set -euo pipefail
DEV="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUT="${1:?usage: shoot-alerts.sh <out-dir>}"; mkdir -p "$OUT"
PROFILE="$(mktemp -d)"; trap 'rm -rf "$PROFILE"' EXIT
run() { google-chrome --headless=new --disable-gpu --no-first-run --user-data-dir="$PROFILE" \
          --allow-file-access-from-files --virtual-time-budget=3000 "$@" 2>/dev/null; }
for size in ${SIZES:-304x220 344x388 700x480}; do
  w="${size%x*}"; h="${size#*x}"
  for wall in light dark; do
    for alerts in 0 1 50 long; do
      url="file://$DEV/frame.html?w=$w&h=$h&page=alerts&wall=$wall&alerts=$alerts"
      base="$OUT/${size}_${wall}_a${alerts}"
      run --window-size=600,1400 --screenshot="$base.png" "$url" >/dev/null
      python3 "$DEV/crop.py" "$base.png" "$w" "$h"
      report="$(run --window-size=900,1400 --dump-dom "$url" | python3 -c 'import sys,re,html; m=re.search(r"<pre id=\"overflow-report\"[^>]*>(.*?)</pre>", sys.stdin.read(), re.S); print(html.unescape(m.group(1)) if m else "NO REPORT")')"
      echo "== $size $wall alerts=$alerts: $report" | sed '2,$s/^/   /'
    done
  done
done
