#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STATE=/data/deploy/services/cesium-mcp
DATA=/data/storage/cesium-mcp

if [[ "$(findmnt -rn -o TARGET -T /data/storage)" != /data/storage ]]; then
  echo '/data/storage is not mounted; refusing to initialize Cesium MCP storage' >&2
  exit 1
fi

mkdir -p "$STATE" "$DATA"
chmod 700 "$DATA"
chown 1000:1000 "$DATA"

umask 077
SECRETS="/etc/cesium-mcp/secrets.env"
install -d -m 0700 "$(dirname "$SECRETS")"
if [[ ! -f "$SECRETS" ]]; then
  if kubectl -n cesium-mcp get secret cesium-mcp-secrets >/dev/null 2>&1; then
    echo 'Cesium MCP is initialized but its server token is missing; refusing to generate a new token' >&2
    exit 1
  fi
  printf 'CESIUM_AUTH_TOKEN=%s\n' "$(openssl rand -hex 32)" > "$SECRETS"
fi
chmod 600 "$SECRETS"

kubectl apply -f "$ROOT/k8s/bootstrap/namespace.yaml"
kubectl apply -f "$ROOT/k8s/bootstrap/storage.yaml"
kubectl apply -f "$ROOT/k8s/bootstrap/jenkins-rbac.yaml"
kubectl apply -f "$ROOT/k8s/bootstrap/deployer-token.yaml"
python3 "$ROOT/server/install-jenkins-kubeconfig.py"

kubectl -n cesium-mcp create secret generic cesium-mcp-secrets \
  --from-env-file="$SECRETS" --dry-run=client -o yaml | kubectl apply -f -

# Jenkins may update this one named registry pull Secret, not other Secrets.
if ! kubectl -n cesium-mcp get secret harbor-cesium-mcp >/dev/null 2>&1; then
  kubectl -n cesium-mcp create secret docker-registry harbor-cesium-mcp \
    --docker-server=fuyao.local-harbor.domain \
    --docker-username=bootstrap-placeholder \
    --docker-password=bootstrap-placeholder
fi

echo 'Cesium MCP storage, namespace, runtime Secret and restricted CI permissions ready.'
echo "The only persisted MCP bearer token is in $SECRETS; back it up securely."
