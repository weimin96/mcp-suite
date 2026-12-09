import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { createMapMcpServer } from './mcp-server.js'
import { startRuntime } from './server.js'

const runtime = await startRuntime()

process.once('SIGINT', () => {
  void runtime.close().finally(() => process.exit(0))
})
process.once('SIGTERM', () => {
  void runtime.close().finally(() => process.exit(0))
})

serveStdio(() => createMapMcpServer(runtime.broker, runtime.defaultSessionId))

