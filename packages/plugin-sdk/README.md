# MCP Suite Plugin SDK

The SDK is an ordinary Node.js package for plugin authors, with a typed MCP
server and client API. It depends on the official MCP TypeScript SDK v2 and
MCP Apps extension. It does not depend on the control-plane implementation.

```js
import { configFromEnv, runPlugin, z } from '@mcp-suite/plugin-sdk';
await runPlugin({
  ...configFromEnv(),
  name: 'example',
  version: '1.0.0',
  register(server) {
    server.registerTool('echo', {
      inputSchema: z.object({ text: z.string() })
    }, async ({text}) => ({
      content: [{type: 'text', text}],
      structuredContent: {text}
    }));
  }
});
```

The SDK reads `PLUGIN_HOST`, `PLUGIN_PORT`, `MCP_UPSTREAM_TOKEN` and
the platform resource environment variables. `/health` is the health
endpoint; `/mcp` uses authenticated Streamable HTTP.

Use `registerAppTool`, `registerAppResource` and `RESOURCE_MIME_TYPE`
to attach a standard MCP Apps UI resource. Keep the UI self-contained and
never include a platform key in HTML. The platform preview uses one explicitly
approved tool invocation at a time; use an MCP Apps-compatible external host
for richer or long-lived sessions.

```js
import { callPlugin } from '@mcp-suite/plugin-sdk';
const result = await callPlugin({
  gateway: process.env.SUITE_GATEWAY,
  pluginId: 'example.target',
  token: process.env.SUITE_CALL_TOKEN,
  tool: 'echo',
  arguments: {text: 'hello'}
});
```

The token is an administrator-issued source-to-target grant, not an admin
or upstream credential. Declare the target in the source manifest first.
Store it as a secret in the source plugin's configuration.

For native and WASI command modules, the runner invokes a fixed executable
or module per call. It passes one JSON object on stdin
(`{"tool":"echo","arguments":{"text":"hello"}}`) and expects one JSON
object on stdout. Time, output size, and concurrent executions are bounded.
The runner is intended to execute inside an isolated plugin container, not
as a sandbox for untrusted native or WASM code on a host machine.

### Short-lived call leases

For a managed container use a **workload** grant and select its allowed tools
explicitly. It returns no copyable credential. The runtime supplies a
generation-bound `MCP_WORKLOAD_IDENTITY` to the source container; do not store
any enrollment in the plugin's ordinary configuration.

```js
import {createWorkloadPluginCaller} from '@mcp-suite/plugin-sdk';
const caller = createWorkloadPluginCaller({
  gateway: process.env.SUITE_GATEWAY,
  pluginId: 'example.target'
});
try {
  const result = await caller.call({tool: 'echo', arguments: {text: 'hello'}});
} finally {
  caller.close();
}
```

For an external runtime only, a lease grant returns a one-time enrollment.
Deliver it out of band and use `createLeasedPluginCaller({gateway, pluginId,
enrollment, ttlSeconds: 300})`. An external enrollment must be re-issued
after a generation change. Never write an `mcpenroll_` value into a managed
container's ordinary configuration. Use a protected transport.

Both callers share one in-flight exchange across concurrent calls. They renew
short-lived leases as needed and do not replay tool calls after failures.

### Independent development CLI

Install the release tarball once in a tools directory. The resulting CLI is
self-contained; it never needs a sibling platform checkout. The scaffold pins
the installed SDK as a local `sdk.tgz`, including when the publisher is offline.
Use a provisioned npm cache or mirror for third-party dependencies.

```sh
npm install --ignore-scripts /path/to/mcp-suite-plugin-sdk-VERSION.tgz
npx --no-install mcp-plugin create ../demo fixture.demo
(cd ../demo && npm install --ignore-scripts)
npx --no-install mcp-plugin validate ../demo
npx --no-install mcp-plugin inspect ../demo
npx --no-install mcp-plugin build ../demo --check
npx --no-install mcp-plugin test ../demo > baseline.json
npx --no-install mcp-plugin dev ../demo --studio
# After changing the plugin, stop Studio and capture a second live contract.
npx --no-install mcp-plugin test ../demo > candidate.json
npx --no-install mcp-plugin compare baseline.json candidate.json --check
```

- `inspect` shows declarations (permission targets, resource requests, field
  names/types, image pinning) without configuration values. It never launches code.
