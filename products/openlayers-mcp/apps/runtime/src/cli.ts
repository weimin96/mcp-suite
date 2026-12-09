import { startRuntime } from './server.js'

async function main(): Promise<void> {
  const runtime = await startRuntime()
  const shutdown = async () => {
    await runtime.close()
    process.exit(0)
  }
  process.once('SIGINT', () => void shutdown())
  process.once('SIGTERM', () => void shutdown())
}

main().catch(error => {
  console.error('[openlayers-mcp] Startup failed:', error)
  process.exitCode = 1
})
