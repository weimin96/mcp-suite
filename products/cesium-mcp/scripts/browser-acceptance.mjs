const runtimeOrigin = process.env.CESIUM_RUNTIME_ORIGIN ?? 'http://127.0.0.1:9100'
const mcpUrl = process.env.CESIUM_MCP_URL ?? new URL('/mcp', runtimeOrigin).toString()
const viewerOrigin = process.env.CESIUM_VIEWER_ORIGIN ?? runtimeOrigin
const sessionId = process.env.CESIUM_ACCEPTANCE_SESSION ?? 'delivery-acceptance'
const selectionTimeoutMs = Number(process.env.CESIUM_ACCEPTANCE_SELECTION_TIMEOUT_MS ?? 30_000)
const authToken = process.env.CESIUM_ACCEPTANCE_AUTH_TOKEN ?? process.env.CESIUM_AUTH_TOKEN
const protocolVersion = '2026-07-28'

let requestId = 1

const meta = {
  'io.modelcontextprotocol/protocolVersion': protocolVersion,
  'io.modelcontextprotocol/clientInfo': {
    name: 'cesium-mcp-browser-acceptance',
    version: '1.0.0',
  },
  'io.modelcontextprotocol/clientCapabilities': {},
}

function parseMcpResponse(text) {
  const dataLine = text.split(/\r?\n/).find(line => line.startsWith('data:'))
  return JSON.parse(dataLine ? dataLine.slice(5).trim() : text)
}

function firstText(result) {
  const content = result?.content
  if (!Array.isArray(content)) return undefined
  return content.find(item => item?.type === 'text' && typeof item.text === 'string')?.text
}

async function callTool(name, args = {}) {
  const response = await fetch(mcpUrl, {
    method: 'POST',
    headers: {
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
      'MCP-Protocol-Version': protocolVersion,
      'Mcp-Method': 'tools/call',
      'Mcp-Name': name,
      'X-Cesium-Session-Id': sessionId,
      ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: requestId++,
      method: 'tools/call',
      params: {
        name,
        arguments: args,
        _meta: meta,
      },
    }),
  })

  const payload = parseMcpResponse(await response.text())
  if (!response.ok || payload.error || payload.result?.isError) {
    const detail = payload.error?.message ?? firstText(payload.result) ?? `HTTP ${response.status}`
    throw new Error(`${name} failed: ${detail}`)
  }
  return payload.result
}

function parseToolJson(result) {
  const text = firstText(result)
  if (!text) return undefined
  return JSON.parse(text)
}

async function step(label, operation) {
  process.stdout.write(`[acceptance] ${label} ... `)
  const value = await operation()
  console.log('ok')
  return value
}

async function waitForSelection(interactionId) {
  const deadline = Date.now() + selectionTimeoutMs
  while (Date.now() < deadline) {
    const result = parseToolJson(await callTool('getSelection'))
    if (result?.selection?.interactionId === interactionId) return result.selection
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  throw new Error(`No browser selection for interaction ${interactionId} received within ${selectionTimeoutMs}ms`)
}

console.log(`[acceptance] session=${sessionId}`)
console.log(`[acceptance] viewer=${viewerOrigin}/?session=${encodeURIComponent(sessionId)}`)
if (authToken) console.log('[acceptance] authentication=enabled')

const showMap = parseToolJson(await step('Viewer handshake', () => callTool('showMap')))
if (!showMap?.connected) throw new Error('Viewer handshake did not report connected=true')

await step('Load GeoJSON in the real Viewer', () => callTool('addGeoJsonLayer', {
  id: 'acceptance-zone',
  name: '浏览器验收区域',
  data: {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        properties: { name: '验收点A' },
        geometry: { type: 'Point', coordinates: [114.0579, 22.5431] },
      },
      {
        type: 'Feature',
        properties: { name: '验收点B' },
        geometry: { type: 'Point', coordinates: [114.075, 22.553] },
      },
    ],
  },
  style: { color: '#ef4444', pointSize: 14 },
}))

await step('Move camera to acceptance data', () => callTool('flyTo', {
  longitude: 114.066,
  latitude: 22.548,
  height: 25_000,
  pitch: -70,
  duration: 0,
}))

const interaction = parseToolJson(await step('Request browser rectangle selection', () => callTool('requestMapInteraction', {
  type: 'select-area',
  mode: 'bbox',
  prompt: '请拖动框选浏览器验收区域',
})))
if (!interaction?.interactionId) throw new Error('requestMapInteraction did not return interactionId')

const selection = await step('Receive browser selection', () => waitForSelection(interaction.interactionId))
console.log(`[acceptance] selection=${JSON.stringify(selection)}`)

await step('Use persisted selection for GIS query', () => callTool('selectCurrentArea', {
  layerIds: ['acceptance-zone'],
  predicate: 'intersects',
  limit: 100,
}))

const context = parseToolJson(await step('Read thread-scoped map context', () => callTool('getMapContext')))
if (!context?.connected || !context?.selection) {
  throw new Error('Map context is missing the connected Viewer or persisted selection')
}

const artifact = parseToolJson(await step('Export current map view', () => callTool('exportMapArtifact', {
  type: 'view',
  format: 'png',
})))
if (!artifact?.downloadUrl || !artifact?.assetId) {
  throw new Error('Map export did not return assetId/downloadUrl')
}

await step('Download exported map artifact', async () => {
  const url = new URL(artifact.downloadUrl, viewerOrigin)
  const response = await fetch(url, {
    headers: {
      'X-Cesium-Session-Id': sessionId,
      ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
    },
  })
  if (!response.ok) throw new Error(`Artifact download failed: HTTP ${response.status}`)
  const contentType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase()
  if (contentType !== 'image/png') throw new Error(`Artifact MIME type is not image/png: ${contentType ?? 'missing'}`)
  const bytes = new Uint8Array(await response.arrayBuffer())
  if (bytes.byteLength < 100) throw new Error(`Artifact is unexpectedly small: ${bytes.byteLength} bytes`)
  const pngSignature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  if (!pngSignature.every((value, index) => bytes[index] === value)) {
    throw new Error('Artifact does not contain a valid PNG signature')
  }
})

console.log('[acceptance] PASS')
