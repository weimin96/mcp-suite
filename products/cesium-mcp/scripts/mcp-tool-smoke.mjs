import { WebSocket } from 'ws'

const runtimeOrigin = process.env.CESIUM_RUNTIME_ORIGIN ?? 'http://127.0.0.1:9100'
const mcpUrl = new URL('/mcp', runtimeOrigin).toString()
const sessionId = process.env.CESIUM_SMOKE_SESSION ?? `mcp-smoke-${process.pid}`
const protocolVersion = '2026-07-28'
const authToken = process.env.CESIUM_AUTH_TOKEN?.trim()

let requestId = 1
let browserRequestId = 1

const meta = {
  'io.modelcontextprotocol/protocolVersion': protocolVersion,
  'io.modelcontextprotocol/clientInfo': {
    name: 'cesium-mcp-tool-smoke',
    version: '1.0.0',
  },
  'io.modelcontextprotocol/clientCapabilities': {},
}

const samplePointCollection = {
  type: 'FeatureCollection',
  features: [
    {
      type: 'Feature',
      properties: { name: 'A', value: 12, weight: 3 },
      geometry: { type: 'Point', coordinates: [114.0579, 22.5431] },
    },
    {
      type: 'Feature',
      properties: { name: 'B', value: 28, weight: 7 },
      geometry: { type: 'Point', coordinates: [114.075, 22.553] },
    },
  ],
}

const samplePolygonCollection = {
  type: 'FeatureCollection',
  features: [
    {
      type: 'Feature',
      properties: { name: 'Smoke Zone', value: 18 },
      geometry: {
        type: 'Polygon',
        coordinates: [[
          [114.04, 22.53],
          [114.08, 22.53],
          [114.08, 22.57],
          [114.04, 22.57],
          [114.04, 22.53],
        ]],
      },
    },
  ],
}

function headers(method, name) {
  return {
    Accept: 'application/json, text/event-stream',
    'Content-Type': 'application/json',
    'MCP-Protocol-Version': protocolVersion,
    'Mcp-Method': method,
    ...(name ? { 'Mcp-Name': name } : {}),
    'X-Cesium-Session-Id': sessionId,
    ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
  }
}

function parseMcpResponse(text) {
  const line = text.split(/\r?\n/).find(value => value.startsWith('data:'))
  return JSON.parse(line ? line.slice(5).trim() : text)
}

function firstText(result) {
  return result?.content?.find?.(
    item => item?.type === 'text' && typeof item.text === 'string',
  )?.text
}

async function rpc(method, params, name) {
  const response = await fetch(mcpUrl, {
    method: 'POST',
    headers: headers(method, name),
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: requestId++,
      method,
      params: { ...params, _meta: meta },
    }),
  })
  const payload = parseMcpResponse(await response.text())
  if (!response.ok || payload.error) {
    throw new Error(
      `${method}${name ? `:${name}` : ''} failed: ${payload.error?.message ?? `HTTP ${response.status}`}`,
    )
  }
  return payload.result
}

async function listTools() {
  return (await rpc('tools/list', {})).tools ?? []
}

async function callTool(name, args = {}) {
  const result = await rpc('tools/call', {
    name,
    arguments: args,
  }, name)
  if (result?.isError) {
    throw new Error(`${name} failed: ${firstText(result) ?? 'unknown MCP error'}`)
  }
  return result
}

