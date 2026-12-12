#!/bin/sh
set -eu
umask 077
ROOT=${MCP_CONTROL_INSTALL_DIR:-/opt/mcp-control}
PROJECT=${MCP_CONTROL_COMPOSE_PROJECT:-mcp-control}
case "$ROOT" in /*) ;; *) echo 'Install directory must be absolute' >&2; exit 2;; esac
case "$ROOT" in /|/opt|/var|/tmp|*/../*|*/..|*/.) echo 'Unsafe install directory' >&2; exit 2;; esac
case "$PROJECT" in ''|*[!a-z0-9_-]*) echo 'Invalid Compose project name' >&2; exit 2;; esac
test ! -L "$ROOT"
compose(){ docker compose -p "$PROJECT" --project-directory "$ROOT" --env-file "$ROOT/.env" -f "$ROOT/compose.yml" "$@"; }
backup(){
  dest=$1
  test ! -e "$dest"
  id=$(compose ps -q control-plane)
  test -n "$id"
  snapshot="/var/lib/mcp-control/.snapshot-$(date +%s)-$$.sqlite"
  compose exec -T control-plane node dist/snapshot.js /var/lib/mcp-control/control.sqlite "$snapshot"
  if docker cp "$id:$snapshot" "$dest"; then
    chmod 600 "$dest"
    compose exec -T control-plane rm "$snapshot"
  else
    echo 'Backup copy failed; consistent snapshot retained inside data volume' >&2
    exit 1
  fi
}
case "${1:-install}" in
  install|upgrade)
    test -f ./SHA256SUMS && test -f ./images.tar && test -f ./compose.yml
    # Never interpret paths supplied by the checksum file.
    if command -v sha256sum >/dev/null 2>&1; then sum(){ sha256sum "$1" | cut -d ' ' -f1; }
    else sum(){ shasum -a 256 "$1" | cut -d ' ' -f1; }; fi
    for file in images.tar compose.yml install.sh; do
      expected=$(awk -v file="$file" '$2==file {print $1}' SHA256SUMS)
      test "$(sum "$file")" = "$expected" || { echo "Checksum mismatch: $file" >&2; exit 1; }
    done
    mkdir -p "$ROOT"
    test -f "$ROOT/.env" && test -f "$ROOT/license.json" || { echo "Prepare $ROOT/.env and license.json before installing" >&2; exit 1; }
    if [ "${1:-install}" = upgrade ]; then
      test -f "$ROOT/compose.yml"
      backup "$ROOT/control-before-upgrade-$(date +%s)-$$.sqlite"
      cp "$ROOT/compose.yml" "$ROOT/compose.yml.previous"
    else
      test ! -e "$ROOT/compose.yml" || { echo 'Already installed; use upgrade' >&2; exit 1; }
    fi
    docker load --input ./images.tar
    cp ./compose.yml "$ROOT/compose.yml.new"
    mv "$ROOT/compose.yml.new" "$ROOT/compose.yml"
    compose config --quiet
    compose up -d --wait --wait-timeout 60
    ;;
  backup)
    test "$#" -eq 2
    backup "$2"
    ;;
  uninstall)
    compose down
    echo 'Control plane stopped; data volume retained.'
    ;;
  *) echo 'usage: install.sh [install|upgrade|backup <new-snapshot-path>|uninstall]' >&2; exit 2;;
esac
