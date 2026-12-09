#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
HOST="${CESIUM_DEPLOY_HOST:-172.18.0.3}"
DEST=/data/deploy/services/cesium-mcp

ssh -o BatchMode=yes "$HOST" "mkdir -p '$DEST'"
rsync -az --delete --delete-excluded \
  --exclude='._*' --exclude='__pycache__/' --exclude='*.pyc' \
  "$ROOT/deploy/" "$HOST:$DEST/deploy/"
rsync -az "$ROOT/Jenkinsfile" "$HOST:$DEST/Jenkinsfile"
echo "Versioned Cesium MCP deployment scripts synchronized to $HOST:$DEST"
echo 'Server-only secrets.env and the persisted local volume remain unchanged.'
