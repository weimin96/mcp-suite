import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'

import { createRuntimeApp } from './runtime-app.js'

async function fileBackedRuntime(sessionId: string) {
  const directory = await mkdtemp(join(tmpdir(), 'cesium-write-ack-'))
  const config = { env: { CESIUM_STATE_DIR: directory } }
  const app = createRuntimeApp(config)
  const snapshot = join(directory, 'sessions', createHash('sha256').update(sessionId).digest('hex') + '.json')
  const listener = app.createHttpServer().listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const origin = 'http://127.0.0.1:' + (listener.address() as { port: number }).port
  return { app, origin, config, directory, snapshot }
}

function sceneRequest(origin: string, session: string, route: string): string {
  return origin + '/api/sessions/' + session + '/' + route + '?session=' + session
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
})