function parseToolJson(result) {
  const text = firstText(result)
  if (!text) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function wsUrl() {
  const url = new URL(runtimeOrigin)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  url.pathname = '/'
  url.search = ''
  url.searchParams.set('session', sessionId)
  return url.toString()
}

function wsProtocols() {
  const protocols = ['cesium-mcp']
  if (authToken) {
    protocols.push(`cesium-token.${Buffer.from(authToken).toString('base64url')}`)
  }
  return protocols
}

function pngDataUrl() {
  // 1x1 transparent PNG
  return 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lW3D8QAAAABJRU5ErkJggg=='
}

const layers = new Map()
const entityLayers = new Map()
let nextEntityId = 1

function layerFromParams(params = {}) {
  return {
    id: String(params.layerId ?? params.id ?? `smoke-layer-${layers.size + 1}`),
    name: String(params.name ?? 'Smoke Layer'),
    type: 'GeoJSON',
    visible: true,
    color: '#3388ff',
    ...(params.assetId ? { dataRefId: String(params.assetId) } : {}),
  }
}

function browserResult(method, params = {}) {
  if (method === 'flyTo' || method === 'zoomToExtent') {
    return { success: true, message: `${method} completed` }
  }
  if (method === 'getView') {
    return {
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
  }
  if (method === 'setSceneMode') {
    return {
      success: true,
      data: { mode: params.mode ?? '2D' },
      message: `Scene switched to ${params.mode ?? '2D'}`,
    }
  }
  if (method === 'listLayers') {
    return { success: true, data: { layers: [...layers.values()] } }
  }
  if (method === 'getLayerSchema') {
    return {
      success: true,
      data: {
        layerId: params.layerId,
        layerName: layers.get(String(params.layerId))?.name ?? 'Smoke Layer',
        entityCount: 1,
        fields: [
          { name: 'name', type: 'string', nullable: false },
          { name: 'value', type: 'number', nullable: false },
        ],
        truncated: false,
        capability: { id: 'mixed', label: 'Smoke', controls: [] },
      },
    }
  }
  if (method === 'measure') {
    return {
      success: true,
      data: { mode: params.mode ?? 'distance', value: 1000, unit: 'm' },
    }
  }
  if (method === 'selectByArea') {
    return {
      success: true,
      data: {
        matched: [
          {
            layerId: 'smoke-polygon',
            featureIndex: 0,
            geometryType: 'Polygon',
          },
        ],
        truncated: false,
        matchedCount: 1,
        scannedCount: Math.max(1, layers.size),
        scannedLayerCount: Math.max(1, layers.size),
        predicate: params.predicate ?? 'intersects',
        kind: params.selection?.kind ?? 'bbox',
      },
    }
  }
  if (method === 'screenshot') {
    return {
      success: true,
      data: { dataUrl: pngDataUrl(), width: 1, height: 1 },
    }
  }
  if (method === 'exportScene') {
    return {
      success: true,
      data: {
        view: { longitude: 114.0579, latitude: 22.5431, height: 12000 },
        layers: [...layers.values()],
      },
    }
  }
  if (method === 'session.exportSelectedFeatures') {
    return {
      success: true,
      data: {
        ...samplePointCollection,
        cesiumMcp: { matchedCount: 2, truncated: false },
      },
    }
  }
  if (method === 'addMarker' || method === 'addPolyline' || method === 'addPolygon' || method === 'addModel') {
    const entityId = `smoke-entity-${nextEntityId++}`
    const kind = method === 'addMarker' ? 'marker' : method === 'addPolyline' ? 'polyline' : method === 'addModel' ? 'model' : 'polygon'
    const layerId = `${kind}_${entityId}`
    layers.set(layerId, {
      id: layerId,
      name: String(params.label ?? layerId),
      type: kind,
      visible: true,
      color: String(params.color ?? '#3B82F6'),
    })
    entityLayers.set(entityId, layerId)
    return { success: true, data: { entityId }, message: `${kind} created` }
  }
  if (method === 'updateEntity') {
    return entityLayers.has(String(params.entityId))
      ? { success: true, message: 'Entity updated' }
      : { success: false, error: 'Entity not found' }
  }
  if (method === 'removeEntity') {
    const entityId = String(params.entityId)
    const layerId = entityLayers.get(entityId)
    if (!layerId) return { success: false, error: 'Entity not found' }
    entityLayers.delete(entityId)
    layers.delete(layerId)
    return { success: true, message: 'Entity removed' }
  }
  if (method === 'session.loadAssetLayer') {
    const layer = layerFromParams(params)
    layers.set(layer.id, layer)
    return { success: true, data: layer }
  }
  if (
    method === 'addGeoJsonLayer' ||
    method === 'load3dTiles' ||
    method === 'load3dGaussianSplat' ||
    method === 'loadImageryService' ||
    method === 'loadCzml' ||
    method === 'loadKml' ||
    method === 'playTrajectory' ||
    method?.startsWith?.('add')
  ) {
    const layer = layerFromParams(params)
    layers.set(layer.id, layer)
    return { success: true, data: layer }
  }
  if (method === 'setLayerVisibility') {
    const id = String(params.id ?? params.layerId ?? '')
    const current = layers.get(id)
    if (current) layers.set(id, { ...current, visible: Boolean(params.visible) })
    return { success: true }
  }
  if (method === 'removeLayer') {
    layers.delete(String(params.id ?? params.layerId ?? ''))
    return { success: true }
  }
  if (method === 'clearAll') {
    layers.clear()
    return { success: true }
  }
  return { success: true }
}

async function connectFakeViewer() {
  const ws = new WebSocket(wsUrl(), wsProtocols(), { origin: runtimeOrigin })
  ws.on('message', raw => {
    const message = JSON.parse(raw.toString())
    if (!message?.id || !message?.method) return
    ws.send(JSON.stringify({
      id: message.id,
      result: browserResult(message.method, message.params ?? {}),
    }))
  })
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Viewer WebSocket connection timeout')), 5000)
    ws.once('open', () => {
      clearTimeout(timer)
      resolve()
    })
    ws.once('error', error => {
      clearTimeout(timer)
      reject(error)
    })
  })
  return ws
}

