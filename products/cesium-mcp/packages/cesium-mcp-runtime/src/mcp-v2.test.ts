import { afterEach, describe, expect, it, vi } from 'vitest'
import type { McpHttpHandler } from '@modelcontextprotocol/server'
import { cesiumBrowserToolContracts } from 'cesium-mcp-contracts'

import { createCesiumMcpHttpHandler } from './index.js'
import { createRuntimeToolRegistry } from './runtime-tool-registry.js'

const MODERN_VERSION = '2026-07-28'
const LEGACY_VERSION = '2025-11-25'

interface JsonRpcResponse {
  result?: Record<string, unknown>
  error?: Record<string, unknown>
}

const openHandlers: McpHttpHandler[] = []

function createHandler(): McpHttpHandler {
  const handler = createCesiumMcpHttpHandler()
  openHandlers.push(handler)
  return handler
}

async function postMcp(
  handler: McpHttpHandler,
  body: Record<string, unknown>,
  options: {
    url?: string
    modern?: boolean
    name?: string
    sessionId?: string
  } = {},
): Promise<{ response: Response; payload: JsonRpcResponse }> {
  const method = String(body.method)
  const headers = new Headers({
    Accept: 'application/json, text/event-stream',
    'Content-Type': 'application/json',
  })
  if (options.modern) {
    headers.set('MCP-Protocol-Version', MODERN_VERSION)
    headers.set('Mcp-Method', method)
    if (options.name) headers.set('Mcp-Name', options.name)
  }
  if (options.sessionId) headers.set('X-Cesium-Session-Id', options.sessionId)
  const response = await handler.fetch(new Request(
    options.url ?? 'http://test.local/mcp',
    {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    },
  ))
  const text = await response.text()
  const dataLine = text
    .split(/\r?\n/)
    .find(line => line.startsWith('data:'))
  const payload = JSON.parse(dataLine ? dataLine.slice(5).trim() : text) as JsonRpcResponse
  return { response, payload }
}

function modernMeta(): Record<string, unknown> {
  return {
    'io.modelcontextprotocol/protocolVersion': MODERN_VERSION,
    'io.modelcontextprotocol/clientInfo': {
      name: 'cesium-mcp-runtime-test',
      version: '1.0.0',
    },
    'io.modelcontextprotocol/clientCapabilities': {},
  }
}

afterEach(async () => {
  await Promise.all(openHandlers.splice(0).map(handler => handler.close()))
  vi.unstubAllGlobals()
})

