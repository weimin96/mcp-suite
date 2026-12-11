import { createServer, type Server } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { createRuntimeApp } from './runtime-app.js'

const SERVICE_TOKEN = 'fixture-service-token'
const ADAPTER_TOKEN = 'fixture-adapter-token'
const SHARE_TOKEN = 's'.repeat(43)
const REVOKED_TOKEN = 'r'.repeat(43)
const EXPIRED_TOKEN = 'e'.repeat(43)
const SHARE_ID = '11111111-1111-4111-8111-111111111111'

interface ShareRecord {
  id: string
  workId: string
  product: 'cesium'
  spaceId: string
  title: string
  revision: number
  status: 'active' | 'revoked' | 'expired'
  capabilities: string[]
  createdAt: string
  updatedAt: string
  expiresAt: string | null
  lastViewedAt: string | null
  viewCount: number
}

interface ShareFixture {
  share: ShareRecord
  snapshotRef: string
  snapshotDigest: string
}

function controlServer() {
  const shares = new Map<string, ShareFixture>()
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer ' + ADAPTER_TOKEN) {
      res.writeHead(401).end()
      return
    }
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    let body: Record<string, unknown>
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> } catch { res.writeHead(400).end(); return }
    if (req.url === '/api/control/v1/shares' && req.method === 'POST') {
      const snapshotRef = String(body.snapshotRef)
      const snapshotDigest = String(body.snapshotDigest)
      const work = body.work as Record<string, unknown>
      const now = new Date().toISOString()
      const share: ShareRecord = {
        id: SHARE_ID,
        workId: String(work.workId),
        product: 'cesium',
        spaceId: String(body.spaceId),
        title: String(body.title),
        revision: Number(body.revision),
        status: 'active',
        capabilities: Array.isArray(body.capabilities) ? body.capabilities.map(String) : ['view', 'interact'],
        createdAt: now,
        updatedAt: now,
        expiresAt: body.expiresAt === null || body.expiresAt === undefined ? null : String(body.expiresAt),
        lastViewedAt: null,
        viewCount: 0,
      }
      shares.set(SHARE_TOKEN, { share, snapshotRef, snapshotDigest })
      res.writeHead(201, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        share,
        token: SHARE_TOKEN,
        publicUrl: String(body.publicBase) + '/share#' + SHARE_TOKEN,
      }))
      return
    }
    if (req.url === '/api/control/v1/shares/introspect' && req.method === 'POST') {
      const token = String(body.token)
      const fixture = shares.get(token)
      if (!fixture) { res.writeHead(404).end(); return }
      if (token === REVOKED_TOKEN) fixture.share.status = 'revoked'
      if (token === EXPIRED_TOKEN) fixture.share.status = 'expired'
      const active = fixture.share.status === 'active'
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        share: fixture.share,
        snapshotRef: active ? fixture.snapshotRef : null,
        snapshotDigest: active ? fixture.snapshotDigest : null,
      }))
      return
    }
    res.writeHead(404).end()
  })
  return { server, shares }
}

async function listen(server: Server): Promise<string> {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return 'http://127.0.0.1:' + (server.address() as { port: number }).port
}

async function close(server: Server | undefined): Promise<void> {
  if (!server) return
  await new Promise<void>(resolve => server.close(() => resolve()))
}

const toolsets = 'all'
const protocolVersion = '2026-07-28'

function parseMcp(text: string): Record<string, unknown> {
  const data = text.split(/\r?\n/).find(line => line.startsWith('data:'))
  return JSON.parse(data ? data.slice(5).trim() : text) as Record<string, unknown>
}

async function callTool(
  base: string,
  name: string,
  args: Record<string, unknown>,
  sessionId: string,
): Promise<unknown> {
  const response = await fetch(base + '/mcp?toolsets=' + toolsets, {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + SERVICE_TOKEN,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': protocolVersion,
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
          'io.modelcontextprotocol/protocolVersion': protocolVersion,
          'io.modelcontextprotocol/clientInfo': { name: 'work-share-test', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    }),
  })
  const body = parseMcp(await response.text())
  const result = body.result as { content?: Array<{ text?: string }>; isError?: boolean } | undefined
  const text = result?.content?.find(item => typeof item.text === 'string')?.text
  const decoded = text ? JSON.parse(text) as Record<string, unknown> : undefined
  if (!response.ok || body.error || result?.isError) {
    throw new Error(name + ' failed: ' + String((body.error as { message?: string } | undefined)?.message ?? decoded?.error ?? 'HTTP ' + response.status))
  }
  return decoded
}

