#!/bin/bash
# Full browser verification in Chrome on temporary demo data. Never touches live data/.
# Usage: bash test/tools/run-e2e.sh [screenshots-dir]
cd "$(dirname "$0")/../.." || exit 1
PORT=${PORT:-4390}; TMP=$(mktemp -d); SHOTS=${1:-$TMP/shots}; mkdir -p "$SHOTS"
export NODE_NO_WARNINGS=1
npm run build 2>&1 | grep -E "error|TS[0-9]|built"
node test/tools/seed.js "$TMP/data"
printf 'demo-password\n' | DATA_DIR="$TMP/data" node server/password.js --user demo > /dev/null
DATA_DIR="$TMP/data" PORT=$PORT node server/index.js > "$TMP/server.log" 2>&1 & SRV=$!
trap 'kill $SRV; rm -rf "$TMP"' EXIT
for _ in $(seq 60); do curl -sf "localhost:$PORT/api/state" > /dev/null && break; sleep .5; done
node test/tools/e2e.js "http://localhost:$PORT" demo demo-password "$SHOTS" "$TMP/data"
