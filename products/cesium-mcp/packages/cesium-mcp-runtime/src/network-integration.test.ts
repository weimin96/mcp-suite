import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { get } from 'node:http'
import { createRuntimeApp, createRuntimeHttpServer } from './index.js'
import { createNetworkPolicy } from './network-policy.js'

describe('HTTP and WebSocket access control', () => {
  const server = createRuntimeHttpServer(
    createNetworkPolicy({ CESIUM_AUTH_TOKEN: 'test-secret' }),
    { maxJsonBodyBytes: 512, maxMcpBodyBytes: 128, maxCommandBatchSize: 2 },
  )
  let baseUrl: string
  beforeAll(async () => {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address() as { port: number }
    baseUrl = `http://127.0.0.1:${address.port}`
  })
  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  })

  it.each(['/api/command', '/api/relay', '/mcp', '/proxy?url=http://localhost'])('rejects untrusted Origin on %s before dispatch', async path => {
    const response = await fetch(baseUrl + path, {
      method: 'POST', headers: { Origin: 'https://untrusted.example', Authorization: 'Bearer test-secret' }, body: '{}',
    })
    expect(response.status).toBe(403)
    expect(response.headers.has('access-control-allow-origin')).toBe(false)
  })

  it('rejects unauthenticated clients and rebound hosts', async () => {
    expect((await fetch(baseUrl + '/api/status')).status).toBe(401)
    expect((await fetch(baseUrl + '/api/metrics')).status).toBe(401)
    const status = await new Promise<number | undefined>((resolve, reject) => {
      get(baseUrl + '/api/status', { headers: { Host: 'rebound.example', Authorization: 'Bearer test-secret' } }, response => {
        response.resume()
        resolve(response.statusCode)
      }).on('error', reject)
    })
    expect(status).toBe(403)
  })

  it('exposes authenticated bounded metrics and keeps the legacy proxy disabled by default', async () => {
    const metrics = await fetch(baseUrl + '/api/metrics', {
      headers: { Authorization: 'Bearer test-secret' },
    })
    expect(metrics.status).toBe(200)
    expect(metrics.headers.get('cache-control')).toBe('no-store')
    expect(await metrics.json()).toMatchObject({
      sessions: { known: expect.any(Number), connected: expect.any(Number) },
      assets: { count: expect.any(Number), sessions: expect.any(Number), bytes: expect.any(Number) },
      browserEvents: {
        accepted: expect.any(Number),
        rejected: expect.any(Number),
        rateLimited: expect.any(Number),
      },
      commands: {
        total: expect.any(Number),
        succeeded: expect.any(Number),
        failed: expect.any(Number),
        averageLatencyMs: expect.any(Number),
        maxLatencyMs: expect.any(Number),
      },
    })

    const proxy = await fetch(baseUrl + '/proxy?url=https%3A%2F%2Fexample.com%2Fdata.json', {
      headers: { Authorization: 'Bearer test-secret' },
    })
    expect(proxy.status).toBe(403)
    expect(await proxy.json()).toEqual({ error: 'Proxy target origin is not allowlisted' })
  })

  it('allows an authenticated local command and authorized preflight', async () => {
    const response = await fetch(baseUrl + '/api/command', {
      method: 'POST',
      headers: { Origin: 'http://localhost:5173', Authorization: 'Bearer test-secret', 'Content-Type': 'application/json' },
      body: JSON.stringify({ commands: [] }),
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true, accepted: 0, sent: 0, total: 0 })
    expect(response.headers.get('access-control-allow-origin')).toBe('http://localhost:5173')
    const preflight = await fetch(baseUrl + '/mcp', { method: 'OPTIONS', headers: { Origin: 'http://localhost:5173' } })
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get('access-control-allow-headers')).toContain('Authorization')
    expect(preflight.headers.get('access-control-allow-headers')).toContain('X-Cesium-Session-Id')

    const assetPreflight = await fetch(baseUrl + '/api/sessions/test/assets', {
      method: 'OPTIONS',
      headers: { Origin: 'http://localhost:5173' },
    })
    expect(assetPreflight.status).toBe(204)
    expect(assetPreflight.headers.get('access-control-allow-methods')).toContain('DELETE')
    expect(assetPreflight.headers.get('access-control-allow-headers')).toContain('X-Cesium-Session-Id')
  })

  it('redirects direct Viewer requests to the Vite dev origin and allows Vite to fetch the upstream HTML', async () => {
    const app = createRuntimeApp({ env: { CESIUM_VIEWER_DEV_ORIGIN: 'http://127.0.0.1:5174' } })
    const viewer = app.createHttpServer()
    try {
      await new Promise<void>(resolve => viewer.listen(0, '127.0.0.1', resolve))
      const baseUrl = 'http://127.0.0.1:' + (viewer.address() as { port: number }).port
      const redirect = await fetch(baseUrl + '/?session=dev-thread', { redirect: 'manual' })
      expect(redirect.status).toBe(307)
      expect(redirect.headers.get('location')).toBe('http://127.0.0.1:5174/?session=dev-thread')
      expect(redirect.headers.get('cache-control')).toBe('no-store')

      const upstream = await fetch(baseUrl + '/?session=dev-thread', {
        headers: { 'X-Cesium-Viewer-Upstream': '1' },
      })
      expect(upstream.status).toBe(200)
      expect(await upstream.text()).toContain('Cesium MCP')
    } finally {
      await app.stop()
    }
  })

  it.each(['/api/command', '/api/relay'])('rejects oversized JSON bodies on %s', async path => {
    const response = await fetch(baseUrl + path, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-secret',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ payload: 'x'.repeat(1024) }),
    })
    expect(response.status).toBe(413)
    expect(await response.json()).toEqual({
      ok: false,
      error: 'Request body exceeds 512 bytes',
    })
  })

  it('rejects oversized command batches before dispatching them', async () => {
    const response = await fetch(baseUrl + '/api/command', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-secret',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        commands: [
          { action: 'setView', params: {} },
          { action: 'setView', params: {} },
          { action: 'setView', params: {} },
        ],
      }),
    })
    expect(response.status).toBe(413)
    expect(await response.json()).toEqual({
      ok: false,
      error: 'Command batch exceeds 2 entries',
    })
  })

  it('validates HTTP commands before dispatch and rejects unknown actions', async () => {
    const invalidGeocode = await fetch(baseUrl + '/api/relay', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-secret',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ action: 'geocode', params: { address: '' } }),
    })
    expect(invalidGeocode.status).toBe(400)
    expect(await invalidGeocode.json()).toMatchObject({ ok: false })

    const unknown = await fetch(baseUrl + '/api/command', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-secret',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ command: { action: 'doesNotExist', params: {} } }),
    })
    expect(unknown.status).toBe(400)
    expect(await unknown.json()).toEqual({
      ok: false,
      error: 'Unknown Cesium command "doesNotExist"',
    })
  })

  it('rejects oversized MCP JSON before the SDK adapter buffers it', async () => {
    const response = await fetch(baseUrl + '/mcp', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-secret',
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': '2026-07-28',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        padding: 'x'.repeat(256),
      }),
    })
    expect(response.status).toBe(413)
    expect(await response.json()).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: {
        code: -32000,
        message: 'Request body exceeds 128 bytes',
      },
    })
  })

  it('returns a JSON-RPC parse error for malformed MCP JSON', async () => {
    const response = await fetch(baseUrl + '/mcp', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-secret',
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': '2026-07-28',
      },
      body: '{broken',
    })
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'Parse error' },
    })
  })

  it('keeps the viewer public without embedding its connection secret', async () => {
    const html = await (await fetch(baseUrl + '/?session=test')).text()
    expect(html).toContain('连接密钥')
    expect(html).not.toContain('test-secret')
    expect(html).toContain('location.host')
  })

  it('rejects an untrusted WebSocket and accepts an authenticated local one', async () => {
    const url = baseUrl.replace('http:', 'ws:') + '/?session=network-test'
    const rejection = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(url, { origin: 'https://untrusted.example' })
      ws.once('open', () => { ws.close(); reject(new Error('Untrusted WebSocket was accepted')) })
      ws.once('unexpected-response', (_req, res) => { res.resume(); ws.terminate(); resolve(res.statusCode!) })
      ws.on('error', () => {})
    })
    expect(rejection).toBe(403)
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(url, ['cesium-mcp', `cesium-token.${Buffer.from('test-secret').toString('base64url')}`], { origin: baseUrl })
      ws.once('open', () => { expect(ws.protocol).toBe('cesium-mcp'); ws.close() })
      ws.once('close', () => resolve())
      ws.once('error', reject)
    })
  })

  it('rejects an invalid WebSocket session without crashing the Runtime', async () => {
    const invalidUrl = baseUrl.replace('http:', 'ws:') + `/?session=${'x'.repeat(257)}`
    const rejection = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(
        invalidUrl,
        ['cesium-mcp', `cesium-token.${Buffer.from('test-secret').toString('base64url')}`],
        { origin: baseUrl },
      )
      ws.once('open', () => { ws.close(); reject(new Error('Invalid WebSocket session was accepted')) })
      ws.once('unexpected-response', (_req, res) => {
        res.resume()
        ws.terminate()
        resolve(res.statusCode!)
      })
      ws.on('error', () => {})
    })

    expect(rejection).toBe(400)
    expect((await fetch(baseUrl + '/api/status', {
      headers: { Authorization: 'Bearer test-secret' },
    })).status).toBe(200)
  })
})
