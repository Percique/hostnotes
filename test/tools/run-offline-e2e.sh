#!/bin/bash
# Offline E2E checks with real server stop/start on temporary data (2000+ notes).
# Usage: bash test/tools/run-offline-e2e.sh [screenshots-dir]
cd "$(dirname "$0")/../.." || exit 1
export NODE_NO_WARNINGS=1
npm run build 2>&1 | grep -E "error|TS[0-9]|built"
node test/tools/offline-e2e.js "${1:-}"