async function sendBrowserEvent(ws, type, payload) {
  const id = `smoke-browser-${browserRequestId++}`
  const response = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Browser event ACK timeout: ${type}`)), 3000)
    const handler = raw => {
      const message = JSON.parse(raw.toString())
      if (message.id !== id) return
      clearTimeout(timer)
      ws.off('message', handler)
      if (message.error) reject(new Error(message.error.message ?? `${type} rejected`))
      else resolve(message.result)
    }
    ws.on('message', handler)
  })
  ws.send(JSON.stringify({
    jsonrpc: '2.0',
    id,
    method: 'session.event',
    params: {
      eventId: id,
      type,
      payload,
    },
  }))
  return response
}

async function listAssets() {
  const url = new URL(`/api/sessions/${encodeURIComponent(sessionId)}/assets`, runtimeOrigin)
  url.searchParams.set('session', sessionId)
  const response = await fetch(url, {
    headers: {
      'X-Cesium-Session-Id': sessionId,
      ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
    },
  })
  if (!response.ok) throw new Error(`Asset list failed: HTTP ${response.status}`)
  return response.json()
}

const profiles = {
  showMap: () => ({}),
  flyTo: () => ({ longitude: 114.0579, latitude: 22.5431, height: 12000, duration: 0 }),
  getView: () => ({}),
  zoomToExtent: () => ({ bbox: [113.9, 22.4, 114.3, 22.8], duration: 0 }),
  setSceneMode: () => ({ mode: '2D', duration: 0 }),
  addMarker: () => ({ longitude: 114.0579, latitude: 22.5431, label: 'Smoke Marker' }),
  addPolyline: () => ({
    coordinates: [[114.05, 22.54], [114.06, 22.55], [114.08, 22.56]],
    color: '#2563EB', width: 4, clampToGround: true,
  }),
  addPolygon: () => ({
    coordinates: [[114.04, 22.53], [114.08, 22.53], [114.08, 22.57]],
    color: '#22AA44', opacity: 0.5,
  }),
  addModel: () => ({
    longitude: 114.07, latitude: 22.55, height: 30,
    url: 'https://example.invalid/smoke-building.glb', scale: 1.25,
  }),
  updateEntity: context => ({ entityId: context.entityId, color: '#FF3333', show: false }),
  removeEntity: context => ({ entityId: context.entityId }),
  addGeoJsonLayer: () => ({
    id: 'smoke-polygon',
    name: 'Smoke Polygon',
    data: samplePolygonCollection,
    style: {
      choropleth: {
        field: 'value',
        breaks: [10, 20],
        colors: ['#2563eb', '#f8fafc', '#dc2626'],
      },
      opacity: 0.75,
    },
    labelField: 'value',
    labelStyle: { font: '12px sans-serif', outlineWidth: 2 },
    autoFlyTo: false,
  }),
  listLayers: () => ({}),
  getLayerCapabilities: () => ({}),
  getLayerSchema: () => ({ layerId: 'smoke-polygon' }),
  setBasemap: () => ({ basemap: 'standard' }),
  addVisualization: () => ({
    kind: 'heatmap',
    id: 'smoke-heatmap',
    name: 'Smoke Heatmap',
    data: samplePointCollection,
    weightField: 'weight',
  }),
  manageLayer: () => ({ operation: 'hide', layerId: 'smoke-polygon' }),
  measure: () => ({
    mode: 'distance',
    positions: [[114.05, 22.54], [114.07, 22.56]],
    showOnMap: false,
  }),
  selectByArea: () => ({
    selection: { kind: 'bbox', bbox: [114.0, 22.5, 114.1, 22.6] },
    layerIds: ['smoke-polygon'],
    predicate: 'intersects',
    limit: 10,
  }),
  load3dTiles: () => ({
    id: 'smoke-3dtiles',
    name: 'Smoke 3D Tiles',
    url: 'https://example.invalid/tileset.json',
  }),
  load3dGaussianSplat: () => ({
    id: 'smoke-splat',
    name: 'Smoke Splat',
    url: 'https://example.invalid/scene.splat',
    show: true,
  }),
  loadTerrain: () => ({ provider: 'flat' }),
  loadImageryService: () => ({
    id: 'smoke-imagery',
    name: 'Smoke Imagery',
    serviceType: 'xyz',
    url: 'https://example.invalid/{z}/{x}/{y}.png',
    opacity: 0.8,
  }),
  loadCzml: () => ({
    id: 'smoke-czml',
    name: 'Smoke CZML',
    data: [
      { id: 'document', version: '1.0' },
      { id: 'point', position: { cartographicDegrees: [114.05, 22.54, 0] } },
    ],
    flyTo: false,
  }),
  loadKml: () => ({
    id: 'smoke-kml',
    name: 'Smoke KML',
    data: '<?xml version="1.0"?><kml xmlns="http://www.opengis.net/kml/2.2"><Placemark><Point><coordinates>114.05,22.54,0</coordinates></Point></Placemark></kml>',
    flyTo: false,
  }),
  playTrajectory: () => ({
    id: 'smoke-trajectory',
    name: 'Smoke Trajectory',
    coordinates: [[114.05, 22.54, 0], [114.08, 22.56, 0]],
    durationSeconds: 1,
    trailSeconds: 0,
  }),
  getMapContext: () => ({}),
  getSelection: () => ({}),
  getMapAssetResource: context => ({ assetId: context.assetId }),
  selectCurrentArea: () => ({
    layerIds: ['smoke-polygon'],
    predicate: 'intersects',
    limit: 10,
  }),
  loadAssetLayer: context => ({ assetId: context.assetId, name: 'Smoke Persisted Layer' }),
  exportMapArtifact: () => ({ type: 'view', format: 'png' }),
  requestMapInteraction: () => ({
    type: 'select-area',
    mode: 'bbox',
    prompt: 'Automated smoke selection',
  }),
  listSessions: () => ({}),
}

async function main() {
  const tools = await listTools()
  const liveNames = tools.map(tool => tool.name).sort()
  const profileNames = Object.keys(profiles).sort()
  const missingProfiles = liveNames.filter(name => !profiles[name])
  const staleProfiles = profileNames.filter(name => !liveNames.includes(name))
  if (missingProfiles.length || staleProfiles.length) {
    throw new Error(
      `Smoke manifest mismatch. missingProfiles=${JSON.stringify(missingProfiles)} staleProfiles=${JSON.stringify(staleProfiles)}`,
    )
  }

  console.log(`[mcp-smoke] tools/list covered: ${liveNames.length}/${liveNames.length}`)
  console.log(`[mcp-smoke] session=${sessionId}`)

  const viewer = await connectFakeViewer()
  const context = { assetId: undefined, entityId: undefined }
  const results = []
  try {
    await sendBrowserEvent(viewer, 'selection.changed', {
      selectionId: 'smoke-selection',
      kind: 'bbox',
      bbox: [114.0, 22.5, 114.1, 22.6],
    })
    await sendBrowserEvent(viewer, 'view.changed', {
      longitude: 114.0579,
      latitude: 22.5431,
      height: 12000,
      heading: 0,
      pitch: -45,
      roll: 0,
    })

    const ordered = [
      'showMap',
      'addMarker',
      'addPolyline',
      'addPolygon',
      'addModel',
      'updateEntity',
      'removeEntity',
      'flyTo',
      'getView',
      'zoomToExtent',
      'setSceneMode',
      'setBasemap',
      'addGeoJsonLayer',
      'listLayers',
      'getLayerCapabilities',
      'getLayerSchema',
      'addVisualization',
      'measure',
      'selectByArea',
      'load3dTiles',
      'load3dGaussianSplat',
      'loadTerrain',
      'loadImageryService',
      'loadCzml',
      'loadKml',
      'playTrajectory',
      'getMapContext',
      'getSelection',
      'selectCurrentArea',
      'requestMapInteraction',
      'exportMapArtifact',
      'listSessions',
    ]

    for (const name of ordered) {
      process.stdout.write(`[mcp-smoke] ${name} ... `)
      const result = await callTool(name, profiles[name](context))
      const payload = parseToolJson(result)
      if (payload?.success === false) {
        throw new Error(`${name} returned success=false: ${JSON.stringify(payload)}`)
      }
      console.log('ok')
      results.push(name)
      if (name === 'addPolyline') {
        if (typeof payload?.data?.entityId !== 'string') {
          throw new Error('addPolyline did not return a valid entityId')
        }
        context.entityId = payload.data.entityId
      }
      if (name === 'addGeoJsonLayer') {
        const assets = await listAssets()
        const list = Array.isArray(assets) ? assets : assets?.assets
        const asset = Array.isArray(list)
          ? list.find(item => item?.format === 'geojson') ?? list[0]
          : undefined
        if (!asset?.assetId) throw new Error('addGeoJsonLayer did not persist a session asset')
        context.assetId = asset.assetId
      }
    }

    for (const name of ['getMapAssetResource', 'loadAssetLayer']) {
      if (!context.assetId) throw new Error(`${name} requires persisted asset fixture`)
      process.stdout.write(`[mcp-smoke] ${name} ... `)
      const result = await callTool(name, profiles[name](context))
      const payload = parseToolJson(result)
      if (payload?.success === false) {
        throw new Error(`${name} returned success=false: ${JSON.stringify(payload)}`)
      }
      console.log('ok')
      results.push(name)
    }

    process.stdout.write('[mcp-smoke] manageLayer ... ')
    const manage = await callTool('manageLayer', profiles.manageLayer(context))
    if (parseToolJson(manage)?.success === false) throw new Error('manageLayer returned success=false')
    console.log('ok')
    results.push('manageLayer')

    const notRun = liveNames.filter(name => !results.includes(name))
    if (notRun.length) throw new Error(`Advertised tools were not executed: ${notRun.join(', ')}`)
    console.log(`[mcp-smoke] PASS ${results.length}/${liveNames.length} tools`)
  } finally {
    viewer.close()
  }
}

await main()