const directories: string[] = []
const activeServers: Server[] = []

afterEach(async () => {
  while (activeServers.length) await close(activeServers.pop())
  while (directories.length) await rm(directories.pop()!, { recursive: true, force: true })
})

async function freePort(): Promise<number> {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = (server.address() as { port: number }).port
  await close(server)
  return port
}

async function startRuntime(options: { directory?: string; controlUrl?: string; port?: number; publicOrigin?: string } = {}) {
  const directory = options.directory ?? await mkdtemp(join(tmpdir(), 'cesium-work-share-'))
  if (!options.directory) directories.push(directory)
  const app = createRuntimeApp({
    env: {
      CESIUM_STATE_DIR: directory,
      CESIUM_TOOLSETS: toolsets,
      CESIUM_AUTH_TOKEN: SERVICE_TOKEN,
      ...(options.publicOrigin ? { CESIUM_MCP_PUBLIC_ORIGIN: options.publicOrigin } : {}),
      ...(options.controlUrl
        ? { MCP_CONTROL_URL: options.controlUrl, MCP_CONTROL_ADAPTER_TOKEN: ADAPTER_TOKEN }
        : {}),
    },
  })
  const listener = app.createHttpServer().listen(options.port ?? 0, '127.0.0.1')
  await once(listener, 'listening')
  const base = 'http://127.0.0.1:' + (listener.address() as { port: number }).port
  activeServers.push(listener)
  return { app, base, directory, listener }
}

const geoJson = {
  type: 'FeatureCollection',
  features: [{
    type: 'Feature',
    properties: { name: 'share fixture' },
    geometry: { type: 'Point', coordinates: [114.0579, 22.5431] },
  }],
}

