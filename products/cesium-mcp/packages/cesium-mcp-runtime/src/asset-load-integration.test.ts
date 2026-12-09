import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { strToU8, zipSync } from 'fflate'
import { WebSocket } from 'ws'

import { createRuntimeHttpServer } from './index.js'
import { createNetworkPolicy } from './network-policy.js'

const MODERN_VERSION = '2026-07-28'
const AUTH_TOKEN = 'asset-load-secret'
const WGS84_PRJ = 'GEOGCS["WGS 84",DATUM["WGS_1984",SPHEROID["WGS 84",6378137,298.257223563]],PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]]'

interface BrowserCommand {
  id?: string
  method?: string
  params?: Record<string, unknown>
}

function shapefileZip(): Uint8Array {
  const shp = Buffer.alloc(128)
  shp.writeInt32BE(9994, 0)
  shp.writeInt32BE(64, 24)
  shp.writeInt32LE(1000, 28)
  shp.writeInt32LE(1, 32)
  shp.writeDoubleLE(114.1, 36)
  shp.writeDoubleLE(22.6, 44)
  shp.writeDoubleLE(114.1, 52)
  shp.writeDoubleLE(22.6, 60)
  shp.writeInt32BE(1, 100)
  shp.writeInt32BE(10, 104)
  shp.writeInt32LE(1, 108)
  shp.writeDoubleLE(114.1, 112)
  shp.writeDoubleLE(22.6, 120)

  const dbf = Buffer.alloc(77, 0)
  dbf[0] = 3
  dbf.writeUInt32LE(1, 4)
  dbf.writeUInt16LE(65, 8)
  dbf.writeUInt16LE(11, 10)
  Buffer.from('name').copy(dbf, 32)
  dbf[43] = 'C'.charCodeAt(0)
  dbf[48] = 10
  dbf[64] = 0x0d
  dbf[65] = 0x20
  Buffer.from('Loaded    ').copy(dbf, 66)
  dbf[76] = 0x1a

  return zipSync({
    'load.shp': new Uint8Array(shp),
    'load.shx': pointShx(),
    'load.dbf': new Uint8Array(dbf),
    'load.prj': strToU8(WGS84_PRJ),
  })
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

describe('loadAssetLayer MCP integration', () => {
  const server = createRuntimeHttpServer(createNetworkPolicy({ CESIUM_AUTH_TOKEN: AUTH_TOKEN }))
  const sockets: WebSocket[] = []
  const commands = new Map<string, BrowserCommand[]>()
  let baseUrl: string

  beforeAll(async () => {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address() as { port: number }
    baseUrl = `http://127.0.0.1:${address.port}`
    await connect('asset-load-a')
    await connect('asset-load-b')
  })

  afterAll(async () => {
    for (const ws of sockets) if (ws.readyState <= WebSocket.OPEN) ws.close()
    await Promise.all(sockets.map(ws => new Promise<void>(resolve => {
      if (ws.readyState === WebSocket.CLOSED) return resolve()
      ws.once('close', () => resolve())
    })))
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  })

  async function connect(sessionId: string): Promise<void> {
    const seen: BrowserCommand[] = []
    commands.set(sessionId, seen)
    const ws = new WebSocket(
      baseUrl.replace('http:', 'ws:') + `/?session=${encodeURIComponent(sessionId)}`,
      ['cesium-mcp', `cesium-token.${Buffer.from(AUTH_TOKEN).toString('base64url')}`],
      { origin: baseUrl },
    )
    sockets.push(ws)
    ws.on('message', raw => {
      const command = JSON.parse(raw.toString()) as BrowserCommand
      if (!command.method) return
      seen.push(command)
      if (command.id) ws.send(JSON.stringify({ id: command.id, result: { success: true } }))
    })
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve())
      ws.once('error', reject)
    })
  }

  async function upload(sessionId: string): Promise<string> {
    const form = new FormData()
    const bytes = Uint8Array.from(shapefileZip()).buffer as ArrayBuffer
    form.set('file', new File([bytes], 'load.zip', { type: 'application/zip' }))
    const response = await fetch(baseUrl + `/api/sessions/${sessionId}/assets`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${AUTH_TOKEN}`,
        'X-Cesium-Session-Id': sessionId,
      },
      body: form,
    })
    expect(response.status).toBe(201)
    return ((await response.json()) as { assetId: string }).assetId
  }

  async function callTool(
    sessionId: string,
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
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
        id: 1,
        method: 'tools/call',
        params: {
          name,
          arguments: args,
          _meta: {
            'io.modelcontextprotocol/protocolVersion': MODERN_VERSION,
            'io.modelcontextprotocol/clientInfo': { name: 'asset-load-test', version: '1.0.0' },
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      }),
    })
    expect(response.status).toBe(200)
    const text = await response.text()
    const dataLine = text.split(/\r?\n/).find(line => line.startsWith('data:'))
    return JSON.parse(dataLine ? dataLine.slice(5).trim() : text) as Record<string, unknown>
  }

  async function readResource(
    sessionId: string,
    uri: string,
  ): Promise<Record<string, unknown>> {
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
        id: 2,
        method: 'resources/read',
        params: {
          uri,
          _meta: {
            'io.modelcontextprotocol/protocolVersion': MODERN_VERSION,
            'io.modelcontextprotocol/clientInfo': { name: 'asset-load-test', version: '1.0.0' },
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      }),
    })
    expect(response.status).toBe(200)
    const text = await response.text()
    const dataLine = text.split(/\r?\n/).find(line => line.startsWith('data:'))
    return JSON.parse(dataLine ? dataLine.slice(5).trim() : text) as Record<string, unknown>
  }

  function toolJson(payload: Record<string, unknown>): Record<string, any> {
    const result = payload.result as {
      content?: Array<{ type?: string; text?: string }>
    } | undefined
    const text = result?.content?.find(item => item.type === 'text')?.text
    expect(text).toBeTruthy()
    return JSON.parse(text!) as Record<string, any>
  }

  it('routes an owned asset only to the bound Viewer and rejects cross-session use', async () => {
    const assetId = await upload('asset-load-a')
    const aBefore = commands.get('asset-load-a')!.length
    const bBefore = commands.get('asset-load-b')!.length

    const context = toolJson(await callTool('asset-load-a', 'getMapContext'))
    expect(context.assets).toContainEqual(expect.objectContaining({
      assetId,
      name: 'load.zip',
      format: 'shapefile',
      resourceUri: `cesium://session/assets/${assetId}`,
      metadata: expect.objectContaining({
        crs: 'EPSG:4326',
        featureCount: 1,
        geometryTypes: ['Point'],
        fieldCount: 1,
      }),
    }))
    expect(context.assets[0].metadata).not.toHaveProperty('fields')

    const assetResource = await callTool('asset-load-a', 'getMapAssetResource', { assetId })
    expect(assetResource.error).toBeUndefined()
    const assetResourceSummary = toolJson(assetResource)
    expect(assetResourceSummary.metadata).toMatchObject({
      featureCount: 1,
      fieldCount: 1,
      fields: [{ name: 'name', type: 'string' }],
    })
    expect((assetResource.result as {
      content?: Array<Record<string, unknown>>
    }).content).toContainEqual(expect.objectContaining({
      type: 'resource_link',
      uri: `cesium://session/assets/${assetId}`,
      mimeType: 'application/geo+json',
    }))

    const resourceRead = await readResource(
      'asset-load-a',
      `cesium://session/assets/${assetId}`,
    )
    const contents = (resourceRead.result as {
      contents: Array<{ text: string; mimeType: string }>
    }).contents
    expect(contents[0]?.mimeType).toBe('application/geo+json')
    const geojson = JSON.parse(contents[0]!.text)
    expect(geojson).toMatchObject({
      type: 'FeatureCollection',
      features: [{
        properties: { name: 'Loaded' },
        geometry: { type: 'Point' },
      }],
    })
    expect(geojson.features[0].geometry.coordinates[0]).toBeCloseTo(114.1, 9)
    expect(geojson.features[0].geometry.coordinates[1]).toBeCloseTo(22.6, 9)

    const loaded = await callTool('asset-load-a', 'loadAssetLayer', { assetId })
    expect(loaded.error).toBeUndefined()
    expect(commands.get('asset-load-a')!.slice(aBefore)).toContainEqual(expect.objectContaining({
      method: 'session.loadAssetLayer',
      params: expect.objectContaining({
        assetId,
        assetPath: expect.stringContaining(`/api/assets/${assetId}/data.geojson`),
      }),
    }))
    expect(commands.get('asset-load-b')).toHaveLength(bBefore)

    const denied = await callTool('asset-load-b', 'loadAssetLayer', { assetId })
    expect((denied.result as { isError?: boolean } | undefined)?.isError).toBe(true)
    expect(commands.get('asset-load-b')).toHaveLength(bBefore)

    const referencedDelete = await fetch(baseUrl + `/api/assets/${assetId}`, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${AUTH_TOKEN}`,
        'X-Cesium-Session-Id': 'asset-load-a',
      },
    })
    expect(referencedDelete.status).toBe(409)
    expect(await referencedDelete.json()).toEqual({
      error: expect.stringContaining(`asset-layer:${assetId}`),
    })

    const removedLayer = await callTool('asset-load-a', 'manageLayer', {
      operation: 'remove',
      layerId: `asset-layer:${assetId}`,
    })
    expect(removedLayer.error).toBeUndefined()

    const removedAsset = await fetch(baseUrl + `/api/assets/${assetId}`, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${AUTH_TOKEN}`,
        'X-Cesium-Session-Id': 'asset-load-a',
      },
    })
    expect(removedAsset.status).toBe(204)
  })
})
