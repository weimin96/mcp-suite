import { startPptServer } from './server.js'

async function main() {
  const host = process.env.PPT_MCP_HOST ?? '127.0.0.1'
  const configuredPort = process.env.PPT_MCP_PORT ?? '9120'
  const port = Number(configuredPort)
  if (!/^\d{1,5}$/.test(configuredPort) || port > 65535) {
    throw new Error('PPT_MCP_PORT must be an integer from 0 to 65535')
  }
  const runtime = await startPptServer({ host, port, token: process.env.MCP_UPSTREAM_TOKEN ?? '', artifactDirectory: process.env.PPT_MCP_ARTIFACT_DIR ?? process.env.MCP_RESOURCE_DATA_DIR })
  console.log(`[ppt-mcp] Runtime listening at ${runtime.origin}`)

  const stop = () => {
    void runtime.close().catch(() => {
      console.error('[ppt-mcp] Runtime shutdown failed')
      process.exitCode = 1
    })
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
}

void main().catch(error => {
  console.error('[ppt-mcp]', error instanceof Error ? error.message : 'Runtime startup failed')
  process.exitCode = 1
})
