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

For a lease-mode grant, configure the source plugin with its generation-bound
enrollment credential as a secret. Reuse one caller per target:

```js
import { createLeasedPluginCaller } from '@mcp-suite/plugin-sdk';
const caller = createLeasedPluginCaller({
  gateway: process.env.SUITE_GATEWAY,
  pluginId: 'example.target',
  enrollment: process.env.SUITE_CALL_ENROLLMENT,
  ttlSeconds: 300
});
try {
  const result = await caller.call({tool: 'echo', arguments: {text: 'hello'}});
} finally {
  caller.close();
}
```

The caller lazily exchanges and caches a short-lived lease, shares one exchange
among concurrent calls, and renews before the remaining lease lifetime is too
short for the requested timeout. A failed invocation is never replayed; the
next explicit call attempts a fresh exchange. A source generation change
requires a new administrator-issued enrollment. This is not workload
attestation or an automatic enrollment distribution mechanism. Use HTTPS or
an appropriately protected internal network.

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
