#!/bin/sh
set -eu

root="$(CDPATH='' cd -- "$(dirname "$0")/../.." && pwd)"
script="$root/deploy/nginx/configure-embedding.sh"
grep -Eq '^[[:space:]]*client_max_body_size 52m;' "$root/deploy/nginx/nginx.conf"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT HUP INT TERM
export CESIUM_FRAME_ANCESTORS_CONF="$tmp/frame-ancestors.conf"

CESIUM_EMBED_MODE=off sh "$script"
test -f "$CESIUM_FRAME_ANCESTORS_CONF"
! grep -q 'add_header Content-Security-Policy' "$CESIUM_FRAME_ANCESTORS_CONF"

CESIUM_EMBED_MODE=allowlist CESIUM_EMBED_ALLOWED_ORIGINS='http://192.168.1.10:8080,https://customer.example.test http://[::1]:3000' sh "$script"
grep -Fx 'add_header Content-Security-Policy "frame-ancestors '\''self'\'' http://192.168.1.10:8080 https://customer.example.test http://[::1]:3000" always;' "$CESIUM_FRAME_ANCESTORS_CONF"

CESIUM_EMBED_MODE=allowlist CESIUM_EMBED_ALLOWED_ORIGINS='' sh "$script"
grep -Fx 'add_header Content-Security-Policy "frame-ancestors '\''self'\''" always;' "$CESIUM_FRAME_ANCESTORS_CONF"

if CESIUM_EMBED_MODE=invalid sh "$script" >/dev/null 2>&1; then
  echo 'Invalid mode unexpectedly accepted' >&2
  exit 1
fi
if CESIUM_EMBED_MODE=allowlist CESIUM_EMBED_ALLOWED_ORIGINS='https://good.test/invalid-path' sh "$script" >/dev/null 2>&1; then
  echo 'Invalid origin unexpectedly accepted' >&2
  exit 1
fi
if CESIUM_EMBED_MODE=allowlist CESIUM_EMBED_ALLOWED_ORIGINS='https://ok.test;add_header' sh "$script" >/dev/null 2>&1; then
  echo 'Directive injection unexpectedly accepted' >&2
  exit 1
fi
echo 'Cesium iframe deployment policy: all cases passed'