describe('MCP SDK v2 dual-era HTTP handler', () => {
  it('serves the 2026-07-28 server/discover exchange', async () => {
    const { response, payload } = await postMcp(createHandler(), {
      jsonrpc: '2.0',
      id: 1,
      method: 'server/discover',
      params: { _meta: modernMeta() },
    }, { modern: true })

    expect(response.status).toBe(200)
    expect(payload.error).toBeUndefined()
    expect(payload.result?.supportedVersions).toContain(MODERN_VERSION)
    expect(payload.result?._meta).toMatchObject({
      'io.modelcontextprotocol/serverInfo': {
        name: 'cesium-mcp-runtime',
      },
    })
  })

  it('keeps the 2025-era initialize handshake working', async () => {
    const { response, payload } = await postMcp(createHandler(), {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: LEGACY_VERSION,
        capabilities: {},
        clientInfo: {
          name: 'legacy-test-client',
          version: '1.0.0',
        },
      },
    })

    expect(response.status).toBe(200)
    expect(payload.error).toBeUndefined()
    expect(payload.result?.protocolVersion).toBe(LEGACY_VERSION)
    expect(payload.result?.serverInfo).toMatchObject({
      name: 'cesium-mcp-runtime',
    })
  })

  it('exposes the curated DeerFlow GIS surface by default instead of every toolset', async () => {
    const { payload } = await postMcp(createHandler(), {
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/list',
      params: { _meta: modernMeta() },
    }, { modern: true })

    const names = (payload.result?.tools as Array<{ name: string }>).map(tool => tool.name)
    expect(names).toHaveLength(41)
    expect(names).toEqual(expect.arrayContaining([
      'showMap',
      'addMarker',
      'addPolyline',
      'addPolygon',
      'addModel',
      'updateEntity',
      'removeEntity',
      'flyTo',
      'addGeoJsonLayer',
      'getLayerCapabilities',
      'addVisualization',
      'manageLayer',
      'selectByArea',
      'load3dTiles',
      'playTrajectory',
      'getMapContext',
      'executeSceneBatch',
      'getMapAssetResource',
      'exportMapArtifact',
      'work_list',
      'work_get',
      'work_save',
      'work_open',
      'work_share',
      'listSessions',
    ]))
    expect(names).not.toContain('addHeatmap')
    expect(names).not.toContain('addFlowLineLayer')
    expect(names).not.toContain('addBarChartLayer')
    expect(names).not.toContain('addPulsePointLayer')
    expect(names).not.toContain('addProportionalSymbolLayer')
    expect(names).not.toContain('addExtrudedPolygonLayer')
    expect(names).not.toContain('updateLayerStyle')
    expect(names).not.toContain('setLayerVisibility')
    expect(names).not.toContain('removeLayer')
    expect(names).not.toContain('clearAll')
    expect(new Set(names).size).toBe(names.length)
    expect(names).not.toContain('addBox')
    expect(names).not.toContain('startOrbit')
    expect(names).not.toContain('createAnimation')
    expect(names).not.toContain('setPostProcess')
    expect(names).not.toContain('geocode')
  })

  it('exposes canonical point/line/polygon contracts in the default DeerFlow profile', async () => {
    const { payload } = await postMcp(createHandler(), {
      jsonrpc: '2.0', id: 132, method: 'tools/list', params: { _meta: modernMeta() },
    }, { modern: true })
    const tools = payload.result?.tools as Array<{
      name: string
      inputSchema: Record<string, unknown>
      outputSchema?: Record<string, unknown>
    }>
    const byName = new Map(tools.map(tool => [tool.name, tool]))
    expect(byName.get('addPolyline')?.inputSchema).toMatchObject({
      type: 'object',
      properties: {
        coordinates: {
          type: 'array', minItems: 2, maxItems: 10000,
        },
        clampToGround: { type: 'boolean' },
        width: { type: 'number', minimum: 1, maximum: 64 },
        sessionId: { type: 'string' },
      },
      required: ['coordinates'],
    })
    for (const name of ['addMarker', 'addPolyline', 'addPolygon']) {
      expect(byName.get(name)?.outputSchema).toMatchObject({ type: 'object' })
    }

    const { payload: combined } = await postMcp(createHandler(), {
      jsonrpc: '2.0', id: 133, method: 'tools/list', params: { _meta: modernMeta() },
    }, { modern: true, url: 'http://test.local/mcp?toolsets=deerflow,entity' })
    const combinedNames = (combined.result?.tools as Array<{ name: string }>).map(tool => tool.name)
    expect(new Set(combinedNames).size).toBe(combinedNames.length)
    expect(combinedNames.filter(name => name === 'addPolyline')).toHaveLength(1)
    expect(combinedNames).toContain('addModel')
  })

  it('opens the existing Cesium MCP App for core geometry commands', async () => {
    const { payload } = await postMcp(createHandler(), {
      jsonrpc: '2.0', id: 134, method: 'tools/list', params: { _meta: modernMeta() },
    }, { modern: true })
    const tools = payload.result?.tools as Array<{
      name: string
      _meta?: Record<string, unknown>
    }>
    for (const name of ['addMarker', 'addPolyline', 'addPolygon', 'updateEntity', 'removeEntity']) {
      expect(tools.find(tool => tool.name === name)?._meta).toMatchObject({
        toolset: 'entity',
        'ui/resourceUri': 'ui://cesium/viewer',
      })
    }
  })

  it('declares generic ResourceLink input metadata on GeoJSON-consuming tools', async () => {
    const { payload } = await postMcp(createHandler(), {
      jsonrpc: '2.0',
      id: 13,
      method: 'tools/list',
      params: { _meta: modernMeta() },
    }, { modern: true })

    const tools = payload.result?.tools as Array<{
      name: string
      _meta?: Record<string, unknown>
    }>
    const expected = {
      version: 1,
      argument: 'data',
      mimeTypes: ['application/geo+json'],
      decode: 'json',
      maxBytes: 16 * 1024 * 1024,
    }

    expect(tools.find(tool => tool.name === 'addGeoJsonLayer')?._meta).toMatchObject({
      resourceInput: expected,
    })
    expect(tools.find(tool => tool.name === 'addVisualization')?._meta).toMatchObject({
      resourceInput: expected,
    })
  })

  it('declares the Cesium MCP App on visualization tools', async () => {
    const { payload } = await postMcp(createHandler(), {
      jsonrpc: '2.0',
      id: 131,
      method: 'tools/list',
      params: { _meta: modernMeta() },
    }, { modern: true })

    const tools = payload.result?.tools as Array<{
      name: string
      _meta?: Record<string, any>
    }>
    for (const name of ['showMap', 'addGeoJsonLayer', 'addVisualization']) {
      expect(tools.find(tool => tool.name === name)?._meta).toMatchObject({
        ui: {
          resourceUri: 'ui://cesium/viewer',
          visibility: ['model', 'app'],
        },
        'ui/resourceUri': 'ui://cesium/viewer',
      })
    }
  })

  it('serves a thread-bound Cesium MCP App resource', async () => {
    const handler = createHandler()
    const listed = await postMcp(handler, {
      jsonrpc: '2.0',
      id: 132,
      method: 'resources/list',
      params: { _meta: modernMeta() },
    }, {
      modern: true,
      sessionId: 'thread-app-a',
    })
    const resources = listed.payload.result?.resources as Array<{
      uri: string
      mimeType?: string
      _meta?: Record<string, any>
    }>
    const app = resources.find(resource => resource.uri === 'ui://cesium/viewer')

    expect(app).toMatchObject({
      uri: 'ui://cesium/viewer',
      mimeType: 'text/html;profile=mcp-app',
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    })

    const read = await postMcp(handler, {
      jsonrpc: '2.0',
      id: 133,
      method: 'resources/read',
      params: {
        uri: 'ui://cesium/viewer',
        _meta: modernMeta(),
      },
    }, {
      modern: true,
      name: 'ui://cesium/viewer',
      sessionId: 'thread-app-a',
    })
    const contents = read.payload.result?.contents as Array<{
      uri: string
      mimeType?: string
      text?: string
      _meta?: Record<string, any>
    }>

    expect(contents).toHaveLength(1)
    expect(contents[0]).toMatchObject({
      uri: 'ui://cesium/viewer',
      mimeType: 'text/html;profile=mcp-app',
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    })
    expect(contents[0]?.text).toContain('thread-app-a')
    expect(contents[0]?.text).toContain("request('ui/initialize'")
    expect(contents[0]?.text).toContain("appInfo: { name: 'cesium-mcp-viewer'")
    expect(contents[0]?.text).not.toContain('clientInfo:')
    expect(contents[0]?.text).toContain("notify('ui/notifications/initialized'")
  })

  it('allows HTTP clients to opt into the complete tool inventory explicitly', async () => {
    const { payload } = await postMcp(createHandler(), {
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/list',
      params: { _meta: modernMeta() },
    }, {
      modern: true,
      url: 'http://test.local/mcp?toolsets=all',
    })

    const names = (payload.result?.tools as Array<{ name: string }>).map(tool => tool.name)
    expect(names.length).toBeGreaterThan(28)
    expect(names).toEqual(expect.arrayContaining([
      'addVisualization',
      'manageLayer',
      'addMarker',
      'addBox',
      'startOrbit',
      'createAnimation',
      'setPostProcess',
      'geocode',
      'addHeatmap',
      'addFlowLineLayer',
      'listSessions',
    ]))
  })

  it('publishes canonical schemas through modern tools/list', async () => {
    const { payload } = await postMcp(createHandler(), {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
      params: { _meta: modernMeta() },
    }, {
      modern: true,
      url: 'http://test.local/mcp?toolsets=view',
    })

    const tools = payload.result?.tools as Array<{
      name: string
      inputSchema: Record<string, unknown>
      outputSchema?: Record<string, unknown>
    }>
    const names = tools.map(tool => tool.name)
    const flyTo = tools.find(tool => tool.name === 'flyTo')

    expect(names).toContain('flyTo')
    expect(names).toContain('listSessions')
    expect(names).not.toContain('addMarker')
    expect(names).not.toContain('test_missing_capability')
    expect(names).not.toContain('test_streaming_elicitation')
    expect(names).not.toContain('test_logging_tool')
    expect(flyTo?.inputSchema).toMatchObject({
      type: 'object',
      properties: {
        longitude: {
          type: 'number',
          minimum: -180,
          maximum: 180,
        },
        latitude: {
          type: 'number',
          minimum: -90,
          maximum: 90,
        },
        sessionId: {
          type: 'string',
          minLength: 1,
          maxLength: 256,
          pattern: '^[A-Za-z0-9._:-]{1,256}$',
        },
      },
    })
    expect(flyTo?.outputSchema).toEqual(
      cesiumBrowserToolContracts.find(contract => contract.name === 'flyTo')?.outputSchema,
    )
  })

  it('filters map-session tools separately and hides sessionId on a bound DeerFlow request', async () => {
    const { payload } = await postMcp(createHandler(), {
      jsonrpc: '2.0',
      id: 21,
      method: 'tools/list',
      params: { _meta: modernMeta() },
    }, {
      modern: true,
      url: 'http://test.local/mcp?toolsets=view,map-session',
      sessionId: 'thread-a',
    })

    const tools = payload.result?.tools as Array<{
      name: string
      inputSchema: { properties?: Record<string, unknown> }
    }>
    const flyTo = tools.find(tool => tool.name === 'flyTo')
    const getMapContext = tools.find(tool => tool.name === 'getMapContext')
    const selectCurrentArea = tools.find(tool => tool.name === 'selectCurrentArea')
    const loadAssetLayer = tools.find(tool => tool.name === 'loadAssetLayer')
    const exportMapArtifact = tools.find(tool => tool.name === 'exportMapArtifact')

    expect(flyTo?.inputSchema.properties).toHaveProperty('longitude')
    expect(flyTo?.inputSchema.properties).not.toHaveProperty('sessionId')
    expect(getMapContext?.inputSchema.properties).not.toHaveProperty('sessionId')
    expect(selectCurrentArea?.inputSchema.properties).not.toHaveProperty('sessionId')
    expect(loadAssetLayer?.inputSchema.properties).not.toHaveProperty('sessionId')
    expect(exportMapArtifact?.inputSchema.properties).not.toHaveProperty('sessionId')
    expect(loadAssetLayer?.inputSchema.properties?.assetId).toMatchObject({
      type: 'string',
      minLength: 1,
      maxLength: 256,
    })
    expect(selectCurrentArea?.inputSchema.properties?.layerIds).toMatchObject({
      type: 'array',
      maxItems: 200,
      items: { type: 'string', minLength: 1, maxLength: 256 },
    })
    expect(exportMapArtifact?.inputSchema.properties?.layerIds).toMatchObject({
      type: 'array',
      maxItems: 200,
      items: { type: 'string', minLength: 1, maxLength: 256 },
    })
  })

  it('keeps listSessions always available while respecting the map-session toolset filter', async () => {
    const viewOnly = await postMcp(createHandler(), {
      jsonrpc: '2.0',
      id: 211,
      method: 'tools/list',
      params: { _meta: modernMeta() },
    }, {
      modern: true,
      url: 'http://test.local/mcp?toolsets=view',
    })
    const viewNames = (viewOnly.payload.result?.tools as Array<{ name: string }>).map(tool => tool.name)
    expect(viewNames).toContain('flyTo')
    expect(viewNames).toContain('listSessions')
    expect(viewNames).not.toContain('getMapContext')

    const sessionOnly = await postMcp(createHandler(), {
      jsonrpc: '2.0',
      id: 212,
      method: 'tools/list',
      params: { _meta: modernMeta() },
    }, {
      modern: true,
      url: 'http://test.local/mcp?toolsets=map-session',
    })
    const tools = sessionOnly.payload.result?.tools as Array<{
      name: string
      _meta?: { toolset?: string }
    }>
    const sessionNames = tools.map(tool => tool.name)
    expect(sessionNames).toEqual(expect.arrayContaining([
      'listSessions',
      'getMapContext',
      'getSelection',
      'selectCurrentArea',
      'loadAssetLayer',
      'exportMapArtifact',
      'requestMapInteraction',
    ]))
    expect(sessionNames).not.toContain('flyTo')
    expect(tools.find(tool => tool.name === 'getMapContext')?._meta).toMatchObject({
      toolset: 'map-session',
      ui: {
        resourceUri: 'ui://cesium/viewer',
        visibility: ['model', 'app'],
      },
      'ui/resourceUri': 'ui://cesium/viewer',
    })
  })

  it('publishes a bounded schema for the Runtime-only Ion token', async () => {
    const { payload } = await postMcp(createHandler(), {
      jsonrpc: '2.0',
      id: 213,
      method: 'tools/list',
      params: { _meta: modernMeta() },
    }, {
      modern: true,
      url: 'http://test.local/mcp?toolsets=scene',
    })
    const tools = payload.result?.tools as Array<{
      name: string
      inputSchema: { properties?: Record<string, unknown> }
    }>

    expect(tools.find(tool => tool.name === 'setIonToken')?.inputSchema.properties?.token)
      .toMatchObject({ type: 'string', minLength: 1, maxLength: 16 * 1024 })
  })

  it('rejects conflicting bound-header and query browser sessions', async () => {
    const response = await createHandler().fetch(new Request(
      'http://test.local/mcp?session=viewer-b',
      {
        method: 'POST',
        headers: {
          Accept: 'application/json, text/event-stream',
          'Content-Type': 'application/json',
          'MCP-Protocol-Version': MODERN_VERSION,
          'Mcp-Method': 'tools/list',
          'X-Cesium-Session-Id': 'thread-a',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 22,
          method: 'tools/list',
          params: { _meta: modernMeta() },
        }),
      },
    ))

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({
      error: 'Conflicting browser sessions: X-Cesium-Session-Id=thread-a but ?session=viewer-b',
    })
  })

  it('accepts a redundant matching tool sessionId on a thread-bound request', async () => {
    const { payload } = await postMcp(createHandler(), {
      jsonrpc: '2.0',
      id: 229,
      method: 'tools/call',
      params: {
        name: 'listLayers',
        arguments: {
          sessionId: 'thread-a',
        },
        _meta: modernMeta(),
      },
    }, {
      modern: true,
      name: 'listLayers',
      sessionId: 'thread-a',
    })

    expect(payload.result).toMatchObject({ isError: true })
    expect(JSON.stringify(payload.result)).toContain('Browser session is not connected: thread-a')
    expect(JSON.stringify(payload.result)).not.toContain('additional properties')
  })

  it('rejects a conflicting tool sessionId on a thread-bound request', async () => {
    const { payload } = await postMcp(createHandler(), {
      jsonrpc: '2.0',
      id: 23,
      method: 'tools/call',
      params: {
        name: 'flyTo',
        arguments: {
          longitude: 116.397,
          latitude: 39.908,
          sessionId: 'thread-b',
        },
        _meta: modernMeta(),
      },
    }, {
      modern: true,
      name: 'flyTo',
      sessionId: 'thread-a',
    })

    expect(payload.result).toMatchObject({ isError: true })
    expect(JSON.stringify(payload.result)).toContain('cannot be overridden')
  })

  it('validates modern tool calls before reaching the browser bridge', async () => {
    const { response, payload } = await postMcp(createHandler(), {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'flyTo',
        arguments: {
          longitude: 999,
          latitude: 39.9,
        },
        _meta: modernMeta(),
      },
    }, {
      modern: true,
      name: 'flyTo',
    })

    expect(response.status).toBe(200)
    expect(payload.error).toBeUndefined()
    expect(payload.result).toMatchObject({
      isError: true,
    })
    expect(JSON.stringify(payload.result)).toContain('longitude')
  })

  it('keeps internal preview metadata out of the addGeoJsonLayer MCP envelope', async () => {
    const registry = createRuntimeToolRegistry('en', () => undefined)
    const layer = { id: 'roads', name: 'Roads', type: 'LineString', visible: true, color: '#000000', dataRefId: 'asset-roads' }
    const browserResult = { success: true, data: layer, simplifiedPreview: true }
    registry.registerSharedBrowserForwarders(async () => browserResult)
    const result = await registry.toolDefs.get('addGeoJsonLayer')!.invoke({})
    const publicResult = { success: true, data: layer }
    expect(result.structuredContent).toEqual(publicResult)
    expect(result.content).toEqual([{ type: 'text', text: JSON.stringify(publicResult) }])
    expect(browserResult.simplifiedPreview).toBe(true)
  })

  it('returns canonical structured output while preserving text content', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal)
      return new Response(JSON.stringify([{
        lat: '39.9163',
        lon: '116.3972',
        display_name: 'Forbidden City, Beijing, China',
        boundingbox: ['39.91', '39.92', '116.39', '116.40'],
      }]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    })
    vi.stubGlobal('fetch', fetchMock)

    const { response, payload } = await postMcp(createHandler(), {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'geocode',
        arguments: { address: 'Forbidden City' },
        _meta: modernMeta(),
      },
    }, {
      modern: true,
      name: 'geocode',
      url: 'http://test.local/mcp?toolsets=geolocation',
    })

    expect(response.status).toBe(200)
    expect(payload.error).toBeUndefined()
    expect(payload.result?.structuredContent).toEqual({
      success: true,
      longitude: 116.3972,
      latitude: 39.9163,
      displayName: 'Forbidden City, Beijing, China',
      boundingBox: {
        south: 39.91,
        north: 39.92,
        west: 116.39,
        east: 116.4,
      },
    })
    expect(payload.result?.content).toEqual([{
      type: 'text',
      text: JSON.stringify(payload.result?.structuredContent),
    }])
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('serializes concurrent geocode network requests', async () => {
    const startedAt: number[] = []
    vi.stubGlobal('fetch', vi.fn(async () => {
      startedAt.push(Date.now())
      return new Response(JSON.stringify([{
        lat: '35.6586',
        lon: '139.7454',
        display_name: 'Tokyo Tower',
      }]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }))
    const handler = createHandler()

    await Promise.all([1, 2, 3].map(id => postMcp(handler, {
      jsonrpc: '2.0',
      id: 100 + id,
      method: 'tools/call',
      params: {
        name: 'geocode',
        arguments: { address: `Tokyo Tower ${id}` },
        _meta: modernMeta(),
      },
    }, {
      modern: true,
      name: 'geocode',
      url: 'http://test.local/mcp?toolsets=geolocation',
    })))

    expect(startedAt).toHaveLength(3)
    expect(startedAt[1]! - startedAt[0]!).toBeGreaterThanOrEqual(1000)
    expect(startedAt[2]! - startedAt[1]!).toBeGreaterThanOrEqual(1000)
  })

  it('rejects oversized geocode input before making a network request', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const { payload } = await postMcp(createHandler(), {
      jsonrpc: '2.0',
      id: 41,
      method: 'tools/call',
      params: {
        name: 'geocode',
        arguments: { address: 'x'.repeat(501) },
        _meta: modernMeta(),
      },
    }, {
      modern: true,
      name: 'geocode',
      url: 'http://test.local/mcp?toolsets=geolocation',
    })

    expect(payload.result).toMatchObject({ isError: true })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('rejects oversized Nominatim responses with a bounded tool error', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify([{
      lat: '39.9163',
      lon: '116.3972',
      display_name: 'x'.repeat(1024 * 1024),
    }]), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })))

    const { payload } = await postMcp(createHandler(), {
      jsonrpc: '2.0',
      id: 42,
      method: 'tools/call',
      params: {
        name: 'geocode',
        arguments: { address: 'Forbidden City' },
        _meta: modernMeta(),
      },
    }, {
      modern: true,
      name: 'geocode',
      url: 'http://test.local/mcp?toolsets=geolocation',
    })

    expect(payload.result).toMatchObject({ isError: true })
    expect(JSON.stringify(payload.result)).toContain('Nominatim response exceeds 1048576 bytes')
  })

  it('rejects modern header/body method mismatches', async () => {
    const response = await createHandler().fetch(new Request(
      'http://test.local/mcp',
      {
        method: 'POST',
        headers: {
          Accept: 'application/json, text/event-stream',
          'Content-Type': 'application/json',
          'MCP-Protocol-Version': MODERN_VERSION,
          'Mcp-Method': 'tools/list',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 4,
          method: 'server/discover',
          params: { _meta: modernMeta() },
        }),
      },
    ))
    const payload = await response.json() as JsonRpcResponse

    expect(response.status).toBe(400)
    expect(payload.error?.code).toBe(-32020)
  })
})
