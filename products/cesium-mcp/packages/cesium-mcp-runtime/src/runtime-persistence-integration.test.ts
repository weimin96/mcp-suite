import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'

import { createRuntimeApp } from './runtime-app.js'

async function fileBackedApp(sessionId: string) {
  const directory = await mkdtemp(join(tmpdir(), 'cesium-write-ack-'))
  const config = { env: { CESIUM_STATE_DIR: directory } }
  const app = createRuntimeApp(config)
  const snapshot = join(directory, 'sessions', createHash('sha256').update(sessionId).digest('hex') + '.json')
  return { app, config, directory, snapshot }
}

async function fileBackedRuntime(sessionId: string) {
  const fixture = await fileBackedApp(sessionId)
  const listener = fixture.app.createHttpServer().listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const origin = 'http://127.0.0.1:' + (listener.address() as { port: number }).port
  return { ...fixture, origin }
}

function sceneRequest(origin: string, session: string, route: string): string {
  return origin + '/api/sessions/' + session + '/' + route + '?session=' + session
}

function createBoundMcpClient(app: ReturnType<typeof createRuntimeApp>, sessionId: string) {
  const handler = app.createCesiumMcpHttpHandler()
  async function request(method: 'tools/call' | 'tools/list', params: object = {}) {
    const response = await handler.fetch(new Request('http://localhost/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'X-Cesium-Session-Id': sessionId,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }))
    expect(response.status).toBe(200)
    const body = await response.text()
    return JSON.parse(body.split(/\r?\n/).find(line => line.startsWith('data:'))?.slice(5) ?? body)
  }
  return {
    request,
    call: (name: string, args: object = {}) => request('tools/call', { name, arguments: args }),
  }
}

describe('Runtime write acknowledgment against file storage', () => {
  it('reports failed WS notes and HTTP drawings, then confirms one copy of each after retry', async () => {
    const sessionId = 'ack-fixture'
    const { app, origin, config, directory, snapshot } = await fileBackedRuntime(sessionId)
    let socket: WebSocket | undefined
    let repaired = false
    try {
      // A directory at the target filename causes the actual snapshot rename to fail.
      await mkdir(snapshot)
      socket = new WebSocket(origin.replace('http:', 'ws:') + '/?session=' + sessionId, ['cesium-mcp'])
      await once(socket, 'open')
      const submitNote = async (id: string) => {
        const reply = once(socket!, 'message')
        socket!.send(JSON.stringify({
          jsonrpc: '2.0', id, method: 'session.event',
          params: { eventId: 'durable-note', type: 'note.submitted', payload: { text: 'one note' } },
        }))
        const [raw] = await reply
        const response = JSON.parse(raw.toString())
        expect(response.id).toBe(id)
        return response
      }
      const draw = () => fetch(sceneRequest(origin, sessionId, 'drawings'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          requestId: 'durable-drawing', name: 'one drawing', geometry: { type: 'Point', coordinates: [113, 22] },
        }),
      })

      const noteError = await submitNote('first')
      expect(noteError.result).toBeUndefined()
      expect(noteError.error).toMatchObject({ code: -32000, message: expect.stringContaining('persistence') })
      const rejectedDrawing = await draw()
      expect(rejectedDrawing.status).toBe(503)
      expect(await rejectedDrawing.json()).toMatchObject({ error: expect.stringContaining('persistence') })

      await rm(snapshot, { recursive: true })
      repaired = true
      expect((await submitNote('retry')).result).toEqual({
        accepted: true, eventId: 'durable-note', duplicate: true,
      })
      const replay = await draw()
      expect(replay.status).toBe(200)
      const drawing = await replay.json()
      const persisted = JSON.parse(await readFile(snapshot, 'utf8'))
      expect(persisted.notes.map((note: { text: string }) => note.text)).toEqual(['one note'])
      expect(persisted.layers).toEqual([expect.objectContaining({
        id: drawing.layerId, dataRefId: drawing.assetId,
      })])

      await app.stop()
      const reopened = createRuntimeApp(config)
      try {
        const listener = reopened.createHttpServer().listen(0, '127.0.0.1')
        await once(listener, 'listening')
        const nextOrigin = 'http://127.0.0.1:' + (listener.address() as { port: number }).port
        const scene = await (await fetch(sceneRequest(nextOrigin, sessionId, 'scene-current'))).json()
        expect(scene.notes).toHaveLength(1)
        expect(scene.layers).toHaveLength(1)
        const geometry = await fetch(nextOrigin + drawing.assetPath)
        expect(geometry.status).toBe(200)
        expect((await geometry.json()).features[0].geometry.coordinates).toEqual([113, 22])
      } finally {
        await reopened.stop()
      }
    } finally {
      socket?.terminate()
      if (!repaired) await rm(snapshot, { recursive: true, force: true })
      await app.stop()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('waits for a disconnected Viewer GeoJSON layer to be readable from the snapshot before MCP success', async () => {
    const sessionId = 'mcp-durable-geojson'
    const { app, origin, directory, snapshot } = await fileBackedRuntime(sessionId)
    try {
      const response = await fetch(origin + '/mcp?session=' + sessionId, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'tools/call',
          params: {
            name: 'addGeoJsonLayer',
            arguments: {
              id: 'geojson-fixture',
              data: {
                type: 'FeatureCollection',
                features: [{ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [113, 22] } }],
              },
            },
          },
        }),
      })
      expect(response.status).toBe(200)
      const text = await response.text()
      const { result, error } = JSON.parse(text.split(/\r?\n/).find(line => line.startsWith('data:'))?.slice(5) ?? text)
      expect(error).toBeUndefined()
      expect(result.isError).not.toBe(true)
      const persisted = JSON.parse(await readFile(snapshot, 'utf8'))
      expect(persisted.layers).toEqual([expect.objectContaining({
        id: 'geojson-fixture', dataRefId: expect.any(String),
      })])
    } finally {
      await app.stop()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('validates the whole default-toolset scene batch and persists one revision across restart', async () => {
    const sessionId = 'batch-scene'
    const { app, config, directory, snapshot } = await fileBackedApp(sessionId)
    const { call, request } = createBoundMcpClient(app, sessionId)
    const batch = (expectedRevision: number, operations: object[], extra: object = {}) =>
      call('executeSceneBatch', { expectedRevision, operations, ...extra })
    const resultBody = (response: Awaited<ReturnType<typeof batch>>) =>
      JSON.parse(response.result.content[0].text)
    const view = { op: 'setView', longitude: 114, latitude: 22, sceneMode: '3D' }
    const hide = { op: 'setLayerVisibility', layer: { alias: 'west' }, visible: false }
    try {
      const listed = await request('tools/list')
      expect(listed.result.tools).toEqual(expect.arrayContaining([
        expect.objectContaining({
          name: 'executeSceneBatch',
          inputSchema: expect.objectContaining({
            required: expect.arrayContaining(['operations', 'expectedRevision']),
            properties: expect.objectContaining({
              operations: expect.objectContaining({
                maxItems: 32, items: expect.objectContaining({ oneOf: expect.any(Array) }),
              }),
            }),
          }),
        }),
      ]))
      for (const [id, name] of [['west-layer', 'West'], ['middle-layer', 'Repeated'], ['east-layer', 'Repeated']]) {
        const response = await call('addGeoJsonLayer', {
          id, name,
          data: {
            type: 'FeatureCollection',
            features: [{ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [113, 22] } }],
          },
        })
        expect(response.result.isError).not.toBe(true)
      }
      const before = resultBody(await call('getMapContext'))
      const originalSnapshot = await readFile(snapshot, 'utf8')
      const aliases = [{ alias: 'west', layer: { name: 'West' } }]
      const rejects = [
        { operations: [view, { op: 'load3dTiles', url: 'https://example.com/tileset.json' }] },
        { operations: [view, { ...hide, layer: { name: 'Repeated' } }], code: 'invalid_operation' },
        { operations: [view, hide], code: 'invalid_operation' },
        {
          operations: [view, hide, { op: 'reorderLayers', layers: [{ alias: 'west' }, { id: 'west-layer' }] }],
          extra: { aliases },
          code: 'invalid_operation',
        },
        { operations: [view], extra: { sessionId: 'other-thread' } },
        { operations: [view], extra: { dryRun: true } },
      ]
      for (const rejection of rejects) {
        const response = await batch(before.revision, rejection.operations, rejection.extra)
        expect(response.result?.isError || Boolean(response.error)).toBe(true)
        if (rejection.code) expect(resultBody(response)).toMatchObject({ code: rejection.code })
        expect(resultBody(await call('getMapContext'))).toEqual(before)
        expect(await readFile(snapshot, 'utf8')).toBe(originalSnapshot)
      }

      const operations = [view, hide, {
        op: 'reorderLayers', layers: [{ id: 'east-layer' }, { alias: 'west' }],
      }]
      const concurrent = await Promise.all([
        batch(before.revision, operations, { aliases }),
        batch(before.revision, operations, { aliases }),
      ])
      expect(concurrent.map(resultBody)).toEqual(expect.arrayContaining([
        {
          success: true, revision: before.revision + 1, storage: 'persistent', viewer: 'not_dispatched',
          operations: [
            { op: 'setView' },
            { op: 'setLayerVisibility', layerId: 'west-layer' },
            { op: 'reorderLayers', layerCount: 2 },
          ],
        },
        expect.objectContaining({ success: false, code: 'revision_conflict' }),
      ]))

      const success = concurrent.find(response => response.result.isError !== true)
      expect(success.result.structuredContent).toEqual(resultBody(success))
      const saved = JSON.parse(await readFile(snapshot, 'utf8'))
      expect(saved.revision).toBe(before.revision + 1)
      expect(saved.layers.map((layer: { id: string }) => layer.id)).toEqual(['east-layer', 'middle-layer', 'west-layer'])
      expect(saved.layers[2].visible).toBe(false)
      await app.stop()

      const reopened = createRuntimeApp(config)
      try {
        const restored = resultBody(await createBoundMcpClient(reopened, sessionId).call('getMapContext'))
        expect(restored).toMatchObject({
          revision: before.revision + 1,
          lastView: { longitude: 114, latitude: 22, height: 50_000, sceneMode: '3D' },
          layers: [{ id: 'east-layer' }, { id: 'middle-layer' }, { id: 'west-layer', visible: false }],
        })
      } finally {
        await reopened.stop()
      }
    } finally {
      await app.stop()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('reports the committed revision when scene batch persistence cannot be confirmed', async () => {
    const sessionId = 'batch-write-failure'
    const { app, directory, snapshot } = await fileBackedApp(sessionId)
    const { call } = createBoundMcpClient(app, sessionId)
    try {
      await mkdir(snapshot)
      const context = await call('getMapContext')
      const { revision } = JSON.parse(context.result.content[0].text)
      const failed = await call('executeSceneBatch', {
        expectedRevision: revision, operations: [{ op: 'setView', longitude: 114, latitude: 22 }],
      })
      expect(failed.result.isError).toBe(true)
      expect(JSON.parse(failed.result.content[0].text)).toMatchObject({
        success: false, code: 'persistence_unconfirmed', revision: revision + 1,
      })
      const current = JSON.parse((await call('getMapContext')).result.content[0].text)
      expect(current).toMatchObject({ revision: revision + 1, lastView: { longitude: 114 } })
    } finally {
      await rm(snapshot, { recursive: true, force: true })
      await app.stop()
      await rm(directory, { recursive: true, force: true })
    }
  })

})
