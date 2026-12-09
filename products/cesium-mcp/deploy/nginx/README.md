# Cesium iframe embedding deployment policy

The `cesium-mcp-web` image creates its `frame-ancestors` Nginx directive at
container startup. Customer domains and IPs are **not** embedded in the image.

| Deployment environment variable | Values | Behavior |
| --- | --- | --- |
| `CESIUM_EMBED_MODE` | `off` / `allowlist` | `off`: no iframe embedding-source restriction; `allowlist`: allow `'self'` and declared origins |
| `CESIUM_EMBED_ALLOWED_ORIGINS` | Exact HTTP(S) origins separated by spaces or commas | Used in `allowlist` mode, e.g. `http://192.168.1.50:8080,https://knowledge.customer.com` |

The container defaults to `allowlist` with just `'self'` when no origins are
provided. **The checked-in Kubernetes deployment currently sets `off`** for
sites with unknown customer domains/IPs. `off` removes only the iframe
embedding-source restriction: MCP authentication, API authorization, allowed
hosts and WebSocket origin controls remain unchanged. It allows third-party
websites to frame the Viewer, so use only on a trusted intranet or change to
`allowlist` when the customer entry address is known.

To restrict the framing origin after deployment, configure `cesium-mcp-web`:

```yaml
- name: CESIUM_EMBED_MODE
  value: 'allowlist'
- name: CESIUM_EMBED_ALLOWED_ORIGINS
  value: 'http://192.168.1.50:8080,https://knowledge.customer.com'
```

Update/restart only the `cesium-mcp-web` Deployment; rebuilding the image is
not needed when changing the values. These variables are **different** from
the Runtime's `CESIUM_ALLOWED_ORIGINS` (WebSocket/API origin admission).
Malformed modes or origins fail startup rather than produce a permissive
policy. Run `sh deploy/nginx/test-configure-embedding.sh` to verify.
