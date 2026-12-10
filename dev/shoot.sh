#!/usr/bin/env bash
# Dev-only: screenshot every page/scenario at HUD window sizes and run the overflow check.
#   dev/shoot.sh <out-dir>
set -euo pipefail
DEV="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUT="${1:?usage: shoot.sh <out-dir>}"
mkdir -p "$OUT"
PROFILE="$(mktemp -d)"; trap 'rm -rf "$PROFILE"' EXIT
CHROME="${CHROME:-google-chrome}"
SIZES="${SIZES:-344x244 376x320 396x640}"
SCENARIOS="${SCENARIOS:-normal stress empty}"
run() { "$CHROME" --headless=new --disable-gpu --no-first-run --user-data-dir="$PROFILE" \
          --allow-file-access-from-files --virtual-time-budget=3000 "$@" 2>/dev/null; }
# Screens are taken in a big window and cropped to the HUD's size (headless Chrome has a 500px minimum width).
shot() { run --window-size=600,1400 "$@"; local f="${1#--screenshot=}"; python3 "$DEV/crop.py" "$f" "$w" "${eh:-$h}"; }
for size in $SIZES; do
  eh=""
  w="${size%x*}"; h="${size#*x}"
  for sc in $SCENARIOS; do
    for theme in light dark; do
      for page in 0 1 2 3 4 5; do
        qs="scenario=$sc&page=$page&theme=$theme"
        url="file://$DEV/frame.html?w=$w&h=$h&$qs"
        base="$OUT/${size}_${sc}_${theme}_p${page}"
        [ "$theme" = light ] && shot --screenshot="$base.png" "$url" >/dev/null
        report="$(run --window-size=900,1400 --dump-dom "$url" | python3 -c 'import sys,re,html; m=re.search(r"<pre id=\"overflow-report\"[^>]*>(.*?)</pre>", sys.stdin.read(), re.S); print(html.unescape(m.group(1)) if m else "NO REPORT")')"
        echo "== $size $sc $theme p$page: $report" | sed '2,$s/^/   /'
      done
    done
  done
  for extra in "scenario=stress&pill=1&banner=1" "scenario=normal&pill=1" "scenario=stress&banner=1&page=0"; do
    tag="$(echo "$extra" | tr '&=' '_-')"
    eh="$( [[ $extra == *pill* ]] && echo 48 || echo "$h")"
    shot --screenshot="$OUT/${size}_${tag}.png" "file://$DEV/frame.html?w=$w&h=$eh&$extra" >/dev/null
  done
done
