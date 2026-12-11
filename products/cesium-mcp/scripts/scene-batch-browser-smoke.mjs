// executeSceneBatch acceptance using compiled HTTP MCP, the real Viewer and private file storage.
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, extname, join, resolve, sep } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const cli = fileURLToPath(new URL('../packages/cesium-mcp-runtime/dist/cli.js', import.meta.url))
assert.ok(existsSync(cli), 'First run npm run build:cesium')
const cesiumDist = resolve(dirname(createRequire(import.meta.url).resolve('cesium/package.json')), 'Build/Cesium')
assert.ok(existsSync(join(cesiumDist, 'Cesium.js')), 'The workspace Cesium Build/Cesium assets are required')
const loopback = '127.0.0.1'
const session = 'scene-batch-smoke'
const layerId = 'batch-sites'
const layerName = 'Scene batch sites'
const view = { longitude: 114.0579, latitude: 22.5431, height: 12000, pitch: -90, sceneMode: '3D' }
const exec = promisify(execFile)
const tmp = await mkdtemp(join(tmpdir(), 'cesium-scene-batch-'))
let child, ended, origin, mcpUrl, previewUrl, browserId
let id = 0

async function listen(server) {
  server.listen(0, loopback)
  await once(server, 'listening')
  return server.address().port
}
const close = server => new Promise((done, reject) => server.close(error => error ? reject(error) : done()))
async function freePort() {
  const server = createServer()
  const port = await listen(server)
  await close(server)
  return port
}
async function until(label, test) {
  const deadline = Date.now() + 30_000
  let last
  do {
    try { if (await test()) return } catch (error) { last = error }
    await sleep(200)
  } while (Date.now() < deadline)
  throw new Error('Timed out: ' + label, { cause: last })
}
async function startRuntime() {
  const port = await freePort()
  let mcpPort
  do { mcpPort = await freePort() } while (mcpPort === port)
  origin = `http://${loopback}:${port}`
  mcpUrl = `http://${loopback}:${mcpPort}/mcp`
  child = spawn(process.execPath, [cli, '--transport', 'http', '--port', String(mcpPort)], {
    cwd: tmp, stdio: ['ignore', 'ignore', 'inherit'],
    env: {
      PATH: process.env.PATH, HOME: tmp, NODE_ENV: 'production',
      CESIUM_HOST: loopback, CESIUM_WS_PORT: String(port),
      CESIUM_STATE_DIR: join(tmp, 'state'), CESIUM_TOOLSETS: 'deerflow',
    },
  })
  ended = once(child, 'exit')
  await until('Cesium Runtime and MCP listener', async () => {
    if (child.exitCode !== null) throw new Error(`Runtime exited with code ${child.exitCode}`)
    const health = await status()
    const mcp = await fetch(mcpUrl, { method: 'OPTIONS', signal: AbortSignal.timeout(2000) })
    return health.server === 'cesium-mcp-runtime' && mcp.ok
  })
}
async function stopRuntime() {
  if (!child) return
  const runtime = child
  child = undefined
  const timer = setTimeout(() => runtime.kill('SIGKILL'), 8000)
  try {
    runtime.kill('SIGTERM')
    const [code, signal] = await ended
    assert.equal(code, 0, `Runtime did not exit cleanly: ${signal ?? code}`)
  } finally { clearTimeout(timer) }
}
async function request(url, options) {
  const res = await fetch(url, { ...options, signal: AbortSignal.timeout(12_000) })
  assert.ok(res.ok, `${url}: HTTP ${res.status}`)
  return res
}
const headers = { 'content-type': 'application/json', 'X-Cesium-Session-Id': session }
const status = async () => (await request(origin + '/api/status')).json()
async function tool(name, args = {}, expectError = false) {
  const res = await request(mcpUrl, {
    method: 'POST',
    headers: {
      ...headers, accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-11-25',
      'Mcp-Method': 'tools/call', 'Mcp-Name': name,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }),
  })
  const raw = await res.text()
  const { result, error } = JSON.parse(raw.match(/^data:\s*([^\n]+)/m)?.[1] ?? raw)
  assert.equal(error, undefined, JSON.stringify(error))
  assert.equal(Boolean(result.isError), expectError, `${name}: ${result.content?.[0]?.text}`)
  return result.structuredContent ?? JSON.parse(result.content[0].text)
}

