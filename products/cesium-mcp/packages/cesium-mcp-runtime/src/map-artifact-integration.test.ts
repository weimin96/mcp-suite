import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'

import { createRuntimeHttpServer } from './index.js'
import { createNetworkPolicy } from './network-policy.js'

const MODERN_VERSION = '2026-07-28'
const AUTH_TOKEN = 'map-artifact-secret'
const SESSION = 'artifact-thread-a'

interface BrowserCommand {
  id?: string
  method?: string
  params?: Record<string, unknown>
}

interface McpPayload {
  result?: {
    content?: Array<{ type?: string; text?: string; data?: string; mimeType?: string }>
    isError?: boolean
    structuredContent?: Record<string, unknown>
  }
  error?: Record<string, unknown>
}

describe('map artifact integration', () => {
  const server = createRuntimeHttpServer(createNetworkPolicy({ CESIUM_AUTH_TOKEN: AUTH_TOKEN }))
  const sockets: WebSocket[] = []
  const commands: BrowserCommand[] = []
  let baseUrl: string
  let browser: WebSocket
  let requestId = 0

  beforeAll(async () => {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address() as { port: number }
    baseUrl = `http://127.0.0.1:${address.port}`
    browser = await connectBrowser()
    await sendSelection()
  })

  afterAll(async () => {
    for (const ws of sockets) if (ws.readyState <= WebSocket.OPEN) ws.close()
    await Promise.all(sockets.map(ws => new Promise<void>(resolve => {
      if (ws.readyState === WebSocket.CLOSED) return resolve()
      ws.once('close', () => resolve())
    })))
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  })

  function authHeaders(sessionId = SESSION): Record<string, string> {
    return {
      Authorization: `Bearer ${AUTH_TOKEN}`,
      'X-Cesium-Session-Id': sessionId,
    }
  }

  async function connectBrowser(): Promise<WebSocket> {
    const ws = new WebSocket(
      baseUrl.replace('http:', 'ws:') + `/?session=${SESSION}`,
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
      if (command.method === 'screenshot') {
        result = {
          success: true,
          data: {
            dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
            width: 640,
            height: 480,
          },
        }
      } else if (command.method === 'exportScene') {
        result = {
          success: true,
          data: {
            view: { longitude: 114.1, latitude: 22.6, height: 1000 },
            layers: [{ id: 'roads' }],
            entities: [],
            timestamp: '2026-09-21T00:00:00.000Z',
          },
        }
      } else if (command.method === 'session.exportSelectedFeatures') {
        result = {
          success: true,
          data: {
            type: 'FeatureCollection',
            features: [{
              type: 'Feature',
              properties: {
                name: 'Road A',
                _cesiumMcpLayerId: 'roads',
                _cesiumMcpFeatureIndex: 0,
              },
              geometry: { type: 'LineString', coordinates: [[114, 22], [114.2, 22.7]] },
            }],
          },
        }
      } else if (command.method === 'getView') {
        result = {
          success: true,
          data: {
            longitude: 114.1,
            latitude: 22.6,
            height: 1000,
            heading: 0,
            pitch: -45,
            roll: 0,
          },
        }
      } else if (command.method === 'listLayers') {
        result = { success: true, data: { layers: [{ id: 'roads', name: 'Roads', visible: true }] } }
      }
      ws.send(JSON.stringify({ id: command.id, result }))
    })
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve())
      ws.once('error', reject)
    })
    return ws
  }

  async function sendSelection(): Promise<void> {
    const id = 'artifact_selection_request'
    const reply = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('selection ACK timeout')), 1000)
      const onMessage = (raw: WebSocket.RawData) => {
        const message = JSON.parse(raw.toString()) as { id?: string; error?: unknown }
        if (message.id !== id) return
        clearTimeout(timer)
        browser.off('message', onMessage)
        if (message.error) reject(new Error('selection rejected'))
        else resolve()
      }
      browser.on('message', onMessage)
    })
    browser.send(JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'session.event',
      params: {
        eventId: 'artifact-selection-event',
        type: 'selection.changed',
        payload: {
          selectionId: 'artifact-selection',
          kind: 'bbox',
          bbox: [113.9, 22.4, 114.3, 22.8],
        },
      },
    }))
    await reply
  }

  async function callToolResult(
    name: string,
    args: Record<string, unknown>,
  ): Promise<McpPayload> {
    const response = await fetch(baseUrl + '/mcp', {
      method: 'POST',
      headers: {
        ...authHeaders(),
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': MODERN_VERSION,
        'Mcp-Method': 'tools/call',
        'Mcp-Name': name,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: ++requestId,
        method: 'tools/call',
        params: {
          name,
          arguments: args,
          _meta: {
            'io.modelcontextprotocol/protocolVersion': MODERN_VERSION,
            'io.modelcontextprotocol/clientInfo': { name: 'artifact-test', version: '1.0.0' },
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      }),
    })
    expect(response.status).toBe(200)
    const text = await response.text()
    const dataLine = text.split(/\r?\n/).find(line => line.startsWith('data:'))
    return JSON.parse(dataLine ? dataLine.slice(5).trim() : text) as McpPayload
  }

  async function callTool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, any>> {
    const payload = await callToolResult(name, args)
    const content = payload.result?.content?.find(item => item.type === 'text')?.text
    expect(content).toBeTruthy()
    return JSON.parse(content!) as Record<string, any>
  }

  async function download(result: Record<string, any>): Promise<Response> {
    return fetch(baseUrl + result.downloadUrl, { headers: authHeaders() })
  }

  it('exports a PNG view through MCP without returning base64', async () => {
    const result = await callTool('exportMapArtifact', { type: 'view' })
    expect(result).toMatchObject({
      success: true,
      assetId: expect.stringMatching(/^asset_/),
      filename: expect.stringMatching(/[.]png$/),
      mimeType: 'image/png',
      metadata: { artifactType: 'view', width: 640, height: 480 },
    })
    expect(JSON.stringify(result)).not.toContain('base64')
    const response = await download(result)
    expect(response.status).toBe(200)
    expect(Buffer.from(await response.arrayBuffer()).toString('base64')).toBe('iVBORw0KGgo=')
  })

  it('rejects non-GeoJSON artifacts from getMapAssetResource instead of returning a broken GeoJSON link', async () => {
    const exported = await callTool('exportMapArtifact', { type: 'view' })
    const payload = await callToolResult('getMapAssetResource', {
      assetId: exported.assetId,
    })
    const text = payload.result?.content?.find(item => item.type === 'text')?.text

    expect(payload.result?.isError).toBe(true)
    expect(JSON.parse(text ?? '{}')).toMatchObject({
      success: false,
      error: 'Asset does not contain GeoJSON geometry',
    })
    expect(payload.result?.content?.some(item => item.type === 'resource_link')).toBe(false)
  })

  it('keeps raw screenshot outside the default DeerFlow MCP surface', async () => {
    const payload = await callToolResult('screenshot', {})
    expect(payload.result).toBeUndefined()
    expect(payload.error).toBeTruthy()
  })

  it('exports scene JSON and the current selection GeoJSON', async () => {
    const scene = await callTool('exportMapArtifact', { type: 'scene' })
    const sceneResponse = await download(scene)
    expect(sceneResponse.status).toBe(200)
    expect(await sceneResponse.json()).toMatchObject({
      view: { longitude: 114.1 },
      layers: [{ id: 'roads' }],
    })

    const selection = await callTool('exportMapArtifact', { type: 'selection' })
    const selectionResponse = await download(selection)
    expect(selectionResponse.status).toBe(200)
    expect(await selectionResponse.json()).toMatchObject({
      type: 'FeatureCollection',
      features: [{ properties: { selectionId: 'artifact-selection' } }],
    })
  })

  it('exports selected feature geometry through the internal Viewer primitive', async () => {
    const before = commands.length
    const result = await callTool('exportMapArtifact', {
      type: 'selected-features',
      layerIds: ['roads'],
      predicate: 'intersects',
    })

    expect(commands.slice(before)).toContainEqual(expect.objectContaining({
      method: 'session.exportSelectedFeatures',
      params: expect.objectContaining({ layerIds: ['roads'], predicate: 'intersects' }),
    }))
    const response = await download(result)
    expect(await response.json()).toMatchObject({
      type: 'FeatureCollection',
      features: [{
        properties: { name: 'Road A' },
        geometry: { type: 'LineString' },
      }],
    })
  })

  it('supports the same export service through the Viewer HTTP endpoint', async () => {
    const response = await fetch(baseUrl + `/api/sessions/${SESSION}/exports`, {
      method: 'POST',
      headers: {
        ...authHeaders(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ type: 'selection' }),
    })
    expect(response.status).toBe(201)
    const result = await response.json() as Record<string, any>
    expect(result).toMatchObject({ success: true, mimeType: 'application/geo+json' })
    expect((await download(result)).status).toBe(200)

    const context = await callTool('getMapContext', {})
    expect(context.assets).toContainEqual(expect.objectContaining({
      assetId: result.assetId,
      metadata: expect.objectContaining({ artifactType: 'selection' }),
    }))
    expect(context.recentEvents).toContainEqual(expect.objectContaining({
      type: 'export.created',
      payload: expect.objectContaining({ assetId: result.assetId }),
    }))
  })
})
