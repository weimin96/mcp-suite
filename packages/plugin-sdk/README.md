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