describe('Cesium Work persistence and anonymous share', () => {
  it('saves, lists and reopens a Work across Runtime restart without relying on the live session', async () => {
    const first = await startRuntime()
    const sessionId = 'work-http-session'
    await callTool(first.base, 'addGeoJsonLayer', { id: 'fixture-layer', name: 'Fixture layer', data: geoJson }, sessionId)
    const saved = await callTool(first.base, 'work_save', { title: '分享测试作品', source: 'manual' }, sessionId) as {
      work: { workId: string; headRevision: number }
      version: { revision: number; snapshotRef: string }
    }
    expect(saved.work.headRevision).toBe(1)
    expect(saved.version.snapshotRef).not.toContain(sessionId)

    const listed = await callTool(first.base, 'work_list', {}, sessionId) as { works: Array<{ workId: string; versions: unknown[] }> }
    expect(listed.works).toHaveLength(1)
    expect(listed.works[0]!.workId).toBe(saved.work.workId)
    expect(listed.works[0]!.versions).toHaveLength(1)

    await first.app.stop()
    activeServers.pop()

    const second = await startRuntime({ directory: first.directory })
    try {
      const reopened = await callTool(second.base, 'work_open', { workId: saved.work.workId }, sessionId) as {
        sessionId: string
        layerCount: number
        assetCount: number
      }
      expect(reopened.layerCount).toBe(1)
      expect(reopened.assetCount).toBe(1)
      expect(reopened.sessionId).not.toBe(sessionId)

      const sceneResponse = await fetch(
        second.base + '/api/sessions/' + encodeURIComponent(reopened.sessionId) + '/scene-current?session=' + encodeURIComponent(reopened.sessionId),
        { headers: { Authorization: 'Bearer ' + SERVICE_TOKEN } },
      )
      expect(sceneResponse.status).toBe(200)
      const scene = await sceneResponse.json() as { layers: Array<{ id: string; assetId?: string }> }
      expect(scene.layers).toEqual([expect.objectContaining({ id: 'fixture-layer' })])
      const assetId = scene.layers[0]!.assetId!
      const assetResponse = await fetch(
        second.base + '/api/assets/' + encodeURIComponent(assetId) + '/data.geojson?session=' + encodeURIComponent(reopened.sessionId),
        { headers: { Authorization: 'Bearer ' + SERVICE_TOKEN } },
      )
      expect(assetResponse.status).toBe(200)
      expect((await assetResponse.json() as { features: unknown[] }).features).toHaveLength(1)
    } finally {
      await second.app.stop()
      activeServers.pop()
    }
  })

  it('requires CESIUM_STATE_DIR for Work tools and reports the limitation explicitly', async () => {
    const app = createRuntimeApp({ env: { CESIUM_TOOLSETS: toolsets } })
    const listener = app.createHttpServer().listen(0, '127.0.0.1')
    await once(listener, 'listening')
    const base = 'http://127.0.0.1:' + (listener.address() as { port: number }).port
    activeServers.push(listener)
    await expect(callTool(base, 'work_list', {}, 'no-state')).rejects.toThrow(/CESIUM_STATE_DIR/)
    await app.stop()
    activeServers.pop()
  })

  it('exposes work_get and work_share as MCP tools returning the one-time public URL', async () => {
    const control = controlServer()
    const controlUrl = await listen(control.server)
    activeServers.push(control.server)
    const port = await freePort()
    const runtime = await startRuntime({ controlUrl, port, publicOrigin: `http://127.0.0.1:${port}` })
    try {
      const sessionId = 'work-tool-session'
      await callTool(runtime.base, 'addGeoJsonLayer', { id: 'tool-layer', data: geoJson }, sessionId)
      const saved = await callTool(runtime.base, 'work_save', { title: 'MCP 分享作品', source: 'ai' }, sessionId) as { work: { workId: string; headRevision: number } }
      const got = await callTool(runtime.base, 'work_get', { workId: saved.work.workId, revision: 1 }, sessionId) as {
        version: { revision: number }
        state: { layerCount: number }
      }
      expect(got.version.revision).toBe(1)
      expect(got.state.layerCount).toBe(1)
      const shared = await callTool(runtime.base, 'work_share', { workId: saved.work.workId, revision: 1 }, sessionId) as {
        publicUrl: string
        token: string
        revision: number
      }
      expect(shared.revision).toBe(1)
      expect(shared.publicUrl).toBe(`http://127.0.0.1:${port}/share#${SHARE_TOKEN}`)
      expect(shared.token).toBe(SHARE_TOKEN)
      expect(control.shares.get(SHARE_TOKEN)?.snapshotRef).toContain(saved.work.workId)
    } finally {
      await runtime.app.stop()
      activeServers.pop()
    }
  })

  it('creates a share from the immutable Work copy and serves only its assets with an active token', async () => {
    const control = controlServer()
    const controlUrl = await listen(control.server)
    activeServers.push(control.server)
    const runtime = await startRuntime({ controlUrl })
    try {
      const sessionId = 'share-source-session'
      await callTool(runtime.base, 'addGeoJsonLayer', { id: 'share-layer', name: 'Share layer', data: geoJson }, sessionId)
      const saved = await callTool(runtime.base, 'work_save', { title: '公开分享作品', source: 'manual' }, sessionId) as {
        work: { workId: string }
        version: { revision: number; snapshotRef: string; snapshotDigest: string }
      }
      const shareResponse = await fetch(
        runtime.base + '/api/works/' + saved.work.workId + '/share?session=' + encodeURIComponent(sessionId),
        {
          method: 'POST',
          headers: { authorization: 'Bearer ' + SERVICE_TOKEN, 'content-type': 'application/json' },
          body: JSON.stringify({ revision: 1 }),
        },
      )
      expect(shareResponse.status).toBe(201)
      const created = await shareResponse.json() as { publicUrl: string }
      expect(created.publicUrl).toBe(runtime.base + '/share#' + SHARE_TOKEN)
      expect(control.shares.get(SHARE_TOKEN)?.snapshotRef).toBe(saved.version.snapshotRef)

      const sessionResponse = await fetch(runtime.base + '/api/share/session', { headers: { Authorization: 'Bearer ' + SHARE_TOKEN } })
      expect(sessionResponse.status).toBe(200)
      const shareSession = await sessionResponse.json() as {
        share: { title: string; revision: number }
        layers: Array<{ assetId: string; assetPath: string }>
      }
      expect(shareSession.share).toMatchObject({ title: '公开分享作品', revision: 1 })
      expect(shareSession.layers).toHaveLength(1)
      expect(shareSession.layers[0]!.assetPath).toMatch(/^\/api\/share\/assets\/[^/]+\/data\.geojson$/)

      const assetResponse = await fetch(runtime.base + shareSession.layers[0]!.assetPath, { headers: { Authorization: 'Bearer ' + SHARE_TOKEN } })
      expect(assetResponse.status).toBe(200)
      expect(assetResponse.headers.get('content-type')).toContain('application/geo+json')
      expect((await assetResponse.json() as { features: unknown[] }).features).toHaveLength(1)

      const htmlResponse = await fetch(runtime.base + '/share')
      expect(htmlResponse.status).toBe(200)
      const html = await htmlResponse.text()
      expect(html).toContain('location.hash')
      expect(html).not.toContain(SHARE_TOKEN)

      const otherAsset = await fetch(runtime.base + '/api/share/assets/' + encodeURIComponent('not-in-snapshot') + '/data.geojson', {
        headers: { Authorization: 'Bearer ' + SHARE_TOKEN },
      })
      expect(otherAsset.status).toBe(404)

      // A second live session's asset must never be reachable through this share token.
      await callTool(runtime.base, 'addGeoJsonLayer', { id: 'other-layer', data: geoJson }, 'other-session')
      const otherContext = await callTool(runtime.base, 'getMapContext', {}, 'other-session') as { assets: Array<{ assetId: string }> }
      const foreignAsset = await fetch(
        runtime.base + '/api/share/assets/' + encodeURIComponent(otherContext.assets[0]!.assetId) + '/data.geojson',
        { headers: { Authorization: 'Bearer ' + SHARE_TOKEN } },
      )
      expect(foreignAsset.status).toBe(404)
    } finally {
      await runtime.app.stop()
      activeServers.pop()
    }
  })

  it('rejects invalid, revoked and expired share tokens without exposing a snapshot', async () => {
    const control = controlServer()
    const controlUrl = await listen(control.server)
    activeServers.push(control.server)
    const runtime = await startRuntime({ controlUrl })
    try {
      const sessionId = 'share-token-session'
      await callTool(runtime.base, 'addGeoJsonLayer', { id: 'share-token-layer', data: geoJson }, sessionId)
      const saved = await callTool(runtime.base, 'work_save', { title: 'Token check', source: 'manual' }, sessionId) as { work: { workId: string } }
      const shareResponse = await fetch(runtime.base + '/api/works/' + saved.work.workId + '/share?session=' + sessionId, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + SERVICE_TOKEN, 'content-type': 'application/json' },
        body: JSON.stringify({ revision: 1 }),
      })
      expect(shareResponse.status).toBe(201)
      // Each token needs its own record because introspection marks the fixture's status.
      const original = control.shares.get(SHARE_TOKEN)!
      control.shares.set(REVOKED_TOKEN, { ...original, share: { ...original.share, id: '44444444-4444-4444-8444-444444444444' } })
      control.shares.set(EXPIRED_TOKEN, { ...original, share: { ...original.share, id: '55555555-5555-4555-8555-555555555555' } })
      for (const token of [REVOKED_TOKEN, EXPIRED_TOKEN]) {
        const response = await fetch(runtime.base + '/api/share/session', { headers: { Authorization: 'Bearer ' + token } })
        expect(response.status).toBe(410)
        expect(await response.text()).not.toContain('snapshot')
      }
      const missing = await fetch(runtime.base + '/api/share/session', { headers: { Authorization: 'Bearer ' + 'x'.repeat(43) } })
      expect(missing.status).toBe(404)
      const malformed = await fetch(runtime.base + '/api/share/session', { headers: { Authorization: 'Bearer short' } })
      expect(malformed.status).toBe(401)
    } finally {
      await runtime.app.stop()
      activeServers.pop()
    }
  })

  it('exposes the Viewer share action for saved Work revisions', async () => {
    const runtime = await startRuntime()
    try {
      const html = await (await fetch(runtime.base + '/')).text()
      expect(html).toContain('id="shareToggle"')
      expect(html).toContain('id="sharePopover"')
      expect(html).toContain('work_save')
    } finally {
      await runtime.app.stop()
      activeServers.pop()
    }
  })
})
