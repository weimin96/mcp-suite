import { createServer } from 'node:http'
import { once } from 'node:events'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { MapSessionSnapshot } from '@openlayers-mcp/contracts'
import type { RuntimeHandle } from './server.js'
import { SessionStore } from './session-store.js'
import { scopedSessionId } from '@mcp-suite/map-connection/server'

const SPACE = '11111111-1111-4111-8111-111111111111'
const serviceKey = 'share-adapter-fixture-token'
const publicBase = 'https://share.example.test'

type FakeShare = {
  id: string
  workId: string
  product: 'openlayers'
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
  snapshotRef: string
  snapshotDigest: string
}

const snapshot = (name: string, includeUnsupported = false): MapSessionSnapshot => ({
  version: 1,
  view: {center: [114.05, 22.54], zoom: 10, rotation: 0},
  layers: [
    {
      id: 'plan', name, type: 'geojson', visible: true, style: {color: '#2563eb'},
      data: {type: 'FeatureCollection', features: [{
        type: 'Feature', id: 1, properties: {name}, geometry: {type: 'Point', coordinates: [114.05, 22.54]},
      }]},
    },
    ...(includeUnsupported ? [{
      id: 'ortho', name: '正射影像', type: 'raster' as const, visible: true, sourceId: 'ortho-source', style: {},
      data: {type: 'FeatureCollection' as const, features: []},
    }] : []),
  ],
})

