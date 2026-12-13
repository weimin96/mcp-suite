// Test-only process fixture for independently built, native MCP products.
// Only replaces Docker process orchestration. No mocked HTTP, Store, policy,
// health probe, readiness checks, RPC, file transfer or workflow transitions.
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeApp } from '../apps/control-plane/src/app.ts'
import { Store } from '../apps/control-plane/src/db.ts'
import { PluginRuntimeController } from '../apps/control-plane/src/plugin-runtime.ts'
import { discoveryModel } from '../apps/control-plane/src/workspace-semantic.ts'

if (!process.send) throw Error('Run as a local test child with an IPC channel')
const [payload] = await once(process, 'message')
// Existing array-based callers never opt in, regardless of inherited env.
const bindings = Array.isArray(payload) ? payload : payload.bindings
const discovery = Array.isArray(payload) ? undefined : discoveryModel({
  MCP_CONTROL_DISCOVERY_MODEL: payload.model,
  MCP_CONTROL_DISCOVERY_EMBEDDINGS: payload.endpoint,
})
if (!Array.isArray(bindings) || !bindings.length || bindings.length > 16) throw Error('Expected 1–16 local products')
const ports = new Map()
for (const { id, port } of bindings) {
  if (typeof id !== 'string' || ports.has(id) || !Number.isInteger(port) || port < 1024 || port > 65535)
    throw Error('Invalid local product binding')
  ports.set(id, port)
}
const daemon = randomBytes(32).toString('hex')
const executor = {
  managesResources: true,
  async inspect() { return daemon },
  async apply({ registration: { manifest } }, _env, _resources, current) {
    current()
    const port = ports.get(manifest.id)
    if (!port) throw Error('Missing local process binding')
    return port
  },
  async stop(_record, _resources, current) { current() },
  close() {},
}
const directory = await mkdtemp(join(tmpdir(), 'workspace-control-'))
const store = new Store(join(directory, 'control.sqlite'))
const server = createServer()
let controller, application
try {
  await store.init()
  controller = new PluginRuntimeController(store, {
    executor, masterKey: randomBytes(32), pollMs: 1_000,
    retryDelaysMs: [200, 400, 800], readinessTimeoutMs: 12_000,
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  const origin = 'http://127.0.0.1:' + port
  process.env.MCP_CONTROL_PUBLIC_ORIGIN = origin
  process.env.MCP_CONTROL_APPLICATION_ORIGIN = 'http://apps.localhost:' + port
  const admin = randomBytes(32).toString('hex')
  const app = makeApp(store, { admin, tokens: new Map(), sharePublicBase: undefined, discovery }, controller)
  server.on('request', app)
  // Match the control process: HTTP alone can load a shell, but native
  // viewers also depend on the authenticated application WebSocket upgrade.
  application = app.locals.pluginApplicationGateway
  application.attach(server)
  controller.start()
  const closed = once(process, 'disconnect')
  process.send({ origin, admin })
  await closed
} finally {
  application?.close()
  server.close()
  server.closeAllConnections()
  await controller?.close()
  await store.close()
  await rm(directory, { recursive: true, force: true })
}