- `test` runs a **trusted local JS project** on a temporary loopback port, verifies
  HTTP health and a real authenticated MCP handshake, and reads paginated tools
  and resource contracts. It checks required tool names and reads declared MCP
  App resources, reporting only URI, byte count and SHA-256 for the UI payload.
  It never evaluates App scripts, calls tools or replays inputs. Its JSON output is a contract snapshot, not approval to upgrade.
  Native/WASI/scoped plugins instead use
  isolated containers and the native acceptance fixture below.
- `dev DIR --studio` starts a temporary loopback development host for the
  selected **trusted JS project**. Open the terminal link, select a tool, edit
  JSON and invoke it explicitly. MCP Apps use the same opaque sandbox and
  per-request approval UI as the platform. The local host authenticates an
  ephemeral MCP connection, checks tools and resources, and shows responses
  and timings. It does not simulate Docker, resource provisioning, native
  Viewer identity, or production authorization. The child receives only PATH,
  loopback host/port and an ephemeral credential. No production Key is used.
  Treat the link as a temporary local capability; don't share it. Stop with
  Ctrl+C. Raw `dev DIR` remains available with MCP_UPSTREAM_TOKEN set.
- `compare BEFORE.json AFTER.json` reads two local `test` snapshots without
  running code. It reuses the release gate's tool fingerprints and data
  compatibility rules. It reports removed, new and incompatible tools,
  App bindings, permission, resource and configuration changes. `--check`
  exits 2 for manual review, 1 for invalid inputs and 0 when no contract
  issue was found. It never approves an upgrade or verifies deployed images.
  Keep snapshots local: they contain declared schemas and resource URIs.
- The scaffold accepts `js`, `binary` and `wasm` as an optional last argument.
  `build DIR --check` checks local inputs only. `build DIR` runs Docker (and Go
  for native/WASI), then requires a real immutable repository digest. If the image
  has not been distributed, pin a trusted digest before signing, or use the
  offline packer below. The CLI does not publish images.
- `pack DIR KEY OUTPUT.mcpplug` uses exactly the same deterministic signing
  implementation as `createReleasePackage`. A directory uses
  `package/plugin-manifest.json`. Additional files are never included.
- `publish SIGNED_PACKAGE NEW_DIRECTORY [MORE_PACKAGES...]` **only** creates a
  local static registry. It verifies each envelope against the JSON array of
  base64 SPKI public keys in `MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS` and rejects
  duplicate versions. It does not upload files or contact a registry.
- The platform's `npm run sdk:pack -- NEW_DIRECTORY` gate installs every packed
  module into a separate temporary consumer. The release index is written only
  after checksum, runtime, strict NodeNext TypeScript and scaffold checks pass.
  Use `npm_config_offline=true` with a populated cache for a fully offline gate.

### Independent plugin releases (0.2.0)

The published SDK includes the platform's authoritative Manifest V1 validator,
compiled into standalone JavaScript and TypeScript declarations. It does not
require a source checkout of MCP Suite.

```ts
import {validatePluginManifest, type PluginManifest} from '@mcp-suite/plugin-sdk/manifest';
const manifest: PluginManifest = validatePluginManifest(input);
```

The npm package includes the `mcp-plugin` CLI. Once the container has been built
and its immutable registry digest is known:

```sh
npx --no-install mcp-plugin validate plugin-manifest.json
npx --no-install mcp-plugin pack plugin-manifest.json /secure/signing-key.pem example.mcpplug
```

The deterministic manifest-only package contains an Ed25519-signed gzip tar
envelope. No arbitrary project files or signing key are included. The platform
accepts .mcpplug files in the signed install/upload form; old JSON packages
remain supported. Keep the signing key in the publisher's environment. Image
bytes are not embedded; the image must be present on the target daemon or
available in the approved registry. Air-gapped image delivery is a separate
large-artifact transport. Redis pool plugins should use
`configFromEnv().resources.redisPrefix` for the assigned key namespace.

### Self-contained offline release (0.3.0)

Build the plugin container locally first, with the intended target architecture
and all image layers present. Use the image tag or digest in the input manifest:

```sh
npx --no-install mcp-plugin pack-offline plugin-manifest.json /secure/signing-key.pem product.mcpoffline
```