describe('OpenLayers work tools and anonymous share', () => {
  let runtime: RuntimeHandle
  let control: ReturnType<typeof createServer>
  let dir: string, statePath: string, store: SessionStore
  let controlState: {shares: Map<string, FakeShare>; digestOverride?: string; snapshotRefOverride?: string}
  let id = 0
  let runtimeEnv: NodeJS.ProcessEnv

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ol-work-share-'))
    statePath = join(dir, 'map.sqlite')
    controlState = {shares: new Map()}
    control = createServer(async (request, response) => {
      if (request.method !== 'POST' || request.headers.authorization !== 'Bearer ' + serviceKey) {
        response.writeHead(401).end()
        return
      }
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, any>
      if (request.url === '/api/control/v1/authorize') {
        if (body.product === 'openlayers' && body.apiKey === 'mcpctl_work_fixture') {
          response.writeHead(200, {'content-type': 'application/json'})
          response.end(JSON.stringify({spaceId: SPACE, keyId: '44444444-4444-4444-8444-444444444444'}))
        } else response.writeHead(403).end()
        return
      }
      if (request.url === '/api/control/v1/shares') {
        if (body.product !== 'openlayers' || body.spaceId !== SPACE) { response.writeHead(404).end(); return }
        if (!body.snapshotRef?.startsWith(`openlayers:work:${body.work.workId}:`) ||
            body.revision > body.work.headRevision) { response.writeHead(409).end(); return }
        const token = randomBytes(32).toString('base64url')
        const now = new Date().toISOString()
        const share: FakeShare = {
          id: randomUUID(), workId: body.work.workId, product: 'openlayers', spaceId: body.spaceId,
          title: body.title, revision: body.revision, status: 'active', capabilities: body.capabilities,
          createdAt: now, updatedAt: now, expiresAt: null, lastViewedAt: null, viewCount: 0,
          snapshotRef: body.snapshotRef, snapshotDigest: body.snapshotDigest,
        }
        controlState.shares.set(token, share)
        response.writeHead(201, {'content-type': 'application/json'})
        response.end(JSON.stringify({share: stripMeta(share), token, publicUrl: `${body.publicBase}/share#${token}`}))
        return
      }
      if (request.url === '/api/control/v1/shares/introspect') {
        const share = controlState.shares.get(body.token)
        if (!share) { response.writeHead(404).end(); return }
        if (share.status === 'active') {
          share.viewCount++
          share.lastViewedAt = new Date().toISOString()
        }
        response.writeHead(200, {'content-type': 'application/json'})
        response.end(JSON.stringify({
          share: stripMeta(share),
          snapshotRef: share.status === 'active' ? (controlState.snapshotRefOverride ?? share.snapshotRef) : null,
          snapshotDigest: share.status === 'active' ? (controlState.digestOverride ?? share.snapshotDigest) : null,
        }))
        return
      }
      response.writeHead(404).end()
    })
    control.listen(0, '127.0.0.1')
    await once(control, 'listening')
    const address = control.address()
    if (!address || typeof address === 'string') throw new Error('No fake control listener')
    runtimeEnv = {
      OPENLAYERS_HOST: '127.0.0.1', OPENLAYERS_SERVE_VIEWER: 'false',
      OPENLAYERS_VIEWER_ORIGIN: 'http://127.0.0.1:5180',
      OPENLAYERS_SPACE_ID: SPACE,
      OPENLAYERS_SHARE_PUBLIC_ORIGIN: publicBase,
      MCP_CONTROL_URL: 'http://127.0.0.1:' + address.port,
      MCP_CONTROL_ADAPTER_TOKEN: serviceKey,
    }
    runtime = await (await import('./server.js')).startRuntime({port: 0, statePath, env: runtimeEnv})
    store = new SessionStore(statePath)
  })

  afterAll(async () => {
    store?.close()
    await runtime?.close()
    await new Promise<void>(resolve => control.close(() => resolve()))
    await rm(dir, {recursive: true, force: true})
  })

  function stripMeta(share: FakeShare) {
    const {snapshotRef: _ref, snapshotDigest: _digest, ...record} = share
    return record
  }

  async function mcp(sessionId: string, method: string, params: object) {
    const response = await fetch(runtime.origin + '/mcp?sessionId=' + encodeURIComponent(sessionId), {
      method: 'POST',
      headers: {
        accept: 'application/json, text/event-stream', 'content-type': 'application/json',
        'mcp-protocol-version': '2025-11-25',
      },
      body: JSON.stringify({jsonrpc: '2.0', id: ++id, method, params}),
    })
    const text = await response.text()
    expect(response.status, text).toBe(200)
    const record = JSON.parse((text.match(/^data:\s*([^\n]+)/m)?.[1] ?? text).trim())
    expect(record.error).toBeUndefined()
    return record.result as Record<string, any>
  }
  async function tool(sessionId: string, name: string, args: object) {
    return mcp(sessionId, 'tools/call', {name, arguments: args})
  }

  it('saves, lists, reads and reopens immutable work versions through real MCP HTTP', async () => {
    store.commit('session-seed', 0, 'seed', snapshot('第一版'))
    const tools = (await mcp('session-seed', 'tools/list', {})).tools as Array<{name: string; annotations: Record<string, boolean>}>
    for (const name of ['work_list', 'work_get', 'work_save', 'work_open']) {
      expect(tools.find(tool => tool.name === name), name).toMatchObject({name, inputSchema: {type: 'object'}})
    }
    expect(tools.find(tool => tool.name === 'work_save')?.annotations.readOnlyHint).toBe(false)

    const saved = await tool('session-seed', 'work_save', {title: '集成作品'})
    expect(saved.isError).toBeUndefined()
    const workId = saved.structuredContent.work.workId as string
    expect(saved.structuredContent.version).toMatchObject({revision: 1, source: 'ai'})

    store.commit('session-seed', 1, 'edit', snapshot('第二版'))
    const saved2 = await tool('session-seed', 'work_save', {workId})
    expect(saved2.structuredContent.version).toMatchObject({revision: 2, parentRevision: 1})

    const listed = await tool('session-seed', 'work_list', {})
    expect(listed.structuredContent.works).toHaveLength(1)
    expect(listed.structuredContent.works[0].versions.map((version: {revision: number}) => version.revision)).toEqual([1, 2])

    const read = await tool('session-seed', 'work_get', {workId, revision: 1})
    expect(read.structuredContent.versions).toEqual([expect.objectContaining({revision: 1})])

    const opened = await tool('session-seed', 'work_open', {workId, revision: 1})
    const openedSession = opened.structuredContent.sessionId as string
    expect(store.load(openedSession).snapshot).toEqual(snapshot('第一版'))
    store.commit(openedSession, 1, 'continue', snapshot('打开后继续'))
    expect(store.readWorkVersion(workId, 1)?.snapshot).toEqual(snapshot('第一版'))
    expect((await tool('session-seed', 'work_get', {workId})).structuredContent.work.headRevision).toBe(2)
  })

  it('lists saved work metadata after a fresh Runtime reopens the same SQLite file', async () => {
    const restarted = await (await import('./server.js')).startRuntime({port: 0, statePath, env: runtimeEnv})
    try {
      const response = await fetch(restarted.origin + '/mcp?sessionId=session-seed', {
        method: 'POST',
        headers: {accept: 'application/json, text/event-stream', 'content-type': 'application/json', 'mcp-protocol-version': '2025-11-25'},
        body: JSON.stringify({jsonrpc: '2.0', id: ++id, method: 'tools/call', params: {name: 'work_list', arguments: {}}}),
      })
      const text = await response.text()
      const result = JSON.parse((text.match(/^data:\s*([^\n]+)/m)?.[1] ?? text).trim()).result
      expect(result.structuredContent.works.some((item: {work: {title: string}}) => item.work.title === '集成作品')).toBe(true)
    } finally { await restarted.close() }
  })

  it('opens managed work into an externally addressable space-scoped session', async () => {
    const internalSeed = scopedSessionId('openlayers', SPACE, 'managed-alpha')
    store.commit(internalSeed, 0, 'managed-seed', snapshot('托管版本'))
    const managedTool = async (sessionId: string, name: string, args: object) => {
      const response = await fetch(runtime.origin + '/mcp?sessionId=' + encodeURIComponent(sessionId), {
        method: 'POST',
        headers: {
          accept: 'application/json, text/event-stream', 'content-type': 'application/json',
          'mcp-protocol-version': '2025-11-25', authorization: 'Bearer mcpctl_work_fixture',
        },
        body: JSON.stringify({jsonrpc: '2.0', id: ++id, method: 'tools/call', params: {name, arguments: args}}),
      })
      const text = await response.text()
      expect(response.status, text).toBe(200)
      return JSON.parse((text.match(/^data:\s*([^\n]+)/m)?.[1] ?? text).trim()).result as Record<string, any>
    }
    const saved = await managedTool('managed-alpha', 'work_save', {title: '托管作品'})
    const workId = saved.structuredContent.work.workId as string
    expect(saved.structuredContent.work.spaceId).toBe(SPACE)
    const opened = await managedTool('managed-alpha', 'work_open', {workId})
    const externalSession = opened.structuredContent.sessionId as string
    expect(externalSession).toMatch(/^work-/)
    expect(externalSession).not.toContain('ctl-')
    const durable = store.load(scopedSessionId('openlayers', SPACE, externalSession))
    expect(durable.revision).toBe(1)
    expect(durable.snapshot).toEqual(snapshot('托管版本'))
    const status = await managedTool(externalSession, 'get_runtime_status', {})
    expect(status.structuredContent).toMatchObject({revision: 1, durable: true})
  })

  it('creates a share from an exact work revision and serves it anonymously', async () => {
    const detail = store.listWorks(SPACE).find(item => item.work.title === '集成作品')!
    const workId = detail.work.workId
    // Add an unsupported raster layer to revision 3 so the limitation is observable.
    store.commit('session-seed', 2, 'raster', snapshot('第三版', true))
    await tool('session-seed', 'work_save', {workId})
    const savedSnapshot = store.readWorkVersion(workId, 3)!.snapshot

    const created = await fetch(runtime.origin + '/api/share', {
      method: 'POST', headers: {'content-type': 'application/json'},
      body: JSON.stringify({sessionId: 'session-seed', workId, revision: 3}),
    })
    const createdText = await created.text()
    expect(created.status, createdText).toBe(201)
    const body = JSON.parse(createdText) as {token: string; publicUrl: string; share: {revision: number; status: string}}
    expect(body.token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(body.publicUrl).toBe(`${publicBase}/share#${body.token}`)
    expect(body.share).toMatchObject({revision: 3, status: 'active'})

    const shared = await fetch(runtime.origin + '/api/share/session', {
      method: 'POST', headers: {'content-type': 'application/json'},
      body: JSON.stringify({token: body.token}),
    })
    expect(shared.status).toBe(200)
    const payload = await shared.json() as Record<string, any>
    expect(payload.snapshot).toEqual(savedSnapshot)
    expect(payload.title).toBe('集成作品')
    expect(payload.unsupportedLayers).toEqual([{id: 'ortho', name: '正射影像', type: 'raster'}])
    expect(payload).not.toHaveProperty('sessionId')

    // Invalid token and revoked links never reveal content.
    expect((await fetch(runtime.origin + '/api/share/session', {
      method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({token: 'x'.repeat(43)}),
    })).status).toBe(404)
    const share = controlState.shares.get(body.token)!
    share.status = 'revoked'
    expect((await fetch(runtime.origin + '/api/share/session', {
      method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({token: body.token}),
    })).status).toBe(404)
  })

  it('fails closed when the control snapshot reference or digest is tampered', async () => {
    const detail = store.listWorks(SPACE).find(item => item.work.title === '集成作品')!
    const workId = detail.work.workId
    const response = await fetch(runtime.origin + '/api/share', {
      method: 'POST', headers: {'content-type': 'application/json'},
      body: JSON.stringify({sessionId: 'session-seed', workId, revision: 1}),
    })
    const created = await response.json() as {token: string}
    controlState.digestOverride = 'b'.repeat(64)
    try {
      expect((await fetch(runtime.origin + '/api/share/session', {
        method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({token: created.token}),
      })).status).toBe(503)
    } finally { delete controlState.digestOverride }
    controlState.snapshotRefOverride = `openlayers:work:${randomUUID()}:1`
    try {
      expect((await fetch(runtime.origin + '/api/share/session', {
        method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({token: created.token}),
      })).status).toBe(404)
    } finally { delete controlState.snapshotRefOverride }
  })

  it('returns an explicit limitation in transient mode and 503 for standalone sharing', async () => {
    const transient = await (await import('./server.js')).startRuntime({
      port: 0,
      env: {
        OPENLAYERS_HOST: '127.0.0.1', OPENLAYERS_SERVE_VIEWER: 'false', OPENLAYERS_VIEWER_ORIGIN: 'http://127.0.0.1:5180',
      },
    })
    try {
      const response = await fetch(transient.origin + '/mcp?sessionId=default', {
        method: 'POST',
        headers: {accept: 'application/json, text/event-stream', 'content-type': 'application/json', 'mcp-protocol-version': '2025-11-25'},
        body: JSON.stringify({jsonrpc: '2.0', id: ++id, method: 'tools/call', params: {name: 'work_list', arguments: {}}}),
      })
      const text = await response.text()
      const record = JSON.parse((text.match(/^data:\s*([^\n]+)/m)?.[1] ?? text).trim())
      expect(record.result.isError).toBe(true)
      expect(record.result.content[0].text).toContain('SQLite session persistence')
    } finally { await transient.close() }

    const standalone = await (await import('./server.js')).startRuntime({
      port: 0, statePath: join(dir, 'standalone.sqlite'),
      env: {
        OPENLAYERS_HOST: '127.0.0.1', OPENLAYERS_SERVE_VIEWER: 'false', OPENLAYERS_VIEWER_ORIGIN: 'http://127.0.0.1:5180',
        OPENLAYERS_SPACE_ID: SPACE,
      },
    })
    try {
      const local = new SessionStore(join(dir, 'standalone.sqlite'))
      let workId: string
      try {
        local.commit('solo', 0, 'seed', snapshot('独立'))
        workId = local.saveWork({spaceId: SPACE, sessionId: 'solo', title: '独立作品', source: 'manual'}).work.workId
      } finally { local.close() }
      const response = await fetch(standalone.origin + '/api/share', {
        method: 'POST', headers: {'content-type': 'application/json'},
        body: JSON.stringify({sessionId: 'solo', workId, revision: 1}),
      })
      expect(response.status).toBe(503)
    } finally { await standalone.close() }
  })
})
