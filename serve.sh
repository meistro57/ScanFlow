#!/usr/bin/env bash
# filename: serve.sh
# Serves this folder at http://localhost:8090 and opens it in your Windows browser.
# Usage: ./serve.sh [port]      Stop with Ctrl+C.
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"

PORT="${1:-8090}"
PY="$(command -v python3 || command -v python || true)"
[ -n "$PY" ] || { echo "Python not found. Run: sudo apt install python3"; exit 1; }
[ -f index.html ] || { echo "index.html is missing. Keep serve.sh in the ScanFlow folder."; exit 1; }

# If the port is taken, step up to the next free one
while (exec 3<>"/dev/tcp/127.0.0.1/$PORT") 2>/dev/null; do
  echo "Port $PORT is busy, trying $((PORT + 1))"
  PORT=$((PORT + 1))
done

URL="http://localhost:$PORT"
echo "ScanFlow is at $URL   (Ctrl+C to stop)"

# Open the Windows browser once the server is up
if command -v explorer.exe >/dev/null 2>&1; then
  (sleep 1; explorer.exe "$URL" >/dev/null 2>&1 || true) &
fi

exec "$PY" -m http.server "$PORT" --bind 127.0.0.1