The output is a single binary file with a bounded signed envelope followed by
a complete single-platform, untagged Docker OCI image archive. Docker and tar
are publisher-side prerequisites. The SDK selects the actual image manifest
digest and config digest of the exported platform; it does not rely on the
original image index ID or tag. Supported target platforms are linux/amd64
and linux/arm64. The image archive limit is 2 GiB. Use a new version for
changed package bytes; keep the original artifact for exact idempotent reimport.

Upload the .mcpoffline file through the platform's existing signed-plugin form.
An independent Runner is required on the deployment side. It validates the
signed metadata, content, referenced blobs, tagless single-image structure and
daemon platform before loading the image. No registry pull or installer script
is used. Successful import registers the release; configuration and enable
remain explicit. Keep the signed package for backup/reimport, especially before
pruning unused local images.

### Scoped application identity (0.4.0)

Container manifests may opt into `runtime.identity: "scoped-v2"` with MCP
and app capabilities and a required secret `MCP_UPSTREAM_TOKEN` (64 lowercase
hexadecimal characters, unique per registration). The application gateway
must be configured with an independent application domain. The plugin must
not accept the shared secret itself as a user credential.

Import `verifyScopedPluginIdentity` and `signScopedPluginIdentity` from
`@mcp-suite/plugin-sdk/identity`. Verify the incoming Bearer proof with kind
`request` and the expected plugin ID; use the spaceId as the storage isolation principal and keyId for authorization
and the sessionId as the external session selector. Never use the unsigned
selector or the originating platform API key as a storage identity. For an
application link sign a separate `viewer` proof preserving pluginId, keyId, spaceId,
instance and appOrigin, with the internal sessionId. Return the application
origin's /__suite__/native/<proof> URL; a product-owned Viewer ticket can be
provided in its fragment. The exchange is one-use and generation-bound.
On protected application HTTP/WS requests verify the gateway-generated
x-mcp-suite-viewer-scope proof (kind viewer-request) as well as any
product-owned Viewer ticket, and match the principal to the requested session.
The platform revalidates grants, including active WebSocket connections.
Cross-plugin service grants are not supported by scoped-v2 in this version.

In SDK 0.5.0, prefer the common `verifyPluginScope(secret, token, kind, pluginId)`
and `createScopedViewerEntry(secret, requestIdentity, internalSessionId, fragment)`
helpers from `@mcp-suite/plugin-sdk/identity`. The verifier also checks the
destination plugin ID. The entry helper only accepts a live request identity,
preserves its instance, Space ID and Key ID, signs the Viewer proof, and encodes optional
product tickets in the fragment. Products remain responsible for the
authorization of the selected internal session and its data.

### Optional scoped-v2 telemetry

In your own Node HTTP server, create one observer per product. Use only a
numeric loopback Collector in the same network namespace. Omitting the
endpoint disables export; it is not read from the platform automatically.

```js
import { createScopedPluginTelemetry } from '@mcp-suite/plugin-sdk/telemetry';
const observer = createScopedPluginTelemetry({ pluginId, secret, endpoint });
// After normal request authentication and authorization, for each request:
observer.observe(req, res);
// Before process exit, after all requests have finished:
await observer.close();
```

Use the original IncomingMessage and ServerResponse. Do not forward internal
headers or credentials to tools. The observer is not access control: it only
records a product span when the signed request, gateway trace proof and trace
ID all match. It never records application payloads or HTTP headers. Inspect
`observer.status()` for local delivery counters. See the Suite repository's
`docs/plugin-telemetry.md` for the cross-process Collector gate.

## Workspace events

With the workspace export installed, use `createWorkspaceProducer` from
`@mcp-suite/plugin-sdk/workspace` to publish workspace events. See the
Suite repository's `docs/workspace-v1.md` for the event contract and limits.

## Independent plugin acceptance

Use `mcp-plugin build-image plugin/plugin-manifest.json .`, `mcp-plugin validate plugin/plugin-manifest.json` and `mcp-plugin pack-offline plugin/plugin-manifest.json KEY OUTPUT.mcpoffline` in a standalone plugin checkout.

The optional `@mcp-suite/plugin-sdk/testing` entrypoint provides `withNativePluginFixture({manifestPath, image, config, controlDist}, scenario)`. Pass an absolute path or file URL for the plugin manifest and the absolute directory of an already-built control plane (or set `MCP_SUITE_CONTROL_DIST`). It uses disposable state and isolated runner-owned containers; the product owns its scenario and business assertions. Never use production state or credentials.
