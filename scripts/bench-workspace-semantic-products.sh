#!/bin/sh
# Reproduce the native discovery run from three local Git histories without
# checking out a branch, touching the original build outputs or downloading.
set -eu
: "${MCP_APP_ROOT:?Set MCP_APP_ROOT to the local directory with the three repositories}"
root=$(cd "$MCP_APP_ROOT" && pwd)
cd "$(dirname "$0")/.."
out=$(mktemp -d "${TMPDIR:-/tmp}/suite-discovery-pins.XXXXXXXX")
trap 'rm -rf -- "$out"' EXIT
trap 'exit 1' INT TERM
build() {
  name=$1
  sha=$2
  shift 2
  echo "Native fixture: $name $sha"
  mkdir "$out/$name"
  git -C "$root/$name" archive --format=tar --output="$out/$name.tar" "$sha"
  tar -xf "$out/$name.tar" -C "$out/$name"
  (cd "$out/$name" && npm ci --offline --ignore-scripts --no-fund --no-audit &&
    npm run build "$@")
}
build openlayers-mcp 7543b557b4e1089a2d0dd68a6d62283b7120acdf
build modra 39c164d5bb655ce7980d9ff0f42be0dc5dbe8962 -w @modra/server -w @modra/web
build ppt-mcp 5b96c5067b5a9202de5782b7481c6014ff112552
MCP_DISCOVERY_PRODUCT_BUILD="$out" node --import tsx scripts/bench-workspace-semantic.mts --products "$@"
