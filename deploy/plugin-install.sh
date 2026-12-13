#!/bin/sh
set -eu
umask 077
ROOT=${MCP_CONTROL_INSTALL_DIR:-/opt/mcp-control}
PROJECT=${MCP_CONTROL_COMPOSE_PROJECT:-mcp-control}
case "$ROOT" in /*) ;; *) echo 'Install directory must be absolute' >&2; exit 2;; esac
case "$ROOT" in /|/opt|/var|/tmp|*/../*|*/..|*/.) echo 'Unsafe install directory' >&2; exit 2;; esac
case "$PROJECT" in ''|[!a-z0-9]*|*[!a-z0-9_-]*) echo 'Invalid Compose project name' >&2; exit 2;; esac
test ! -L "$ROOT"
compose_file(){
  file=$1; shift
  docker compose -p "$PROJECT" --project-directory "$ROOT" --env-file "$ROOT/.env" -f "$file" "$@"
}
compose(){ compose_file "$ROOT/compose.yml" "$@"; }
backup() (
  case "$1" in /*) dest=$1;; *) dest=$PWD/$1;; esac
  test ! -e "$dest" && test ! -L "$dest" || { echo "Backup target already exists" >&2; exit 1; }
  id=$(compose ps -q control-plane)
  test -n "$id"
  # Never copy directly to the caller's path. Publish only a complete private
  # snapshot, using a same-filesystem link that refuses a concurrent writer.
  stage=$(mktemp -d "$(dirname "$dest")/.mcp-snapshot.XXXXXXXX")
  trap 'rm -f "$stage/backup.sqlite"; rmdir "$stage"' EXIT
  snapshot="/var/lib/mcp-control/.snapshot-$(date +%s)-$$.sqlite"
  compose exec -T control-plane node dist/snapshot.js /var/lib/mcp-control/control.sqlite "$snapshot"
  if docker cp "$id:$snapshot" "$stage/backup.sqlite" && chmod 600 "$stage/backup.sqlite" && ln -n "$stage/backup.sqlite" "$dest"; then
    compose exec -T control-plane rm "$snapshot"
  else
    echo "Backup copy failed; consistent snapshot retained at $snapshot inside data volume" >&2
    exit 1
  fi
)
verify_managed_network(){
  # The default remote bundle has no privileged Docker socket and skips this check.
  mode=$(compose exec -T control-plane node -p 'process.env.MCP_CONTROL_MANAGED_RESOURCES||"0"') || return 1
  [ "$mode" = 1 ] || return 0
  # Verify Docker loopback publishing is reachable FROM the packaged controller,
  # not just from the installer or host. No host-network settings are changed.
  fixture=$(docker run -d --rm --pull never --read-only --cap-drop ALL --security-opt no-new-privileges=true -p 127.0.0.1::8080 --label io.mcp-suite.install.probe="$PROJECT" node:22-bookworm node -e 'setTimeout(()=>process.exit(1),45000);require("http").createServer((q,r)=>r.end("mcp-probe")).listen(8080,"0.0.0.0")') || return 1
  case "$fixture" in ''|*[!a-f0-9]*) echo 'Invalid probe container identity' >&2; return 1;; esac
  port=$(docker port "$fixture" 8080/tcp | sed -n 's/^127.0.0.1://p')
  status=0
  if [ -z "$port" ]; then status=1
  else
    compose exec -T control-plane node -e 'const host=process.env.MCP_CONTROL_DOCKER_DESKTOP==="1"?"host.docker.internal":"127.0.0.1",port=process.argv[1];if(!/^\d{1,5}$/.test(port))process.exit(1);(async()=>{for(let i=0;i<20;i++){try{const r=await fetch("http://"+host+":"+port,{redirect:"error",signal:AbortSignal.timeout(500)});if(r.ok&&await r.text()==="mcp-probe")return;}catch{}await new Promise(r=>setTimeout(r,250));}process.exit(1)})()' "$port" || status=1
  fi
  docker rm -f "$fixture" >/dev/null || status=1
  return "$status"
}
start_services(){
    compose up -d --pull never --wait --wait-timeout 60 || { compose stop; echo 'Startup failed; services stopped, data retained.' >&2; exit 1; }
    # Readiness is intentionally independent of license validity. Installation is not.
    compose exec -T control-plane node -e 'fetch("http://127.0.0.1:"+process.env.MCP_CONTROL_PORT+"/api/admin/plugin-license",{redirect:"error",signal:AbortSignal.timeout(5000),headers:{Authorization:"Bearer "+process.env.MCP_CONTROL_ADMIN_TOKEN}}).then(async r=>{if(!r.ok||(await r.json()).mode!=="licensed")process.exit(1)}).catch(()=>process.exit(1))' || { compose stop; echo 'License verification failed; check installation ID and license.' >&2; exit 1; }
    if ! verify_managed_network; then
      compose stop
      echo 'Managed installation requires working Docker host networking and loopback publishing. Check the selected Linux or Desktop package. Services stopped; data retained.' >&2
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
    test ! -L "$ROOT/compose.yml" && test ! -L "$ROOT/compose.yml.previous" || { echo 'Unsafe Compose path' >&2; exit 1; }
    next=$(mktemp "$ROOT/.compose-next.XXXXXXXX")
    trap 'rm -f "$next"' EXIT
    cp ./compose.yml "$next"
    compose_file "$next" config --quiet
    if [ "${1:-install}" = upgrade ]; then
      test -f "$ROOT/compose.yml"
      backup "$ROOT/control-before-upgrade-$(date +%s)-$$.sqlite"
      cp "$ROOT/compose.yml" "$ROOT/compose.yml.previous"
    else
      test ! -e "$ROOT/compose.yml" || { echo 'Already installed; use upgrade' >&2; exit 1; }
    fi
    docker load --input ./images.tar
    mv "$next" "$ROOT/compose.yml"
    start_services
    ;;
  start)
    test -f "$ROOT/compose.yml"
    start_services
    ;;
  backup)
    test "$#" -eq 2
    backup "$2"
    ;;
  uninstall)
    compose down
    echo 'Control plane stopped; data volume retained.'
    ;;
  *) echo 'usage: install.sh [install|upgrade|start|backup <new-snapshot-path>|uninstall]' >&2; exit 2;;
esac
