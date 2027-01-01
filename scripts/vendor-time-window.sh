#!/bin/sh
# Copy time-window-slider's built module into the back office. Re-run to upgrade; never edit the copy.
#   TIME_WINDOW_DIR=~/time-window sh scripts/vendor-time-window.sh
set -eu
SRC="${TIME_WINDOW_DIR:-$HOME/time-window}"
DEST="$(cd "$(dirname "$0")/.." && pwd)/src/admin/time-window-slider.js"
if [ -n "$(git -C "$SRC" status --porcelain -- src dist package.json)" ]; then
  echo "time-window has uncommitted changes in src/dist; commit (and pnpm build) there first" >&2
  exit 1
fi
VERSION=$(node -p "JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).version" "$SRC/package.json")
COMMIT=$(git -C "$SRC" rev-parse --short HEAD)
{
  printf '/* Vendored from time-window-slider %s (commit %s). Do not edit: change ~/time-window, then run scripts/vendor-time-window.sh. */\n' "$VERSION" "$COMMIT"
  cat "$SRC/dist/time-window-slider.js"
} > "$DEST"
echo "vendored time-window-slider $VERSION ($COMMIT) -> src/admin/time-window-slider.js"