const panelCheckbox = `#layerList input[data-act="toggle"][data-id="${layerId}"]`
async function browser(...args) {
  const { stdout } = await exec('agent-browser', [
    '--session', browserId, '--allowed-domains', loopback,
    '--args', '--use-mock-keychain,--enable-unsafe-swiftshader,--use-angle=swiftshader', ...args,
  ], { timeout: 45_000, env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: tmp } })
  return stdout.trim()
}
async function connect() {
  browserId = 'cesium-scene-batch-' + randomUUID().slice(0, 12)
  await browser('open', previewUrl + '/?session=' + session)
}
async function disconnect() {
  if (!browserId) return
  try { await browser('close') } finally { browserId = undefined }
}
async function viewerLayer(visible) {
  await browser('wait', '--fn', `Boolean(document.querySelector('.cesium-widget canvas')) &&
    document.querySelector(${JSON.stringify(panelCheckbox)})?.checked === ${visible}`)
  await until('Viewer ready for live readback', async () => (await status()).readiness?.[session] === 'ready')
  const result = await tool('listLayers')
  assert.equal(result.success, true, JSON.stringify(result))
  const layer = result.data.layers.find(item => item.id === layerId)
  assert.equal(layer?.name, layerName)
  assert.equal(layer.visible, visible)
}

// As in control-browser-smoke, localize presentation assets only. The Runtime supplies
// the actual Viewer HTML, bridge, scene data, WebSocket and MCP implementation.
const mime = { '.js': 'application/javascript', '.css': 'text/css', '.json': 'application/json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml' }
const preview = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://' + loopback)
    if (url.pathname.startsWith('/cesium-dist/')) {
      const file = resolve(cesiumDist, '.' + decodeURIComponent(url.pathname.slice('/cesium-dist'.length)))
      assert.ok(file.startsWith(cesiumDist + sep))
      const data = await readFile(file)
      res.setHeader('content-type', mime[extname(file)] ?? 'application/octet-stream')
      res.end(data)
      return
    }
    const upstream = await request(origin + url.pathname + url.search)
    res.setHeader('content-type', upstream.headers.get('content-type') ?? 'application/octet-stream')
    if (url.pathname === '/') {
      res.end((await upstream.text())
        .replaceAll('https://cesium.com/downloads/cesiumjs/releases/1.145/Build/Cesium/', '/cesium-dist/')
        .replace('</head>', '<script>window.__CESIUM_MCP_RUNTIME_ORIGIN__=' + JSON.stringify(origin) + '</script></head>'))
    } else {
      res.end(Buffer.from(await upstream.arrayBuffer()))
    }
  } catch (error) {
    if (!res.headersSent) res.statusCode = 502
    res.end(String(error))
  }
})

const context = () => tool('getMapContext')
const scene = async () => (await request(`${origin}/api/sessions/${session}/scene-current`, { headers })).json()
const visibility = visible => ({ op: 'setLayerVisibility', layer: { id: layerId }, visible })
async function verifySaved(revision, visible) {
  const saved = await scene()
  assert.equal(saved.revision, revision)
  assert.equal(saved.layers.find(item => item.id === layerId)?.visible, visible)
  for (const [key, value] of Object.entries(view)) assert.equal(saved.lastView?.[key], value, key)
}
async function commit(expectedRevision, visible) {
  const result = await tool('executeSceneBatch', {
    expectedRevision,
    operations: [
      { op: 'setView', ...view },
      visibility(visible),
    ],
  })
  assert.equal(result.success, true)
  assert.equal(result.storage, 'persistent')
  assert.equal(result.viewer, 'not_dispatched')
  assert.equal(result.revision, expectedRevision + 1)
  await verifySaved(result.revision, visible)
  return result.revision
}

try {
  previewUrl = `http://${loopback}:${await listen(preview)}`
  await startRuntime()
  const seeded = await tool('addGeoJsonLayer', {
    id: layerId, name: layerName, autoFlyTo: false,
    data: { type: 'FeatureCollection', features: [{
      type: 'Feature', id: 'site', properties: { name: 'Smoke site' },
      geometry: { type: 'Point', coordinates: [114.0579, 22.5431] },
    }] },
  })
  assert.equal(seeded.success, true, JSON.stringify(seeded))
  assert.equal((await scene()).layers.find(item => item.id === layerId)?.name, layerName)
  await connect()
  await viewerLayer(true)
  const before = (await context()).revision
  const hidden = await commit(before, false)
  await browser('reload')
  await viewerLayer(false)
  console.log(`[scene-batch] saved revision ${hidden}, not_dispatched; the reloaded Viewer restored hidden visibility`)

  await disconnect()
  await until('Viewer disconnected', async () => (await status()).readiness?.[session] === undefined)
  const shown = await commit(hidden, true)
  const stale = await tool('executeSceneBatch', {
    expectedRevision: hidden, operations: [visibility(false)],
  }, true)
  assert.equal(stale.code, 'revision_conflict')
  await verifySaved(shown, true)
  await stopRuntime()
  await startRuntime()
  await verifySaved(shown, true)
  await connect()
  await viewerLayer(true)
  console.log(`[scene-batch] PASS offline revision ${shown}, stale rejection, file restart and visible Viewer restore`)
} finally {
  try { await disconnect() }
  finally {
    try { await stopRuntime() }
    finally {
      try { if (preview.listening) await close(preview) }
      finally { await rm(tmp, { recursive: true, force: true }) }
    }
  }
}
