import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'

import { createRuntimeHttpServer } from './index.js'
import { createNetworkPolicy } from './network-policy.js'

const MODERN_VERSION = '2026-07-28'
const AUTH_TOKEN = 'bound-session-secret'

interface BrowserCommand {
  id?: string
  method?: string
  params?: Record<string, unknown>
}

interface JsonRpcResponse {
  result?: Record<string, unknown>
  error?: Record<string, unknown>
}

function modernMeta(): Record<string, unknown> {
  return {
    'io.modelcontextprotocol/protocolVersion': MODERN_VERSION,
    'io.modelcontextprotocol/clientInfo': {
      name: 'bound-session-integration-test',
      version: '1.0.0',
    },
    'io.modelcontextprotocol/clientCapabilities': {},
  }
}

describe('thread-bound browser routing', () => {
  const server = createRuntimeHttpServer(createNetworkPolicy({ CESIUM_AUTH_TOKEN: AUTH_TOKEN }))
  const sockets: WebSocket[] = []
  let baseUrl: string

  beforeAll(async () => {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address() as { port: number }
    baseUrl = `http://127.0.0.1:${address.port}`
  })

  afterAll(async () => {
    for (const ws of sockets) ws.close()
    await Promise.all(sockets.map(ws => new Promise<void>(resolve => {
      if (ws.readyState === WebSocket.CLOSED) return resolve()
      ws.once('close', () => resolve())
    })))
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  })

  async function connectBrowser(sessionId: string, received: BrowserCommand[]): Promise<WebSocket> {
    return connectBrowserWithResponder(sessionId, received, () => ({ success: true }))
  }

  async function connectBrowserWithResponder(
    sessionId: string,
    received: BrowserCommand[],
    respond: (command: BrowserCommand) => Record<string, unknown> | Promise<Record<string, unknown>>,
  ): Promise<WebSocket> {
    const wsUrl = baseUrl.replace('http:', 'ws:') + `/?session=${encodeURIComponent(sessionId)}`
    const ws = new WebSocket(
      wsUrl,
      ['cesium-mcp', `cesium-token.${Buffer.from(AUTH_TOKEN).toString('base64url')}`],
      { origin: baseUrl },
    )
    sockets.push(ws)
    ws.on('message', raw => {
      const command = JSON.parse(raw.toString()) as BrowserCommand
      if (!command.method) return // ACKs for browser-originated events are not commands.
      received.push(command)
      if (command.id) {
        void Promise.resolve(respond(command)).then(result => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ id: command.id, result }))
          }
        })
      }
    })
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve())
      ws.once('error', reject)
    })
    return ws
  }

  async function callTool(
    requestId: number,
    sessionId: string,
    name: string,
    args: Record<string, unknown>,
  ): Promise<JsonRpcResponse> {
    const response = await fetch(baseUrl + '/mcp', {
      method: 'POST',
      headers: {
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${AUTH_TOKEN}`,
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': MODERN_VERSION,
        'Mcp-Method': 'tools/call',
        'Mcp-Name': name,
        'X-Cesium-Session-Id': sessionId,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: requestId,
        method: 'tools/call',
        params: {
          name,
          arguments: args,
          _meta: modernMeta(),
        },
      }),
    })
    expect(response.status).toBe(200)
    const text = await response.text()
    const dataLine = text.split(/\r?\n/).find(line => line.startsWith('data:'))
    return JSON.parse(dataLine ? dataLine.slice(5).trim() : text) as JsonRpcResponse
  }

  async function callFlyTo(
    requestId: number,
    sessionId: string,
    longitude: number,
  ): Promise<JsonRpcResponse> {
    const response = await fetch(baseUrl + '/mcp', {
      method: 'POST',
      headers: {
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${AUTH_TOKEN}`,
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': MODERN_VERSION,
        'Mcp-Method': 'tools/call',
        'Mcp-Name': 'flyTo',
        'X-Cesium-Session-Id': sessionId,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: requestId,
        method: 'tools/call',
        params: {
          name: 'flyTo',
          arguments: { longitude, latitude: 39.908, duration: 0 },
          _meta: modernMeta(),
        },
      }),
    })
    expect(response.status).toBe(200)
    const text = await response.text()
    const dataLine = text.split(/\r?\n/).find(line => line.startsWith('data:'))
    return JSON.parse(dataLine ? dataLine.slice(5).trim() : text) as JsonRpcResponse
  }

  async function callFlyToWithLegacyOverride(
    requestId: number,
    querySessionId: string,
    toolSessionId: string,
  ): Promise<JsonRpcResponse> {
    const response = await fetch(
      baseUrl + `/mcp?session=${encodeURIComponent(querySessionId)}`,
      {
        method: 'POST',
        headers: {
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${AUTH_TOKEN}`,
          'Content-Type': 'application/json',
          'MCP-Protocol-Version': MODERN_VERSION,
          'Mcp-Method': 'tools/call',
          'Mcp-Name': 'flyTo',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: requestId,
          method: 'tools/call',
          params: {
            name: 'flyTo',
            arguments: {
              longitude: 114.057,
              latitude: 22.543,
              duration: 0,
              sessionId: toolSessionId,
            },
            _meta: modernMeta(),
          },
        }),
      },
    )
    expect(response.status).toBe(200)
    const text = await response.text()
    const dataLine = text.split(/\r?\n/).find(line => line.startsWith('data:'))
    return JSON.parse(dataLine ? dataLine.slice(5).trim() : text) as JsonRpcResponse
  }

  it('forwards default DeerFlow point/line/polygon drawing to the bound Viewer', async () => {
    const sessionId = 'deerflow-core-geometry-thread'
    const commands: BrowserCommand[] = []
    await connectBrowserWithResponder(sessionId, commands, command => {
      if (command.method === 'addPolyline') {
        return { success: true, data: { entityId: 'line-entity-1' }, message: 'Polyline added' }
      }
      if (command.method === 'addMarker') {
        return { success: true, data: { entityId: 'marker-entity-1' }, message: 'Marker added' }
      }
      if (command.method === 'addPolygon') {
        return { success: true, data: { entityId: 'polygon-entity-1' }, message: 'Polygon added' }
      }
      if (command.method === 'removeEntity') return { success: true, message: 'Entity removed' }
      return { success: true }
    })

    const coordinates = [[116.39, 39.91], [116.4, 39.92], [116.41, 39.93]]
    const drawn = await callTool(201, sessionId, 'addPolyline', {
      coordinates, color: '#1177ee', width: 5, clampToGround: true,
    })
    expect(drawn.error).toBeUndefined()
    const content = (drawn.result as { content?: Array<{ text?: string }> })?.content
    expect(JSON.parse(content?.[0]?.text ?? '{}')).toMatchObject({
      success: true, data: { entityId: 'line-entity-1' },
    })
    expect(commands).toContainEqual(expect.objectContaining({
      method: 'addPolyline',
      params: expect.objectContaining({
        coordinates, color: '#1177ee', width: 5, clampToGround: true,
      }),
    }))

    const marker = await callTool(202, sessionId, 'addMarker', {
      longitude: 116.39, latitude: 39.91,
    })
    expect(marker.error).toBeUndefined()
    const polygon = await callTool(203, sessionId, 'addPolygon', {
      coordinates: [[116.39, 39.91], [116.4, 39.91], [116.4, 39.92]],
    })
    expect(polygon.error).toBeUndefined()
    const removed = await callTool(204, sessionId, 'removeEntity', {
      entityId: 'line-entity-1',
    })
    expect(removed.error).toBeUndefined()
    expect(commands.map(command => command.method)).toEqual([
      'addPolyline', 'addMarker', 'addPolygon', 'removeEntity',
    ])
  })

  it('routes concurrent DeerFlow threads only to their bound browser sessions', async () => {
    const threadACommands: BrowserCommand[] = []
    const threadBCommands: BrowserCommand[] = []
    await connectBrowser('deerflow-thread-a', threadACommands)
    await connectBrowser('deerflow-thread-b', threadBCommands)

    const a = await callFlyTo(1, 'deerflow-thread-a', 116.397)
    expect(a.error).toBeUndefined()
    expect(threadACommands).toHaveLength(1)
    expect(threadACommands[0]).toMatchObject({ method: 'flyTo' })
    expect(threadBCommands).toHaveLength(0)

    const b = await callFlyTo(2, 'deerflow-thread-b', 121.473)
    expect(b.error).toBeUndefined()
    expect(threadACommands).toHaveLength(1)
    expect(threadBCommands).toHaveLength(1)
    expect(threadBCommands[0]).toMatchObject({ method: 'flyTo' })
  })

  it('waits for the thread Viewer handshake when showMap opens an on-demand MCP App', async () => {
    const showMapCall = callTool(
      90,
      'deerflow-show-map-thread',
      'showMap',
      {},
    )

    // The MCP tool call is visible to the host before its result is returned.
    // Simulate the host mounting the MCP App and its nested Viewer shortly
    // after seeing that call.
    await new Promise(resolve => setTimeout(resolve, 120))
    await connectBrowser('deerflow-show-map-thread', [])

    const response = await showMapCall
    expect(response.error).toBeUndefined()
    const content = (response.result as {
      content?: Array<{ text?: string }>
    })?.content
    const payload = JSON.parse(content?.[0]?.text ?? '{}') as {
      success?: boolean
      connected?: boolean
      sessionId?: string
      waitedMs?: number
    }
    expect(payload).toMatchObject({
      success: true,
      connected: true,
      sessionId: 'deerflow-show-map-thread',
    })
    expect(payload.waitedMs).toBeGreaterThanOrEqual(50)
  })

  it('showMap reports connected only after the Viewer finishes restoring durable layers', async () => {
    const sessionId = 'showmap-waits-for-restoration'
    const staged = await callTool(192, sessionId, 'addGeoJsonLayer', {
      id: 'showmap-staged',
      data: {
        type: 'FeatureCollection',
        features: [{ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [115, 23] } }],
      },
    })
    expect(staged.error).toBeUndefined()

    let finished = false
    const showMap = callTool(193, sessionId, 'showMap', {}).then(response => {
      finished = true
      return response
    })
    let releaseRestore!: () => void
    const hold = new Promise<void>(resolve => { releaseRestore = resolve })
    const commands: BrowserCommand[] = []
    await connectBrowserWithResponder(sessionId, commands, async command => {
      if (command.method === 'session.restoreState') await hold
      return { success: true }
    })
    const deadline = Date.now() + 2_000
    while (!commands.some(item => item.method === 'session.restoreState') && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    expect(commands[0]?.method).toBe('session.restoreState')
    const statusResponse = await fetch(baseUrl + '/api/status', {
      headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
    })
    const restoringStatus = await statusResponse.json() as {
      readiness?: Record<string, unknown>
    }
    expect(restoringStatus.readiness?.[sessionId]).toBe('restoring')
    await new Promise(resolve => setTimeout(resolve, 150))
    expect(finished).toBe(false)

    releaseRestore()
    const response = await showMap
    expect(response.error).toBeUndefined()
    const content = (response.result as { content?: Array<{ text?: string }> })?.content
    expect(JSON.parse(content?.[0]?.text ?? '{}')).toMatchObject({
      success: true,
      connected: true,
      sessionId,
    })
    const readyStatusResponse = await fetch(baseUrl + '/api/status', {
      headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
    })
    const readyStatus = await readyStatusResponse.json() as { readiness?: Record<string, unknown> }
    expect(readyStatus.readiness?.[sessionId]).toBe('ready')
  })

  it('stages GeoJSON before the Viewer connects and restores it on handshake', async () => {
    const sessionId = 'deerflow-staged-geojson-thread'
    const response = await callTool(
      91,
      sessionId,
      'addGeoJsonLayer',
      {
        id: 'staged-layer',
        name: 'Staged layer',
        data: {
          type: 'FeatureCollection',
          features: [
            {
              type: 'Feature',
              properties: { name: 'staged-point' },
              geometry: { type: 'Point', coordinates: [114.0579, 22.5431] },
            },
          ],
        },
        style: { opacity: 0.5 },
        labelField: 'name',
      },
    )

    expect(response.error).toBeUndefined()
    const content = (response.result as {
      content?: Array<{ text?: string }>
    })?.content
    const payload = JSON.parse(content?.[0]?.text ?? '{}') as {
      success?: boolean
      message?: string
      data?: Record<string, unknown>
    }
    expect(payload).toMatchObject({
      success: true,
      data: {
        id: 'staged-layer',
        name: 'Staged layer',
        type: 'GeoJSON',
        visible: true,
        color: '#3B82F6',
      },
    })
    expect(payload.message).toContain('will be restored when the Viewer connects')

    const commands: BrowserCommand[] = []
    await connectBrowserWithResponder(sessionId, commands, () => ({ success: true }))
    const deadline = Date.now() + 2_000
    while (
      !commands.some(command => command.method === 'session.restoreState')
      && Date.now() < deadline
    ) {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    const restore = commands.find(command => command.method === 'session.restoreState')
    expect(restore).toBeDefined()
    expect(restore?.params).toMatchObject({
      layers: [
        {
          id: 'staged-layer',
          name: 'Staged layer',
          visible: true,
          loadOptions: {
            style: { opacity: 0.5 },
            labelField: 'name',
          },
        },
      ],
    })
  })

  it('holds commands until historical layers finish restoring', async () => {
    const sessionId = 'readiness-staged-layer'
    const staged = await callTool(170, sessionId, 'addGeoJsonLayer', {
      id: 'restored-point',
      data: {
        type: 'FeatureCollection',
        features: [{
          type: 'Feature',
          properties: {},
          geometry: { type: 'Point', coordinates: [114, 22] },
        }],
      },
    })
    expect(staged.error).toBeUndefined()

    let releaseRestore!: () => void
    const restoreGate = new Promise<void>(resolve => { releaseRestore = resolve })
    const commands: BrowserCommand[] = []
    await connectBrowserWithResponder(sessionId, commands, async command => {
      if (command.method === 'session.restoreState') await restoreGate
      return { success: true }
    })
    const command = callFlyTo(171, sessionId, 114.02)
    const deadline = Date.now() + 2000
    while (!commands.some(entry => entry.method === 'session.restoreState') && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    expect(commands.map(entry => entry.method)).toEqual(['session.restoreState'])
    await new Promise(resolve => setTimeout(resolve, 80))
    expect(commands.map(entry => entry.method)).toEqual(['session.restoreState'])
    releaseRestore()
    expect((await command).error).toBeUndefined()
    expect(commands.map(entry => entry.method)).toEqual(['session.restoreState', 'flyTo'])
  })

  it('replays a browser event received during restoration before releasing queued tool commands', async () => {
    const sessionId = 'readiness-mutation-during-restore'
    const staged = await callTool(190, sessionId, 'addGeoJsonLayer', {
      id: 'existing-point',
      data: {
        type: 'FeatureCollection',
        features: [{ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [115, 23] } }],
      },
    })
    expect(staged.error).toBeUndefined()

    let releaseFirstRestore!: () => void
    const restoreGate = new Promise<void>(resolve => { releaseFirstRestore = resolve })
    const received: BrowserCommand[] = []
    let restoreCount = 0
    const ws = await connectBrowserWithResponder(sessionId, received, async command => {
      if (command.method === 'session.restoreState' && ++restoreCount === 1) {
        await restoreGate
      }
      return { success: true }
    })
    const queuedTool = callFlyTo(191, sessionId, 115.02)
    const deadline = Date.now() + 2_000
    while (!received.some(item => item.method === 'session.restoreState') && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    expect(received.map(item => item.method)).toEqual(['session.restoreState'])

    const ack = new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('browser event ACK timeout')), 2_000)
      const onMessage = (raw: WebSocket.RawData) => {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>
        if (msg.id !== 'note-during-restore') return
        clearTimeout(timer)
        ws.off('message', onMessage)
        resolve(msg)
      }
      ws.on('message', onMessage)
    })
    ws.send(JSON.stringify({
      jsonrpc: '2.0',
      id: 'note-during-restore',
      method: 'session.event',
      params: {
        eventId: 'note-during-restore',
        type: 'note.submitted',
        payload: { noteId: 'new-note', text: 'Added during restoration' },
      },
    }))
    expect(await ack).toMatchObject({ result: { accepted: true, duplicate: false } })
    expect(received.map(item => item.method)).toEqual(['session.restoreState'])

    releaseFirstRestore()
    expect((await queuedTool).error).toBeUndefined()
    expect(received.map(item => item.method)).toEqual([
      'session.restoreState', 'session.restoreState', 'flyTo',
    ])
    const restores = received.filter(item => item.method === 'session.restoreState')
    expect(restores[0]?.params?.notes).toEqual([])
    expect(restores[1]?.params?.notes).toEqual([
      expect.objectContaining({ id: 'new-note', text: 'Added during restoration' }),
    ])
  })

  it('does not execute commands after a rejected restoration and recovers on reconnect', async () => {
    const sessionId = 'readiness-restore-failed'
    const staged = await callTool(172, sessionId, 'addGeoJsonLayer', {
      id: 'layer-to-restore',
      data: {
        type: 'FeatureCollection',
        features: [{ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [115, 23] } }],
      },
    })
    expect(staged.error).toBeUndefined()
    const commands: BrowserCommand[] = []
    const first = await connectBrowserWithResponder(sessionId, commands, command => ({
      success: command.method !== 'session.restoreState',
      message: 'restore rejected',
    }))
    const failed = await callFlyTo(173, sessionId, 115.01)
    expect(JSON.stringify(failed)).toContain('restore rejected')
    expect(commands.map(entry => entry.method)).toEqual(['session.restoreState'])
    first.close()
    await new Promise<void>(resolve => first.once('close', () => resolve()))

    const retryCommands: BrowserCommand[] = []
    await connectBrowser(sessionId, retryCommands)
    expect((await callFlyTo(174, sessionId, 115.03)).error).toBeUndefined()
    expect(retryCommands.map(entry => entry.method)).toEqual(['session.restoreState', 'flyTo'])
  })

  it('rejects commands waiting on an obsolete socket after the session is replaced', async () => {
    const sessionId = 'readiness-replacement'
    const staged = await callTool(175, sessionId, 'addGeoJsonLayer', {
      id: 'layer-on-reconnect',
      data: {
        type: 'FeatureCollection',
        features: [{ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [116, 24] } }],
      },
    })
    expect(staged.error).toBeUndefined()
    let release!: () => void
    const hold = new Promise<void>(resolve => { release = resolve })
    const oldCommands: BrowserCommand[] = []
    await connectBrowserWithResponder(sessionId, oldCommands, async command => {
      if (command.method === 'session.restoreState') await hold
      return { success: true }
    })
    const obsoleteCall = callFlyTo(176, sessionId, 116.01)
    const deadline = Date.now() + 2000
    while (!oldCommands.some(command => command.method === 'session.restoreState') && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    expect(oldCommands.map(command => command.method)).toEqual(['session.restoreState'])
    // Allow the HTTP tool handler to register its wait on the old socket.
    await new Promise(resolve => setTimeout(resolve, 80))
    const nextCommands: BrowserCommand[] = []
    await connectBrowser(sessionId, nextCommands)
    release()
    expect(JSON.stringify(await obsoleteCall)).toContain('replaced')
    expect((await callFlyTo(177, sessionId, 116.02)).error).toBeUndefined()
    expect(nextCommands.map(command => command.method)).toEqual(['session.restoreState', 'flyTo'])
  })

  it('does not discard a staged layer when the Viewer reports no rendered layers yet', async () => {
    const sessionId = 'readback-staged-geojson'
    const staged = await callTool(180, sessionId, 'addGeoJsonLayer', {
      id: 'pending-geometry',
      data: {
        type: 'FeatureCollection',
        features: [{ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [117, 25] } }],
      },
    })
    expect(staged.error).toBeUndefined()
    const commands: BrowserCommand[] = []
    await connectBrowserWithResponder(sessionId, commands, command => {
      if (command.method === 'listLayers') {
        return { success: true, data: { layers: [] } }
      }
      if (command.method === 'getView') {
        return {
          success: true,
          data: { longitude: 117, latitude: 25, height: 1000, heading: 0, pitch: -45, roll: 0 },
        }
      }
      return { success: true }
    })
    const context = await callTool(181, sessionId, 'getMapContext', {})
    const payload = JSON.parse((context.result as { content: Array<{ text: string }> }).content[0]!.text)
    expect(payload.layers).toContainEqual(expect.objectContaining({
      id: 'pending-geometry',
      dataRefId: expect.any(String),
    }))
    expect(commands.map(command => command.method)).toContain('listLayers')
  })

  it('writes a scene batch only to its authenticated bound thread over HTTP', async () => {
    const sessionId = 'scene-batch-bound'
    const otherSessionId = 'scene-batch-other'
    const body = (response: JsonRpcResponse) =>
      JSON.parse((response.result?.content as { text: string }[])[0]!.text)
    const initial = body(await callTool(220, sessionId, 'getMapContext', {}))
    const other = body(await callTool(221, otherSessionId, 'getMapContext', {}))
    const input = {
      expectedRevision: initial.revision,
      operations: [{ op: 'setView', longitude: 114, latitude: 22 }],
    }
    const rejected = await callTool(222, sessionId, 'executeSceneBatch', {
      ...input, sessionId: otherSessionId,
    })
    expect(rejected.result?.isError || Boolean(rejected.error)).toBe(true)
    expect(body(await callTool(223, sessionId, 'getMapContext', {})).revision).toBe(initial.revision)

    const applied = await callTool(224, sessionId, 'executeSceneBatch', input)
    expect(applied.result?.structuredContent).toMatchObject({
      success: true, revision: initial.revision + 1, viewer: 'not_dispatched',
    })
    expect(body(await callTool(225, sessionId, 'getMapContext', {})).lastView).toMatchObject({
      longitude: 114, latitude: 22,
    })
    expect(body(await callTool(226, otherSessionId, 'getMapContext', {}))).toEqual(other)
  })

  it('preserves legacy tool sessionId override over the ?session= request default', async () => {
    const queryCommands: BrowserCommand[] = []
    const overrideCommands: BrowserCommand[] = []
    await connectBrowser('legacy-query-session', queryCommands)
    await connectBrowser('legacy-tool-session', overrideCommands)

    const result = await callFlyToWithLegacyOverride(
      3,
      'legacy-query-session',
      'legacy-tool-session',
    )

    expect(result.error).toBeUndefined()
    expect(queryCommands).toHaveLength(0)
    expect(overrideCommands).toHaveLength(1)
    expect(overrideCommands[0]).toMatchObject({ method: 'flyTo' })
  })

  it('routes high-level DeerFlow visualization and layer management tools to canonical browser commands', async () => {
    const commands: BrowserCommand[] = []
    await connectBrowserWithResponder('deerflow-facade-thread', commands, command => {
      if (command.method === 'getLayerSchema') {
        return {
          success: true,
          data: {
            layerId: 'facade-flow',
            layerName: 'Facade Flow',
            entityCount: 2,
            fields: [],
            truncated: false,
            capability: {
              id: 'flow-line',
              label: '飞线',
              controls: [],
            },
          },
        }
      }
      return { success: true }
    })

    const created = await callTool(4, 'deerflow-facade-thread', 'addVisualization', {
      kind: 'flow',
      id: 'facade-flow',
      name: 'Facade Flow',
      data: {
        type: 'FeatureCollection',
        features: [{
          type: 'Feature',
          properties: {},
          geometry: {
            type: 'LineString',
            coordinates: [[114, 22.5], [114.1, 22.6]],
          },
        }],
      },
      style: {
        color: '#0ea5e9',
        width: 4,
        speed: 0.8,
      },
    })
    expect(created.error).toBeUndefined()
    expect(commands.at(-1)).toMatchObject({
      method: 'addFlowLineLayer',
      params: {
        id: 'facade-flow',
        mode: 'flow',
        color: '#0ea5e9',
        width: 4,
        speed: 0.8,
      },
    })

    const symbols = await callTool(40, 'deerflow-facade-thread', 'addVisualization', {
      kind: 'proportional-symbol',
      id: 'facade-symbols',
      data: {
        type: 'FeatureCollection',
        features: [{
          type: 'Feature',
          properties: { population: 100 },
          geometry: { type: 'Point', coordinates: [114.05, 22.55] },
        }],
      },
      valueField: 'population',
      style: {
        color: '#8b5cf6',
        maxPointSize: 44,
      },
    })
    expect(symbols.error).toBeUndefined()
    expect(commands.at(-1)).toMatchObject({
      method: 'addProportionalSymbolLayer',
      params: {
        id: 'facade-symbols',
        valueField: 'population',
        color: '#8b5cf6',
        maxPointSize: 44,
      },
    })

    const extruded = await callTool(41, 'deerflow-facade-thread', 'addVisualization', {
      kind: 'extruded-polygon',
      id: 'facade-extruded',
      data: {
        type: 'FeatureCollection',
        features: [{
          type: 'Feature',
          properties: { population: 100 },
          geometry: {
            type: 'Polygon',
            coordinates: [[[114, 22.5], [114.1, 22.5], [114.1, 22.6], [114, 22.5]]],
          },
        }],
      },
      valueField: 'population',
      style: {
        color: '#f59e0b',
        maxHeight: 20000,
      },
    })
    expect(extruded.error).toBeUndefined()
    expect(commands.at(-1)).toMatchObject({
      method: 'addExtrudedPolygonLayer',
      params: {
        id: 'facade-extruded',
        valueField: 'population',
        color: '#f59e0b',
        maxHeight: 20000,
      },
    })

    const styled = await callTool(5, 'deerflow-facade-thread', 'manageLayer', {
      operation: 'style',
      layerId: 'facade-flow',
      style: {
        width: 7,
        glowPower: 0.6,
      },
    })
    expect(styled.error).toBeUndefined()
    expect(commands.slice(-2)).toEqual([
      expect.objectContaining({
        method: 'getLayerSchema',
        params: { layerId: 'facade-flow' },
      }),
      expect.objectContaining({
        method: 'updateLayerStyle',
        params: {
          layerId: 'facade-flow',
          flowStyle: {
            width: 7,
            glowPower: 0.6,
          },
        },
      }),
    ])

    const hidden = await callTool(6, 'deerflow-facade-thread', 'manageLayer', {
      operation: 'hide',
      layerId: 'facade-flow',
    })
    expect(hidden.error).toBeUndefined()
    expect(commands.at(-1)).toMatchObject({
      method: 'setLayerVisibility',
      params: { id: 'facade-flow', visible: false },
    })

    const removed = await callTool(7, 'deerflow-facade-thread', 'manageLayer', {
      operation: 'remove',
      layerId: 'facade-flow',
    })
    expect(removed.error).toBeUndefined()
    expect(commands.at(-1)).toMatchObject({
      method: 'removeLayer',
      params: { id: 'facade-flow' },
    })
  })

  it('supports heatmap color gradients through create and layer-style updates', async () => {
    const commands: BrowserCommand[] = []
    const browser = await connectBrowserWithResponder('deerflow-heatmap-style-thread', commands, command => {
      if (command.method === 'getLayerSchema') {
        return {
          success: true,
          data: {
            layerId: 'population-heat',
            layerName: 'Population Heat',
            entityCount: 8,
            fields: [],
            truncated: false,
            capability: {
              id: 'kernel-heatmap',
              label: '连续热力',
              controls: [],
            },
          },
        }
      }
      return { success: true }
    })

    const gradient = {
      0: '#1d4ed8',
      0.25: '#06b6d4',
      0.5: '#22c55e',
      0.75: '#fde047',
      1: '#ef4444',
    }
    const created = await callTool(50, 'deerflow-heatmap-style-thread', 'addVisualization', {
      kind: 'heatmap',
      id: 'population-heat',
      name: 'Population Heat',
      data: {
        type: 'FeatureCollection',
        features: [{
          type: 'Feature',
          properties: { value: 10 },
          geometry: { type: 'Point', coordinates: [113.93, 22.53] },
        }],
      },
      weightField: 'value',
      style: {
        radius: 42,
        gradient,
      },
    })
    expect(created.error).toBeUndefined()
    expect(commands.at(-1)).toMatchObject({
      method: 'addHeatmap',
      params: {
        id: 'population-heat',
        radius: 42,
        gradient,
      },
    })

    const updatedGradient = {
      0: '#0f172a',
      0.25: '#334155',
      0.5: '#6366f1',
      0.75: '#ec4899',
      1: '#f8fafc',
    }
    const styled = await callTool(51, 'deerflow-heatmap-style-thread', 'manageLayer', {
      operation: 'style',
      layerId: 'population-heat',
      style: {
        blur: 0.7,
        gradient: updatedGradient,
      },
    })
    expect(styled.error).toBeUndefined()
    expect(commands.slice(-2)).toEqual([
      expect.objectContaining({
        method: 'getLayerSchema',
        params: { layerId: 'population-heat' },
      }),
      expect.objectContaining({
        method: 'updateLayerStyle',
        params: {
          layerId: 'population-heat',
          heatmapStyle: {
            blur: 0.7,
            gradient: updatedGradient,
          },
        },
      }),
    ])

    browser.close()
    await new Promise<void>(resolve => browser.once('close', () => resolve()))

    const restoreCommands: BrowserCommand[] = []
    await connectBrowserWithResponder('deerflow-heatmap-style-thread', restoreCommands, () => ({ success: true }))
    const deadline = Date.now() + 2_000
    while (
      !restoreCommands.some(command => command.method === 'session.restoreState')
      && Date.now() < deadline
    ) {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    const restore = restoreCommands.find(command => command.method === 'session.restoreState')
    expect(restore).toBeDefined()
    expect(restore?.params).toMatchObject({
      layers: [
        {
          id: 'population-heat',
          name: 'Population Heat',
          loadOptions: {
            restoreAction: 'addHeatmap',
            restoreParams: {
              id: 'population-heat',
              name: 'Population Heat',
              mode: 'kernel',
              weightField: 'value',
              radius: 42,
              gradient,
            },
          },
          styleUpdates: {
            heatmapStyle: {
              blur: 0.7,
              gradient: updatedGradient,
            },
          },
        },
      ],
    })
  })
})
