# Cesium MCP — Kubernetes deployment

This project generates its Cesium Viewer HTML dynamically in the Runtime.
There is no standalone static frontend build. Deploy two independent ARM64
images: `runtime` (ports 9100 Viewer/WebSocket and 9200 MCP), and `web`
(dedicated Nginx image proxying both ports behind one public origin).

- Target: `fuyao-3`, Kubernetes namespace `cesium-mcp`
- External URL: `http://172.18.0.3:31581/`
- MCP URL: `http://172.18.0.3:31581/mcp`
- Registry: `fuyao.local-harbor.domain/cesium-mcp/runtime` and `.../web`
- Local data: `/data/storage/cesium-mcp` (5 GiB PV with Retain policy)
- Runtime mount: `/var/lib/cesium-mcp` (map sessions and generated assets)
- Server configuration: `/data/deploy/services/cesium-mcp/deploy/`
- Jenkins pipeline: `cesium-mcp-main`, 5-minute SCM poll (`H/5 * * * *`)

Dedicated Jenkins agent `cesium-mcp-arm64` has a separate workspace and npm
cache, and mounts only `cesium-mcp-kubeconfig`. The shared `ci-arm64` agent
is no longer used; its lifecycle is managed centrally under SkillHub's
`deploy/jenkins/` infra configuration.

## Provisioning

From the checkout, synchronize the versioned scripts to the server:

```bash
bash deploy/ci/sync-server-config.sh
ssh 172.18.0.3 'bash /data/deploy/services/cesium-mcp/deploy/server/bootstrap.sh'
```

Bootstrap creates the namespace, local PV/PVC, restricted CI ServiceAccount,
and a unique bearer token in root-only
`/etc/cesium-mcp/secrets.env`. The same token is loaded into
the `cesium-mcp-secrets` Kubernetes Secret. Do **not** commit the token.
The application has **no admin account** and no initial admin password.
Preserve `secrets.env` and the data volume when redeploying.

## Token backup (original + encrypted)

The deployed, randomly generated `CESIUM_AUTH_TOKEN` is stable across
restarts. Run the versioned backup script from a trusted development checkout:

```bash
python3 deploy/ci/cesium-token-backup.py backup
python3 deploy/ci/cesium-token-backup.py verify --remote
```

The script downloads the current server-only env without printing its value
and stores three different artifacts:

| Path | Content | Version control |
| --- | --- | --- |
| `.secrets.local/cesium-mcp.env` | Original Token (mode 0600) | Git-ignored, local only |
| `deploy/secrets/cesium-mcp.enc.json` | AES-256-GCM encrypted backup | May be committed |
| `~/.config/cesium-mcp/backup.key` | 256-bit decryption key (mode 0600) | Outside repository; back up separately |

Re-create the local original from the encrypted backup with
`python3 deploy/ci/cesium-token-backup.py restore-local`. The key must still
exist in its original location, or be separately restored there.

**Never commit the plaintext Token or the encryption key**. The encrypted
file is useless for disaster recovery without an independent copy of the
decryption key. Do not automatically rotate or overwrite the server Secret
when syncing the repository: other MCP clients may rely on the existing Token.

The CI agent already mounts the host folder `/data/storage/jenkins/ssh`
read-only at `/home/jenkins/.ssh`; bootstrap creates
`cesium-mcp-kubeconfig` there, mode 0600, owned by UID 1000. It authorizes
only the `cesium-mcp` namespace, not other projects.

Jenkins job `cesium-mcp-main` checks out internal GitLab using credential
`pwm`, executes `npm ci`, type checking and Vitest tests, builds two ARM64
images, pushes them to Harbor using credential `Harbor`, and deploys via
the restricted kubeconfig. The SCM poll checks `main` **every 5 minutes** and
builds only if its Git revision has changed; it does not redeploy every 5
minutes regardless of changes.

Create and run the job from the project checkout after bootstrap:

```bash
python3 deploy/ci/jenkins.py create
python3 deploy/ci/jenkins.py build
python3 deploy/ci/jenkins.py status
```

The helper reads Jenkins API credentials from the local, untracked
`../dbhub/.env.jenkins` (or `JENKINS_TOKEN_FILE`). It never copies them to
this repository or the server. The first build installs the 5-minute SCM
poll trigger into the Jenkins job configuration.

## Verify

```bash
kubectl -n cesium-mcp get deployments,pods,services,pvc
curl -i http://172.18.0.3:31581/healthz
python3 /data/deploy/services/cesium-mcp/deploy/server/smoke-test.py
```

The Viewer/WebSocket API and MCP use a single Bearer token. The Viewer page
itself is public, while state-altering APIs require authorization. Restrict
the NodePort to the trusted intranet, or add HTTPS before exposing it
externally. Redis is optional; deployment uses the existing file-backed
persistence, rather than adding Redis for a single Runtime replica.

The Runtime uses `Recreate` on upgrade to avoid concurrent writes to the
local state directory. It is pinned to `fuyao-3`, **not** multi-node HA.
To roll back an application image, run
`kubectl -n cesium-mcp rollout undo deployment/cesium-mcp-runtime` and/or
`kubectl -n cesium-mcp rollout undo deployment/cesium-mcp-web`. Keep the PVC.
