import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { strToU8, zipSync } from 'fflate'
import { WebSocket } from 'ws'

import { createRuntimeHttpServer } from './index.js'
import { createNetworkPolicy } from './network-policy.js'

const AUTH_TOKEN = 'asset-http-secret'
const WGS84_PRJ = 'GEOGCS["WGS 84",DATUM["WGS_1984",SPHEROID["WGS 84",6378137,298.257223563]],PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]]'

function pointShp(x: number, y: number): Uint8Array {
  const buffer = Buffer.alloc(128)
  buffer.writeInt32BE(9994, 0)
  buffer.writeInt32BE(64, 24)
  buffer.writeInt32LE(1000, 28)
  buffer.writeInt32LE(1, 32)
  buffer.writeDoubleLE(x, 36)
  buffer.writeDoubleLE(y, 44)
  buffer.writeDoubleLE(x, 52)
  buffer.writeDoubleLE(y, 60)
  buffer.writeInt32BE(1, 100)
  buffer.writeInt32BE(10, 104)
  buffer.writeInt32LE(1, 108)
  buffer.writeDoubleLE(x, 112)
  buffer.writeDoubleLE(y, 120)
  return new Uint8Array(buffer)
}

function pointShx(): Uint8Array {
  const buffer = Buffer.alloc(108)
  buffer.writeInt32BE(9994, 0)
  buffer.writeInt32BE(54, 24)
  buffer.writeInt32LE(1000, 28)
  buffer.writeInt32LE(1, 32)
  buffer.writeInt32BE(54, 100)
  buffer.writeInt32BE(10, 104)
  return new Uint8Array(buffer)
}

function pointDbf(): Uint8Array {
  const buffer = Buffer.alloc(77, 0)
  buffer[0] = 3
  buffer.writeUInt32LE(1, 4)
  buffer.writeUInt16LE(65, 8)
  buffer.writeUInt16LE(11, 10)
  Buffer.from('name').copy(buffer, 32)
  buffer[43] = 'C'.charCodeAt(0)
  buffer[48] = 10
  buffer[64] = 0x0d
  buffer[65] = 0x20
  Buffer.from('Uploaded  ').copy(buffer, 66)
  buffer[76] = 0x1a
  return new Uint8Array(buffer)
}

function shapefileZip(): Uint8Array {
  return zipSync({
    'upload.shp': pointShp(114.1, 22.6),
    'upload.shx': pointShx(),
    'upload.dbf': pointDbf(),
    'upload.prj': strToU8(WGS84_PRJ),
  })
}

