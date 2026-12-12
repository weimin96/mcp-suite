import { serveStdio } from '@modelcontextprotocol/server/stdio'

import { createRuntimeApp } from './runtime-app.js'
import { cesiumRuntimeAlwaysToolNames } from './tool-manifest.js'
import { createToolState } from './runtime-tool-registry.js'

/** Parse a CLI argument value: --key value or --key=value. */
function argument(argv: string[], key: string): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === key && i + 1 < argv.length) return argv[i + 1]
    if (argv[i]?.startsWith(key + '=')) return argv[i]!.slice(key.length + 1)
  }
  return undefined
}

export async function main(argv: string[] = []) {
  const env = { ...process.env }
  const transport = argument(argv, '--transport') ?? env.MCP_TRANSPORT ?? 'stdio'
  const mcpPort = parseInt(argument(argv, '--port') ?? env.MCP_HTTP_PORT ?? '0')
  const native=env.CESIUM_NATIVE_PLUGIN==='1'
  if(native&&transport!=='http')throw Error('Native Cesium requires HTTP transport')
  const app = createRuntimeApp({
    env,
    onFailure: () => process.exit(1),
  })
  const { buildMcpServer, configuredToolsets, allToolsets, viewerPort, host } = app
  const configuredState = createToolState(configuredToolsets)
  let stdio: ReturnType<typeof serveStdio> | undefined
  const stop = (signal: NodeJS.Signals) => {
    void Promise.all([app.stop(), stdio?.close()]).then(
      () => process.exit(0),
      error => {
        console.error(`[cesium-mcp-runtime] Could not flush persistent state during ${signal}:`, error)
        process.exit(1)
      },
    )
  }
  const sigterm = () => stop('SIGTERM')
  const sigint = () => stop('SIGINT')
  process.once('SIGTERM', sigterm)
  process.once('SIGINT', sigint)
  try {
    await app.start()
    if (app.redisNamespace) {
      console.error('[cesium-mcp-runtime] Redis state: connected, namespace=' + app.redisNamespace)
    } else if (app.stateDirectory) {
      console.error(`[cesium-mcp-runtime] Persistent state: ${app.stateDirectory}`)
    }
    await app.startBrowserServer()

    if(native){
      console.error('[cesium-mcp-runtime] Native MCP and Viewer share one listener')
    } else if (transport === 'http') {
      const port = mcpPort || viewerPort + 100
      const server = app.createMcpListener()
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, host, () => {
          server.removeListener('error', reject)
          resolve()
        })
      })
      const always = cesiumRuntimeAlwaysToolNames.length
      console.error(`[cesium-mcp-runtime] MCP Server running (Streamable HTTP), ${configuredState.enabledTools.size + always} default tools exposed / ${app.toolCount + always} total available`)
      console.error(`[cesium-mcp-runtime] MCP endpoint: http://localhost:${port}/mcp`)
      console.error(`[cesium-mcp-runtime] Default toolsets: ${[...configuredToolsets].join(', ')}`)
      console.error('[cesium-mcp-runtime] Use ?toolsets=all or CESIUM_TOOLSETS=all to expose every tool')
    } else {
      stdio = serveStdio(() => buildMcpServer({
        toolsets: configuredToolsets,
        dynamicDiscovery: !allToolsets,
      }))
      const metaCount = allToolsets ? 0 : 2
      console.error(`[cesium-mcp-runtime] MCP Server running (stdio), ${configuredState.enabledTools.size + metaCount} tools registered (toolsets: ${[...configuredToolsets].join(', ')})`)
    }
    if (app.relayPort > 0) {
      console.error(`[cesium-mcp-runtime] Relay mode active → commands forwarded to port ${app.relayPort}`)
    }
  } catch (error) {
    process.removeListener('SIGTERM', sigterm)
    process.removeListener('SIGINT', sigint)
    // The initialization/bind error is the primary startup failure.
    await app.stop().catch(shutdownError => console.error('[cesium-mcp-runtime] Startup cleanup failed:', shutdownError))
    throw error
  }
}
