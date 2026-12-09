/** Restart acceptance: checkpoint lineage, retained immutable geometry,
 * idempotent Run completion and live fork survive file-backed Runtime restart. */
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'

async function freePort() {
  return new Promise((resolve, reject) => {
    const socket = createServer()
    socket.on('error', reject)
    socket.listen(0, '127.0.0.1', () => {
      const port = socket.address().port
      socket.close(() => resolve(port))
    })
  })
}
const state = mkdtempSync(join(tmpdir(), 'cesium-scene-checkpoint-'))
const port = await freePort()
const mcpPort = await freePort()
const origin = `http://127.0.0.1:${port}`
const session = 'history-durable-restart'
const root = `/api/sessions/${session}`
const headers = { 'Content-Type': 'application/json', 'X-Cesium-Session-Id': session }
let processHandle

async function start() {
  processHandle = spawn(process.execPath, [
    'packages/cesium-mcp-runtime/dist/cli.js', '--transport', 'http', '--port', String(mcpPort),
  ], {
    env: { ...process.env, CESIUM_STATE_DIR: state, CESIUM_HOST: '127.0.0.1',
      CESIUM_WS_PORT: String(port), CESIUM_TOOLSETS: 'deerflow' },
    stdio: 'ignore',
  })
  for (let i = 0; i < 100; i++) {
    if (processHandle.exitCode !== null) throw new Error('Runtime exited: ' + processHandle.exitCode)
    try { if ((await fetch(origin + '/api/status')).ok) return } catch { /* not ready */ }
    await sleep(100)
  }
  throw new Error('Runtime startup timed out')
}
async function stop() {
  if (!processHandle) return
  const child = processHandle
  processHandle = null
  child.kill('SIGTERM')
  await Promise.race([new Promise(resolve => child.once('exit', resolve)), sleep(5000)])
}
async function request(method, path, body) {
  const response = await fetch(origin + path, {
    method, headers, ...(body ? { body: JSON.stringify(body) } : {}),
  })
  return { status: response.status, data: await response.json().catch(() => null) }
}
function assert(condition, message) { if (!condition) throw new Error(message) }

try {
  await start()
  const lineA = { type: 'LineString', coordinates: [[116.39, 39.9], [116.40, 39.91]] }
  const lineB = { type: 'LineString', coordinates: [[116.39, 39.9], [116.395, 39.905], [116.40, 39.91]] }
  const drawn = await request('POST', root + '/drawings', {
    requestId: 'history-restart-draw-1', name: '历史道路', geometry: lineA,
  })
  assert(drawn.status === 201, 'Initial drawing failed')
  const oldAsset = drawn.data.assetId
  const layerId = drawn.data.layerId
  const v1 = await request('POST', root + '/checkpoints', {
    runId: 'run-restart-1', messageId: 'message-restart-1', label: '历史初稿',
  })
  assert(v1.status === 201, 'V1 save failed')
  const edited = await request('PUT', root + '/drawings/' + layerId, {
    expectedAssetId: oldAsset, requestId: 'history-restart-edit-1', geometry: lineB,
  })
  assert(edited.status === 200, 'Immutable geometry edit failed')
  const newAsset = edited.data.assetId
  const v2 = await request('POST', root + '/checkpoints', {
    runId: 'run-restart-2', messageId: 'message-restart-2', label: '新版道路',
  })
  assert(v2.status === 201, 'V2 save failed')
  const list = await request('GET', root + '/checkpoints')
  const fork = await request('POST', root + '/checkpoints/' + v1.data.id + '/fork', {
    expectedRevision: list.data.revision, expectedSceneFingerprint: list.data.sceneFingerprint,
  })
  assert(fork.status === 201, 'Fork failed')
  await stop()
  await start()
  const versions = await request('GET', root + '/checkpoints')
  assert(versions.status === 200 && versions.data.checkpoints.length === 3, 'Version history lost after restart')
  assert(versions.data.checkpoints[2].parentId === v1.data.id, 'Version lineage lost after restart')
  const earlier = await request('GET', root + '/checkpoints/' + v1.data.id + '/restore')
  const later = await request('GET', root + '/checkpoints/' + v2.data.id + '/restore')
  const current = await request('GET', root + '/scene-current')
  assert(earlier.data.layers[0].assetId === oldAsset, 'V1 snapshot asset lost')
  assert(later.data.layers[0].assetId === newAsset, 'V2 snapshot asset lost')
  assert(current.data.layers[0].assetId === oldAsset, 'Current fork asset lost')
  const retry = await request('POST', root + '/checkpoints', {
    runId: 'run-restart-1', label: 'do not overwrite',
  })
  assert(retry.data.id === v1.data.id, 'Run idempotency record lost')
  const keepOld = await request('DELETE', `/api/assets/${oldAsset}`)
  const keepNew = await request('DELETE', `/api/assets/${newAsset}`)
  assert(keepOld.status === 409 && keepNew.status === 409, 'Historical asset was not protected')
  console.log('[history-restart] PASS 3 versions, fork lineage, immutable assets and Run idempotency after Runtime restart')
} catch (error) {
  console.error('[history-restart] FAIL ' + (error?.stack || error))
  process.exitCode = 1
} finally {
  await stop()
  rmSync(state, { recursive: true, force: true })
}