describe('asset HTTP API', () => {
  const server = createRuntimeHttpServer(createNetworkPolicy({ CESIUM_AUTH_TOKEN: AUTH_TOKEN }))
  let baseUrl: string

  beforeAll(async () => {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address() as { port: number }
    baseUrl = `http://127.0.0.1:${address.port}`
  })

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  })

  function headers(sessionId: string): Record<string, string> {
    return {
      Authorization: `Bearer ${AUTH_TOKEN}`,
      'X-Cesium-Session-Id': sessionId,
    }
  }

  it('uploads one SHP ZIP, serves converted GeoJSON, and enforces ownership', async () => {
    const form = new FormData()
    const uploadBytes = Uint8Array.from(shapefileZip()).buffer as ArrayBuffer
    form.set('file', new File([uploadBytes], 'roads.zip', { type: 'application/zip' }))

    const upload = await fetch(baseUrl + '/api/sessions/thread-asset-a/assets', {
      method: 'POST',
      headers: headers('thread-asset-a'),
      body: form,
    })
    expect(upload.status).toBe(201)
    const uploaded = await upload.json() as {
      assetId: string
      eventId: string
      metadata: { featureCount?: number; crs?: string }
    }
    expect(uploaded.assetId).toMatch(/^asset_/)
    expect(uploaded.eventId).toBe(`asset_uploaded_${uploaded.assetId}`)
    expect(uploaded.metadata).toMatchObject({ featureCount: 1, crs: 'EPSG:4326' })

    const metadata = await fetch(baseUrl + `/api/assets/${uploaded.assetId}`, {
      headers: headers('thread-asset-a'),
    })
    expect(metadata.status).toBe(200)
    expect(await metadata.json()).toMatchObject({ assetId: uploaded.assetId, name: 'roads.zip' })

    const geojson = await fetch(baseUrl + `/api/assets/${uploaded.assetId}/data.geojson`, {
      headers: headers('thread-asset-a'),
    })
    expect(geojson.status).toBe(200)
    expect(geojson.headers.get('content-type')).toContain('application/geo+json')
    expect(await geojson.json()).toMatchObject({
      type: 'FeatureCollection',
      features: [{ properties: { name: 'Uploaded' } }],
    })

    const preview = await fetch(baseUrl + `/api/assets/${uploaded.assetId}/data.geojson?preview=1`, {
      headers: headers('thread-asset-a'),
    })
    expect(preview.status).toBe(200)
    expect(preview.headers.get('x-cesium-preview-simplified')).toBe('false')
    expect(await preview.json()).toMatchObject({
      type: 'FeatureCollection',
      features: [{ properties: { name: 'Uploaded' } }],
    })

    const deniedPreview = await fetch(baseUrl + `/api/assets/${uploaded.assetId}/data.geojson?preview=1`, {
      headers: headers('thread-asset-b'),
    })
    expect(deniedPreview.status).toBe(404)

    const denied = await fetch(baseUrl + `/api/assets/${uploaded.assetId}/data.geojson`, {
      headers: headers('thread-asset-b'),
    })
    expect(denied.status).toBe(404)

    const download = await fetch(baseUrl + `/api/assets/${uploaded.assetId}/download`, {
      headers: headers('thread-asset-a'),
    })
    expect(download.status).toBe(200)
    expect(download.headers.get('content-disposition')).toContain('roads.zip')
    expect((await download.arrayBuffer()).byteLength).toBeGreaterThan(0)

    const removed = await fetch(baseUrl + `/api/assets/${uploaded.assetId}`, {
      method: 'DELETE',
      headers: headers('thread-asset-a'),
    })
    expect(removed.status).toBe(204)
  })

  it('stores interactive LineString as one recoverable GeoJSON layer and restores it on reconnect', async () => {
    const sessionId = 'drawing-line-session'
    const geometry = {
      type: 'LineString',
      coordinates: [[116.397, 39.908], [116.405, 39.915], [116.41, 39.92]],
    }
    const response = await fetch(baseUrl + `/api/sessions/${sessionId}/drawings`, {
      method: 'POST',
      headers: { ...headers(sessionId), 'Content-Type': 'application/json' },
      body: JSON.stringify({ geometry, name: '测试线路', color: '#2266CC', requestId: 'retry-line-0001' }),
    })
    expect(response.status).toBe(201)
    const drawing = await response.json() as {
      assetId: string; assetPath: string; layerId: string; name: string
      style: { color: string; strokeWidth: number }
    }
    expect(drawing).toMatchObject({
      name: '测试线路', layerId: expect.stringMatching(/^drawing_/),
      assetId: expect.stringMatching(/^asset_/), style: { color: '#2266CC', strokeWidth: 3 },
    })
    const repeat = await fetch(baseUrl + `/api/sessions/${sessionId}/drawings`, {
      method: 'POST', headers: { ...headers(sessionId), 'Content-Type': 'application/json' },
      body: JSON.stringify({ geometry, name: '测试线路', color: '#2266CC', requestId: 'retry-line-0001' }),
    })
    expect(repeat.status).toBe(200)
    expect(await repeat.json()).toMatchObject({ layerId: drawing.layerId, assetId: drawing.assetId })
    const conflicting = await fetch(baseUrl + `/api/sessions/${sessionId}/drawings`, {
      method: 'POST', headers: { ...headers(sessionId), 'Content-Type': 'application/json' },
      body: JSON.stringify({ geometry, name: '另一条线路', color: '#2266CC', requestId: 'retry-line-0001' }),
    })
    expect(conflicting.status).toBe(409)
    const inventory = await fetch(baseUrl + `/api/sessions/${sessionId}/assets`, { headers: headers(sessionId) })
    expect((await inventory.json() as unknown[])).toHaveLength(1)
    const assetResponse = await fetch(baseUrl + drawing.assetPath, { headers: headers(sessionId) })
    expect(assetResponse.status).toBe(200)
    expect(await assetResponse.json()).toMatchObject({
      type: 'FeatureCollection',
      features: [{ geometry, properties: { name: '测试线路', source: 'viewer-drawing' } }],
    })
    const otherSession = await fetch(baseUrl + drawing.assetPath.split('?')[0], {
      headers: headers('drawing-other-session'),
    })
    expect(otherSession.status).toBe(404)

    const browser = new WebSocket(baseUrl.replace('http:', 'ws:') + `/?session=${sessionId}`,
      ['cesium-mcp', `cesium-token.${Buffer.from(AUTH_TOKEN).toString('base64url')}`],
      { origin: baseUrl })
    try {
      const restored = new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Viewer restore was not delivered')), 2500)
        browser.on('message', raw => {
          const message = JSON.parse(raw.toString()) as {
            id: string; method: string; params: Record<string, unknown>
          }
          if (message.method !== 'session.restoreState') return
          clearTimeout(timer)
          browser.send(JSON.stringify({ id: message.id, result: { success: true } }))
          resolve(message.params)
        })
        browser.on('error', error => { clearTimeout(timer); reject(error) })
      })
      await new Promise<void>((resolve, reject) => {
        browser.once('open', resolve)
        browser.once('error', reject)
      })
      const snapshot = await restored as {
        layers: Array<{ id: string; assetId: string; loadOptions: Record<string, unknown> }>
      }
      expect(snapshot.layers).toContainEqual(expect.objectContaining({
        id: drawing.layerId, assetId: drawing.assetId,
        loadOptions: { style: expect.objectContaining({ color: '#2266CC' }) },
      }))
    } finally {
      browser.close()
      await new Promise<void>(resolve => browser.once('close', resolve))
    }
  })

  it('edits an immutable LineString asset with version checks, retries and reconnect restoration', async () => {
    const sessionId = 'drawing-edit-session'
    const endpoint = baseUrl + `/api/sessions/${sessionId}/drawings`
    const original = { type: 'LineString', coordinates: [[116.3, 39.8], [116.4, 39.9]] }
    const edited = { type: 'LineString', coordinates: [[116.3, 39.8], [116.45, 39.96], [116.4, 39.9]] }
    const jsonHeaders = { ...headers(sessionId), 'Content-Type': 'application/json' }
    const created = await fetch(endpoint, {
      method: 'POST', headers: jsonHeaders,
      body: JSON.stringify({ geometry: original, name: '可编辑道路', requestId: 'edit-seed-00001' }),
    })
    expect(created.status).toBe(201)
    const first = await created.json() as { layerId: string; assetId: string }
    const editingEndpoint = endpoint + '/' + encodeURIComponent(first.layerId)
    const loaded = await fetch(editingEndpoint, { headers: headers(sessionId) })
    expect(loaded.status).toBe(200)
    expect(await loaded.json()).toMatchObject({
      layerId: first.layerId, assetId: first.assetId, geometry: original,
    })
    const updatePayload = { expectedAssetId: first.assetId, requestId: 'edit-request-00001', geometry: edited }
    const updated = await fetch(editingEndpoint, {
      method: 'PUT', headers: jsonHeaders, body: JSON.stringify(updatePayload),
    })
    expect(updated.status).toBe(200)
    const next = await updated.json() as { assetId: string; layerId: string; assetPath: string }
    expect(next.layerId).toBe(first.layerId)
    expect(next.assetId).not.toBe(first.assetId)
    expect((await fetch(editingEndpoint, { headers: headers(sessionId) })).status).toBe(200)
    const bytes = await fetch(baseUrl + next.assetPath, { headers: headers(sessionId) })
    expect((await bytes.json())).toMatchObject({ features: [{ geometry: edited }] })
    const staleAsset = await fetch(baseUrl + `/api/assets/${first.assetId}`, { headers: headers(sessionId) })
    expect(staleAsset.status).toBe(404)
    const sameReplay = await fetch(editingEndpoint, {
      method: 'PUT', headers: jsonHeaders, body: JSON.stringify(updatePayload),
    })
    expect(sameReplay.status).toBe(200)
    expect((await sameReplay.json() as { assetId: string }).assetId).toBe(next.assetId)
    const modified = await fetch(editingEndpoint, {
      method: 'PUT', headers: jsonHeaders,
      body: JSON.stringify({ ...updatePayload, requestId: 'edit-request-00002' }),
    })
    expect(modified.status).toBe(409)
    const mismatchedReplay = await fetch(editingEndpoint, {
      method: 'PUT', headers: jsonHeaders,
      body: JSON.stringify({ ...updatePayload, geometry: original }),
    })
    expect(mismatchedReplay.status).toBe(409)
    const mismatchType = await fetch(editingEndpoint, {
      method: 'PUT', headers: jsonHeaders,
      body: JSON.stringify({ ...updatePayload, expectedAssetId: next.assetId,
        requestId: 'edit-request-00003', geometry: { type: 'Point', coordinates: [116, 39] } }),
    })
    expect(mismatchType.status).toBe(400)
    const list = await fetch(baseUrl + `/api/sessions/${sessionId}/assets`, { headers: headers(sessionId) })
    expect((await list.json() as unknown[])).toHaveLength(1)
    const forbidden = await fetch(editingEndpoint, { headers: headers('another-edit-session') })
    expect(forbidden.status).toBe(400)
    const invisibleLayer = await fetch(endpoint + '/not-a-drawing', { headers: headers(sessionId) })
    expect(invisibleLayer.status).toBe(404)

    const ws = new WebSocket(baseUrl.replace('http:', 'ws:') + `/?session=${sessionId}`,
      ['cesium-mcp', `cesium-token.${Buffer.from(AUTH_TOKEN).toString('base64url')}`],
      { origin: baseUrl })
    try {
      const restored = new Promise<Array<{ id: string; assetId: string }>>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Updated restore was not delivered')), 2500)
        ws.on('message', raw => {
          const message = JSON.parse(raw.toString()) as {
            id: string; method: string; params: { layers: Array<{ id: string; assetId: string }> }
          }
          if (message.method !== 'session.restoreState') return
          clearTimeout(timer)
          ws.send(JSON.stringify({ id: message.id, result: { success: true } }))
          resolve(message.params.layers)
        })
        ws.on('error', error => { clearTimeout(timer); reject(error) })
      })
      await new Promise<void>((resolve, reject) => {
        ws.once('open', resolve)
        ws.once('error', reject)
      })
      expect(await restored).toContainEqual(expect.objectContaining({ id: first.layerId, assetId: next.assetId }))
    } finally {
      ws.close()
      await new Promise<void>(resolve => ws.once('close', resolve))
    }
  })

  it('creates versions from explicit successful Run completion, rejects incomplete/failed runs, and retries idempotently', async () => {
    const sid = 'run-callback-completion'
    const base = baseUrl + `/api/sessions/${sid}`
    const hdr = { ...headers(sid), 'Content-Type': 'application/json' }
    const notify = (body: Record<string, unknown>) => fetch(base + '/runs/completed', {
      method: 'POST', headers: hdr, body: JSON.stringify(body),
    })
    expect((await notify({ runId: 'first-run', status: 'failed' })).status).toBe(400)
    expect((await notify({ runId: 'first-run', status: 'cancelled' })).status).toBe(400)
    expect((await notify({ status: 'completed' })).status).toBe(400)
    const missingList = await fetch(base + '/checkpoints', { headers: headers(sid) })
    expect(missingList.status).toBe(404)
    const create = await fetch(base + '/drawings', {
      method: 'POST', headers: hdr, body: JSON.stringify({
        requestId: 'run-callback-drawing-01',
        geometry: { type: 'Point', coordinates: [114.1, 22.5] },
      }),
    })
    expect(create.status).toBe(201)
    const completed = await notify({
      runId: 'run-callback-001', status: 'completed',
      messageId: 'message-001', label: '第一轮地图建模',
    })
    expect(completed.status).toBe(200)
    const initial = await completed.json() as { sessionId: string; checkpoint: { id: string; runId: string; messageId: string } }
    expect(initial).toMatchObject({ sessionId: sid, checkpoint: { runId: 'run-callback-001', messageId: 'message-001' } })
    const retried = await notify({
      runId: 'run-callback-001', status: 'completed', label: '重试不得覆盖',
    })
    expect(retried.status).toBe(200)
    expect((await retried.json() as typeof initial).checkpoint.id).toBe(initial.checkpoint.id)
    const listing = await fetch(base + '/checkpoints', { headers: headers(sid) })
    expect((await listing.json() as { checkpoints: unknown[] }).checkpoints).toHaveLength(1)
    const crossing = await fetch(base + '/runs/completed', {
      method: 'POST', headers: { ...headers('other-run-session'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ runId: 'run-callback-002', status: 'completed' }),
    })
    expect(crossing.status).toBe(400)
    const unauthenticated = await fetch(base + '/runs/completed', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Cesium-Session-Id': sid },
      body: JSON.stringify({ runId: 'run-callback-003', status: 'completed' }),
    })
    expect(unauthenticated.status).toBe(401)
  })

  it('checkpoints multiple chat turns, previews immutable versions and forks from an older effect', async () => {
    const sessionId = 'checkpoint-history-session'
    const headersJson = { ...headers(sessionId), 'Content-Type': 'application/json' }
    const root = baseUrl + `/api/sessions/${sessionId}`
    const draw = async (name: string, coordinates: number[][], requestId: string) => {
      const response = await fetch(root + '/drawings', {
        method: 'POST', headers: headersJson,
        body: JSON.stringify({ name, requestId, geometry: { type: 'LineString', coordinates } }),
      })
      expect(response.status).toBe(201)
      return response.json() as Promise<{ assetId: string; layerId: string }>
    }
    const first = await draw('历史道路', [[110, 20], [111, 21]], 'history-draw-0001')
    const save = (data: Record<string, unknown>) => fetch(root + '/checkpoints', {
      method: 'POST', headers: headersJson, body: JSON.stringify(data),
    })
    const c1 = await save({ runId: 'run-one', messageId: 'msg-1', label: '初次道路布局' })
    expect(c1.status).toBe(201)
    const v1 = await c1.json() as { id: string; label: string; layerCount: number; revision: number }
    expect(v1).toMatchObject({ id: expect.stringMatching(/^scene_/), label: '初次道路布局', layerCount: 1 })
    const repeated = await save({ runId: 'run-one', label: '不会覆盖旧标签' })
    expect((await repeated.json() as { id: string }).id).toBe(v1.id)
    const second = await draw('新版绿化', [[112, 22], [113, 23]], 'history-draw-0002')
    const c2 = await save({ runId: 'run-two', messageId: 'msg-2' })
    expect(c2.status).toBe(201)
    const v2 = await c2.json() as { id: string; parentId: string; revision: number }
    expect(v2.parentId).toBe(v1.id)
    const versionsRes = await fetch(root + '/checkpoints', { headers: headers(sessionId) })
    const versions = await versionsRes.json() as { revision: number; sceneFingerprint: string; checkpoints: Array<{id: string}> }
    expect(versions.checkpoints.map(item => item.id)).toEqual([v1.id, v2.id])
    const oldPreview = await fetch(root + '/checkpoints/' + v1.id + '/restore', { headers: headers(sessionId) })
    expect(oldPreview.status).toBe(200)
    const snapshot = await oldPreview.json() as { layers: Array<{ id: string; assetId: string }> }
    expect(snapshot.layers).toEqual([expect.objectContaining({ id: first.layerId, assetId: first.assetId })])
    expect(snapshot.layers.find(layer => layer.id === second.layerId)).toBeUndefined()
    const latest = await fetch(root + '/scene-current', { headers: headers(sessionId) })
    expect((await latest.json() as { layers: unknown[] }).layers).toHaveLength(2)
    // Historical previews cannot change the live MapSession.
    const list = await fetch(root + '/checkpoints', { headers: headers(sessionId) })
    expect((await list.json() as { revision: number }).revision).toBe(versions.revision)
    const wrongRev = await fetch(root + '/checkpoints/' + v1.id + '/fork', {
      method: 'POST', headers: headersJson, body: JSON.stringify({ expectedRevision: versions.revision + 5, expectedSceneFingerprint: versions.sceneFingerprint }),
    })
    expect(wrongRev.status).toBe(409)
    const forkResponse = await fetch(root + '/checkpoints/' + v1.id + '/fork', {
      method: 'POST', headers: headersJson, body: JSON.stringify({ expectedRevision: versions.revision, expectedSceneFingerprint: versions.sceneFingerprint }),
    })
    expect(forkResponse.status).toBe(201)
    const fork = await forkResponse.json() as { checkpoint: { id: string; parentId: string } }
    expect(fork.checkpoint.parentId).toBe(v1.id)
    const after = await fetch(root + '/scene-current', { headers: headers(sessionId) })
    expect((await after.json() as { layers: Array<{ assetId: string }> }).layers).toEqual([
      expect.objectContaining({ assetId: first.assetId }),
    ])
    const v2After = await fetch(root + '/checkpoints/' + v2.id + '/restore', { headers: headers(sessionId) })
    expect((await v2After.json() as { layers: unknown[] }).layers).toHaveLength(2)
    const forbidden = await fetch(root + '/checkpoints/' + v1.id, { headers: headers('other-checkpoint-session') })
    expect(forbidden.status).toBe(400)
    const invalid = await save({ runId: 'abc', label: '<bad>', unexpected: true })
    expect(invalid.status).toBe(400)
    // Both historical asset versions remain accessible despite the fork.
    expect((await fetch(baseUrl + `/api/assets/${second.assetId}`, { headers: headers(sessionId) })).status).toBe(200)
    expect((await fetch(baseUrl + `/api/assets/${second.assetId}`, {
      method: 'DELETE', headers: headers(sessionId),
    })).status).toBe(409)
  })

  it('keeps old geometry bytes after a checkpoint when later edits replace its asset', async () => {
    const sid = 'checkpoint-edit-history'
    const root = baseUrl + `/api/sessions/${sid}`
    const hdr = { ...headers(sid), 'Content-Type': 'application/json' }
    const creation = await fetch(root + '/drawings', {
      method: 'POST', headers: hdr, body: JSON.stringify({ requestId: 'checkpoint-create-1',
        geometry: { type: 'LineString', coordinates: [[100, 20], [110, 25]] } }),
    })
    const original = await creation.json() as { layerId: string; assetId: string }
    await fetch(root + '/checkpoints', {
      method: 'POST', headers: hdr, body: JSON.stringify({ runId: 'turn-first' }),
    })
    const updated = await fetch(root + '/drawings/' + original.layerId, {
      method: 'PUT', headers: hdr, body: JSON.stringify({
        expectedAssetId: original.assetId, requestId: 'checkpoint-edit-1',
        geometry: { type: 'LineString', coordinates: [[100, 20], [102, 21], [110, 25]] },
      }),
    })
    expect(updated.status).toBe(200)
    const next = await updated.json() as { assetId: string }
    expect(next.assetId).not.toBe(original.assetId)
    expect((await fetch(baseUrl + `/api/assets/${original.assetId}/data.geojson`, {
      headers: headers(sid),
    })).status).toBe(200)
    expect((await fetch(baseUrl + `/api/assets/${original.assetId}`, {
      method: 'DELETE', headers: headers(sid),
    })).status).toBe(409)
    const inventory = await fetch(root + '/assets', { headers: headers(sid) })
    expect((await inventory.json() as unknown[])).toHaveLength(2)
  })

  it('rejects invalid and mismatched interactive drawings without storing assets', async () => {
    const sessionId = 'drawing-invalid-session'
    const endpoint = baseUrl + `/api/sessions/${sessionId}/drawings`
    const invalid = [
      { geometry: { type: 'LineString', coordinates: [[114, 22]] } },
      { geometry: { type: 'LineString', coordinates: [[114, 22], [114, 22]] } },
      { geometry: { type: 'Polygon', coordinates: [[[114, 22], [115, 22], [115, 23]]] } },
      { geometry: { type: 'Point', coordinates: [114, 91] } },
    ]
    for (const drawing of invalid) {
      const response = await fetch(endpoint, {
        method: 'POST', headers: { ...headers(sessionId), 'Content-Type': 'application/json' },
        body: JSON.stringify(drawing),
      })
      expect(response.status).toBe(400)
    }
    const mismatch = await fetch(endpoint, {
      method: 'POST', headers: { ...headers('another-drawing-session'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ geometry: { type: 'Point', coordinates: [114, 22] } }),
    })
    expect(mismatch.status).toBe(400)
    const method = await fetch(endpoint, { headers: headers(sessionId) })
    expect(method.status).toBe(405)
    const assets = await fetch(baseUrl + `/api/sessions/${sessionId}/assets`, { headers: headers(sessionId) })
    expect(assets.status).toBe(200)
    expect(await assets.json()).toEqual([])
  })

  it('rejects a path/header session mismatch', async () => {
    const form = new FormData()
    const uploadBytes = Uint8Array.from(shapefileZip()).buffer as ArrayBuffer
    form.set('file', new File([uploadBytes], 'roads.zip', { type: 'application/zip' }))

    const response = await fetch(baseUrl + '/api/sessions/thread-asset-b/assets', {
      method: 'POST',
      headers: headers('thread-asset-a'),
      body: form,
    })
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: expect.stringContaining('Conflicting') })
  })

  it('keeps authentication and session routing as separate requirements', async () => {
    const authenticatedWithoutSession = await fetch(baseUrl + '/api/sessions/thread-asset-a/assets', {
      headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
    })
    expect(authenticatedWithoutSession.status).toBe(400)
    expect(await authenticatedWithoutSession.json()).toMatchObject({
      error: expect.stringContaining('require'),
    })

    const sessionWithoutAuthentication = await fetch(baseUrl + '/api/sessions/thread-asset-a/assets', {
      headers: { 'X-Cesium-Session-Id': 'thread-asset-a' },
    })
    expect(sessionWithoutAuthentication.status).toBe(401)
  })

  it('rejects unsafe upload filenames before asset parsing', async () => {
    const form = new FormData()
    const uploadBytes = Uint8Array.from(shapefileZip()).buffer as ArrayBuffer
    form.set('file', new File([uploadBytes], 'bad\\name.zip', { type: 'application/zip' }))

    const response = await fetch(baseUrl + '/api/sessions/thread-asset-a/assets', {
      method: 'POST',
      headers: headers('thread-asset-a'),
      body: form,
    })
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({
      error: 'Asset filename must be a safe basename up to 255 characters',
    })
  })

  it('returns a client error for an invalid shapefile archive', async () => {
    const form = new FormData()
    form.set('file', new File([
      new Uint8Array([0, 1, 2, 3]),
    ], 'broken.zip', { type: 'application/zip' }))

    const response = await fetch(baseUrl + '/api/sessions/thread-asset-a/assets', {
      method: 'POST',
      headers: headers('thread-asset-a'),
      body: form,
    })
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'Invalid ZIP archive' })
  })

  it('returns 400 for malformed percent-encoding in asset routes', async () => {
    const malformedSession = await fetch(baseUrl + '/api/sessions/%E0%A4%A/assets', {
      headers: headers('thread-asset-a'),
    })
    expect(malformedSession.status).toBe(400)
    expect(await malformedSession.json()).toEqual({ error: 'Invalid session path encoding' })

    const malformedAsset = await fetch(baseUrl + '/api/assets/%E0%A4%A', {
      headers: headers('thread-asset-a'),
    })
    expect(malformedAsset.status).toBe(400)
    expect(await malformedAsset.json()).toEqual({ error: 'Invalid asset path encoding' })
  })
})
