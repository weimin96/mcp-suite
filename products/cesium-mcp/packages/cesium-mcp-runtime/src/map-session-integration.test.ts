import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'

import { createRuntimeHttpServer } from './index.js'
import { createNetworkPolicy } from './network-policy.js'

const MODERN_VERSION = '2026-07-28'
const AUTH_TOKEN = 'map-session-secret'

interface JsonRpcReply {
  id?: string
  result?: unknown
  error?: { code?: number; message?: string }
}

interface BrowserCommand {
  id?: string
  method?: string
  params?: Record<string, unknown>
}

interface McpPayload {
  result?: {
    content?: Array<{
      type?: string
      text?: string
      uri?: string
      mimeType?: string
      size?: number
    }>
    isError?: boolean
  }
  error?: Record<string, unknown>
}

function modernMeta(): Record<string, unknown> {
  return {
    'io.modelcontextprotocol/protocolVersion': MODERN_VERSION,
    'io.modelcontextprotocol/clientInfo': {
      name: 'map-session-integration-test',
      version: '1.0.0',
    },
    'io.modelcontextprotocol/clientCapabilities': {},
  }
}

describe('map-session MCP integration', () => {
  const server = createRuntimeHttpServer(createNetworkPolicy({ CESIUM_AUTH_TOKEN: AUTH_TOKEN }))
  const sockets: WebSocket[] = []
  const mainCommands: BrowserCommand[] = []
  let baseUrl: string
  let mainBrowser: WebSocket
  let mcpRequestId = 0
  let mainLayers = [{
    id: 'roads',
    name: 'Roads',
    type: 'GeoJSON',
    visible: true,
    color: '#ff0000',
  }]

  beforeAll(async () => {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address() as { port: number }
    baseUrl = `http://127.0.0.1:${address.port}`
    mainBrowser = await connectBrowser('map-session-main', mainCommands)
    await connectBrowser('map-session-other', [])
  })

  afterAll(async () => {
    for (const ws of sockets) {
      if (ws.readyState <= WebSocket.OPEN) ws.close()
    }
    await Promise.all(sockets.map(ws => new Promise<void>(resolve => {
      if (ws.readyState === WebSocket.CLOSED) return resolve()
      ws.once('close', () => resolve())
    })))
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  })

  async function connectBrowser(
    sessionId: string,
    commands: BrowserCommand[],
  ): Promise<WebSocket> {
    const ws = new WebSocket(
      baseUrl.replace('http:', 'ws:') + `/?session=${encodeURIComponent(sessionId)}`,
      ['cesium-mcp', `cesium-token.${Buffer.from(AUTH_TOKEN).toString('base64url')}`],
      { origin: baseUrl },
    )
    sockets.push(ws)
    ws.on('message', raw => {
      const command = JSON.parse(raw.toString()) as BrowserCommand
      if (!command.method) return
      commands.push(command)
      if (!command.id) return

      let result: unknown = { success: true }
      if (command.method === 'getView') {
        result = {
          success: true,
          data: {
            longitude: 114.0579,
            latitude: 22.5431,
            height: 12000,
            heading: 0,
            pitch: -45,
            roll: 0,
          },
        }
      } else if (command.method === 'listLayers') {
        result = {
          success: true,
          data: {
            layers: mainLayers,
          },
        }
      } else if (command.method === 'getLayerSchema') {
        result = {
          success: true,
          data: {
            layerId: command.params?.layerId,
            layerName: 'Roads',
            entityCount: 1,
            fields: [],
            truncated: false,
            capability: {
              id: 'mixed',
              label: '混合 GeoJSON',
              controls: [],
            },
          },
        }
      } else if (command.method === 'setLayerVisibility') {
        mainLayers = mainLayers.map(layer => layer.id === command.params?.id
          ? { ...layer, visible: Boolean(command.params?.visible) }
          : layer)
      } else if (command.method === 'updateLayerStyle') {
        const layerStyle = command.params?.layerStyle as { color?: string } | undefined
        if (layerStyle?.color) {
          mainLayers = mainLayers.map(layer => layer.id === command.params?.layerId
            ? { ...layer, color: layerStyle.color! }
            : layer)
        }
      } else if (command.method === 'removeLayer') {
        mainLayers = mainLayers.filter(layer => layer.id !== command.params?.id)
      } else if (command.method === 'session.requestInteraction') {
        result = {
          success: true,
          interactionId: command.params?.interactionId,
        }
      } else if (command.method === 'selectByArea') {
        result = {
          success: true,
          data: {
            matchedCount: 2,
            scannedCount: 3,
            predicate: command.params?.predicate,
            selection: command.params?.selection,
          },
        }
      }

      ws.send(JSON.stringify({ id: command.id, result }))
    })
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve())
      ws.once('error', reject)
    })
    return ws
  }

  async function sendBrowserEvent(
    ws: WebSocket,
    requestId: string,
    params: Record<string, unknown>,
  ): Promise<JsonRpcReply> {
    const reply = new Promise<JsonRpcReply>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${requestId}`)), 1000)
      const onMessage = (raw: WebSocket.RawData) => {
        const value = JSON.parse(raw.toString()) as JsonRpcReply
        if (value.id !== requestId) return
        clearTimeout(timer)
        ws.off('message', onMessage)
        resolve(value)
      }
      ws.on('message', onMessage)
    })
    ws.send(JSON.stringify({
      jsonrpc: '2.0',
      id: requestId,
      method: 'session.event',
      params,
    }))
    return reply
  }

  async function callTool(
    sessionId: string,
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<McpPayload> {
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
        id: ++mcpRequestId,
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
    return JSON.parse(dataLine ? dataLine.slice(5).trim() : text) as McpPayload
  }

  async function readResource(
    sessionId: string,
    uri: string,
  ): Promise<Record<string, any>> {
    const response = await fetch(baseUrl + '/mcp', {
      method: 'POST',
      headers: {
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${AUTH_TOKEN}`,
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': MODERN_VERSION,
        'Mcp-Method': 'resources/read',
        'Mcp-Name': uri,
        'X-Cesium-Session-Id': sessionId,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: ++mcpRequestId,
        method: 'resources/read',
        params: {
          uri,
          _meta: modernMeta(),
        },
      }),
    })
    expect(response.status).toBe(200)
    const text = await response.text()
    const dataLine = text.split(/\r?\n/).find(line => line.startsWith('data:'))
    return JSON.parse(dataLine ? dataLine.slice(5).trim() : text) as Record<string, any>
  }

  function toolJson(payload: McpPayload): Record<string, unknown> | Array<unknown> {
    const text = payload.result?.content?.find(item => item.type === 'text')?.text
    expect(text).toBeTruthy()
    return JSON.parse(text!) as Record<string, unknown> | Array<unknown>
  }

  it('stores a browser selection and exposes it through getMapContext/getSelection', async () => {
    const ack = await sendBrowserEvent(mainBrowser, 'map_event_req_1', {
      eventId: 'map-selection-event-1',
      type: 'selection.changed',
      payload: {
        selectionId: 'selection-main-1',
        kind: 'bbox',
        bbox: [113.9, 22.4, 114.2, 22.7],
      },
    })
    expect(ack.result).toMatchObject({ accepted: true, duplicate: false })

    const context = toolJson(await callTool('map-session-main', 'getMapContext')) as Record<string, any>
    expect(context).toMatchObject({
      sessionId: 'map-session-main',
      connected: true,
      revision: 1,
      selection: {
        id: 'selection-main-1',
        kind: 'bbox',
        bbox: [113.9, 22.4, 114.2, 22.7],
      },
      lastView: {
        longitude: 114.0579,
        latitude: 22.5431,
      },
      layers: [{ id: 'roads', visible: true }],
    })

    const selectionPayload = await callTool('map-session-main', 'getSelection')
    const selection = toolJson(selectionPayload) as Record<string, any>
    expect(selection).toMatchObject({
      sessionId: 'map-session-main',
      revision: 1,
      selection: { id: 'selection-main-1' },
    })
    expect(selectionPayload.result?.content).toContainEqual(expect.objectContaining({
      type: 'resource_link',
      uri: 'cesium://session/selection',
      mimeType: 'application/geo+json',
    }))

    const resource = await readResource('map-session-main', 'cesium://session/selection')
    const geojson = JSON.parse(resource.result.contents[0].text)
    expect(resource.result.contents[0].mimeType).toBe('application/geo+json')
    expect(geojson).toMatchObject({
      type: 'FeatureCollection',
      features: [{
        properties: { selectionId: 'selection-main-1' },
        geometry: {
          type: 'Polygon',
          coordinates: [[
            [113.9, 22.4],
            [114.2, 22.4],
            [114.2, 22.7],
            [113.9, 22.7],
            [113.9, 22.4],
          ]],
        },
      }],
    })
  })

  it('limits listSessions to the current bound thread', async () => {
    const sessions = toolJson(await callTool('map-session-main', 'listSessions')) as Array<Record<string, unknown>>
    expect(sessions).toEqual([{
      sessionId: 'map-session-main',
      connected: true,
      isDefault: false,
    }])
  })

  it('creates a pending interaction and completes it with the matching browser selection', async () => {
    const beforeCommands = mainCommands.length
    const requested = toolJson(await callTool('map-session-main', 'requestMapInteraction', {
      type: 'select-area',
      mode: 'polygon',
      prompt: '请选择项目范围',
    })) as Record<string, any>

    expect(requested).toMatchObject({ success: true, status: 'pending' })
    expect(typeof requested.interactionId).toBe('string')
    expect(mainCommands.slice(beforeCommands)).toContainEqual(expect.objectContaining({
      method: 'session.requestInteraction',
      params: expect.objectContaining({ interactionId: requested.interactionId, mode: 'polygon' }),
    }))

    const pending = toolJson(await callTool('map-session-main', 'getMapContext')) as Record<string, any>
    expect(pending.interaction).toMatchObject({
      interactionId: requested.interactionId,
      status: 'pending',
    })

    const ack = await sendBrowserEvent(mainBrowser, 'map_event_req_2', {
      eventId: 'map-selection-event-2',
      type: 'selection.changed',
      payload: {
        interactionId: requested.interactionId,
        kind: 'polygon',
        polygon: [[113.9, 22.4], [114.2, 22.4], [114.2, 22.7]],
      },
    })
    expect(ack.result).toMatchObject({ accepted: true, duplicate: false })

    const completed = toolJson(await callTool('map-session-main', 'getMapContext')) as Record<string, any>
    expect(completed.interaction).toMatchObject({
      interactionId: requested.interactionId,
      status: 'completed',
      completedSelectionId: 'map-selection-event-2',
    })
    expect(completed.selection).toMatchObject({
      kind: 'polygon',
      vertexCount: 3,
    })
    expect(completed.selection).not.toHaveProperty('polygon')
    expect(completed.recentEvents.at(-1)?.payload).toMatchObject({
      kind: 'polygon',
      vertexCount: 3,
    })
    expect(completed.recentEvents.at(-1)?.payload).not.toHaveProperty('polygon')
  })

  it('does not poison deduplication when a semantic event is rejected', async () => {
    const invalid = await sendBrowserEvent(mainBrowser, 'map_event_req_3', {
      eventId: 'map-retry-event',
      type: 'selection.changed',
      payload: { kind: 'bbox' },
    })
    expect(invalid.error?.code).toBe(-32602)
    expect(invalid.error?.message).toContain('Invalid selection.changed event')

    const retried = await sendBrowserEvent(mainBrowser, 'map_event_req_4', {
      eventId: 'map-retry-event',
      type: 'selection.changed',
      payload: {
        kind: 'bbox',
        bbox: [113.8, 22.3, 114.1, 22.6],
      },
    })
    expect(retried.result).toMatchObject({ accepted: true, duplicate: false })
  })

  it('selectCurrentArea reuses the stored session geometry without model-side copying', async () => {
    await sendBrowserEvent(mainBrowser, 'map_event_req_5', {
      eventId: 'map-selection-current-area',
      type: 'selection.changed',
      payload: {
        selectionId: 'selection-current-area',
        kind: 'bbox',
        bbox: [179, -10, -179, 10],
        bufferMeters: 250,
      },
    })

    const beforeCommands = mainCommands.length
    const result = toolJson(await callTool('map-session-main', 'selectCurrentArea', {
      predicate: 'intersects',
    })) as Record<string, any>

    expect(result).toMatchObject({
      success: true,
      data: {
        matchedCount: 2,
        predicate: 'intersects',
        selection: {
          kind: 'bbox',
          bbox: [179, -10, -179, 10],
          bufferMeters: 250,
        },
      },
    })
    expect(mainCommands.slice(beforeCommands)).toContainEqual(expect.objectContaining({
      method: 'selectByArea',
      params: expect.objectContaining({
        selection: {
          kind: 'bbox',
          bbox: [179, -10, -179, 10],
          bufferMeters: 250,
        },
        predicate: 'intersects',
      }),
    }))
  })

  it('records successful AI layer mutations into the same MapSession revision stream', async () => {
    mainLayers = [{
      id: 'roads',
      name: 'Roads',
      type: 'GeoJSON',
      visible: true,
      color: '#ff0000',
    }]
    const initial = toolJson(await callTool('map-session-main', 'getMapContext')) as Record<string, any>
    const initialRevision = initial.revision as number

    await callTool('map-session-main', 'manageLayer', {
      operation: 'hide',
      layerId: 'roads',
    })
    await callTool('map-session-main', 'manageLayer', {
      operation: 'style',
      layerId: 'roads',
      style: { color: '#00ff00', opacity: 0.4 },
    })

    const changed = toolJson(await callTool('map-session-main', 'getMapContext')) as Record<string, any>
    expect(changed.revision).toBe(initialRevision + 2)
    expect(changed.layers).toContainEqual(expect.objectContaining({
      id: 'roads',
      visible: false,
      color: '#00ff00',
      style: {
        layerStyle: { color: '#00ff00', opacity: 0.4 },
      },
    }))
    expect(changed.recentEvents.slice(-2).map((event: Record<string, unknown>) => event.type)).toEqual([
      'layer.visibilityChanged',
      'layer.styleChanged',
    ])

    await callTool('map-session-main', 'manageLayer', {
      operation: 'remove',
      layerId: 'roads',
    })
    const removed = toolJson(await callTool('map-session-main', 'getMapContext')) as Record<string, any>
    expect(removed.revision).toBe(initialRevision + 3)
    expect(removed.layers).toEqual([])
    expect(removed.recentEvents.at(-1)?.type).toBe('layer.removed')
  })

  it('exposes notes with the selection and revision they referred to', async () => {
    await sendBrowserEvent(mainBrowser, 'map_event_note_selection', {
      eventId: 'map-note-selection',
      type: 'selection.changed',
      payload: {
        selectionId: 'selection-for-note',
        kind: 'bbox',
        bbox: [114.0, 22.5, 114.1, 22.6],
      },
    })
    const beforeNote = toolJson(await callTool('map-session-main', 'getMapContext')) as Record<string, any>

    const ack = await sendBrowserEvent(mainBrowser, 'map_event_note_1', {
      eventId: 'note-event-1',
      type: 'note.submitted',
      payload: {
        noteId: 'note-user-1',
        text: '这里重点看一下',
      },
    })
    expect(ack.result).toMatchObject({ accepted: true, duplicate: false })

    const context = toolJson(await callTool('map-session-main', 'getMapContext')) as Record<string, any>
    expect(context.notes).toContainEqual(expect.objectContaining({
      id: 'note-user-1',
      text: '这里重点看一下',
      selectionId: 'selection-for-note',
      mapRevision: beforeNote.revision,
      source: 'user',
    }))
  })

  it('does not attach a point note to a stale selection when the browser explicitly clears selection context', async () => {
    await sendBrowserEvent(mainBrowser, 'map_event_point_note_selection', {
      eventId: 'point-note-selection',
      type: 'selection.changed',
      payload: {
        selectionId: 'stale-selection-for-point-note',
        kind: 'bbox',
        bbox: [114.0, 22.5, 114.1, 22.6],
      },
    })

    const ack = await sendBrowserEvent(mainBrowser, 'map_event_point_note', {
      eventId: 'point-note-event',
      type: 'note.submitted',
      payload: {
        noteId: 'point-note-user-1',
        text: '只分析这个点位',
        selectionId: null,
        anchor: [114.0579, 22.5431],
      },
    })
    expect(ack.result).toMatchObject({ accepted: true, duplicate: false })

    const context = toolJson(await callTool('map-session-main', 'getMapContext')) as Record<string, any>
    const pointNote = context.notes.find((note: Record<string, unknown>) => note.id === 'point-note-user-1')
    expect(pointNote).toMatchObject({
      id: 'point-note-user-1',
      text: '只分析这个点位',
      anchor: [114.0579, 22.5431],
    })
    expect(pointNote).not.toHaveProperty('selectionId')
  })
})
