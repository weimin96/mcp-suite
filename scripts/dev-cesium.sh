#!/usr/bin/env bash
set -euo pipefail
npm run build:viewer-ui
npm run build:map-connection
npm run build -w cesium-mcp-contracts
npm run build -w cesium-mcp-bridge
viewer_port="${CESIUM_VIEWER_PORT:-5174}"
cleanup() { kill "${runtime_pid:-}" "${viewer_pid:-}" 2>/dev/null || true; }
trap cleanup EXIT INT TERM
CESIUM_VIEWER_DEV_ORIGIN="http://localhost:${viewer_port}" npm run dev -w cesium-mcp-runtime & runtime_pid=$!
CESIUM_VIEWER_PORT="$viewer_port" npm run dev:viewer -w cesium-mcp-runtime & viewer_pid=$!
CESIUM_VIEWER_PORT="$viewer_port" node products/cesium-mcp/scripts/open-runtime-viewer.mjs
wait "$runtime_pid" "$viewer_pid"
