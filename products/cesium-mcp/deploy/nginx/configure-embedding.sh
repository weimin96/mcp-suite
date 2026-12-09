#!/bin/sh
# Generate only the iframe embedding directive at startup.
# Do not interpolate untrusted values into the main nginx.conf.
set -eu

config_file="${CESIUM_FRAME_ANCESTORS_CONF:-/tmp/cesium-frame-ancestors.conf}"
mode="${CESIUM_EMBED_MODE:-allowlist}"

case "$mode" in
  off)
    printf '%s\n' '# iframe frame-ancestors policy disabled by deployment' > "$config_file"
    ;;
  allowlist)
    sources=""
    # Split on commas or whitespace without interpreting filename wildcards.
    set -f
    for origin in $(printf '%s' "${CESIUM_EMBED_ALLOWED_ORIGINS:-}" | tr ',' ' '); do
      if ! printf '%s\n' "$origin" |
        LC_ALL=C grep -Eq '^https?://([A-Za-z0-9][A-Za-z0-9.-]*|\[[0-9A-Fa-f:.]+\])(:[0-9]{1,5})?$'; then
        echo "Invalid CESIUM_EMBED_ALLOWED_ORIGINS entry: expected exact HTTP(S) origin (scheme, host, optional port)" >&2
        exit 1
      fi
      sources="$sources $origin"
    done
    printf 'add_header Content-Security-Policy "frame-ancestors '\''self'\''%s" always;\n' "$sources" > "$config_file"
    ;;
  *)
    echo "Invalid CESIUM_EMBED_MODE: use off or allowlist" >&2
    exit 1
    ;;
esac

if [ "$#" -gt 0 ]; then
  exec "$@"
fi
