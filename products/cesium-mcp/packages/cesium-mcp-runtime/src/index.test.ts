import { describe, it, expect } from 'vitest'
import { z } from 'zod'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocket } from 'ws'
import { createRuntimeApp, createRuntimeHttpServer, isViewerRequest } from './index.js'
import { createNetworkPolicy } from './network-policy.js'

describe('HTTP route matching logic', () => {
  function routeRequest(method: string, url: string) {
    if (method === 'OPTIONS') return 'cors'
    if (method === 'POST' && url === '/api/command') return 'command'
    if (method === 'GET' && url === '/api/status') return 'status'
    return 'not-found'
  }

  it('should route POST /api/command', () => {
    expect(routeRequest('POST', '/api/command')).toBe('command')
  })

  it('should route GET /api/status', () => {
    expect(routeRequest('GET', '/api/status')).toBe('status')
  })

  it('should handle OPTIONS for CORS', () => {
    expect(routeRequest('OPTIONS', '/api/command')).toBe('cors')
  })

  it('should return not-found for unknown routes', () => {
    expect(routeRequest('GET', '/api/unknown')).toBe('not-found')
  })

  it('should serve the viewer when session query parameters are present', () => {
    expect(isViewerRequest('GET', '/?session=e2e-next')).toBe(true)
    expect(isViewerRequest('GET', '/index.html?session=demo')).toBe(true)
    expect(isViewerRequest('GET', '/api/status?session=demo')).toBe(false)
    expect(isViewerRequest('POST', '/?session=demo')).toBe(false)
  })
})

describe('Runtime HTTP server lifecycle', () => {
  it('keeps two Runtime listeners independent even when their Viewer session IDs match', async () => {
    const first = createRuntimeHttpServer(createNetworkPolicy({}))
    const second = createRuntimeHttpServer(createNetworkPolicy({}))
    const sockets: WebSocket[] = []
    const listen = async (server: typeof first) => {
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('Could not resolve test port')
      return 'http://127.0.0.1:' + address.port
    }
    const connect = async (origin: string) => {
      const socket = new WebSocket(origin.replace('http:', 'ws:') + '/?session=shared-name', ['cesium-mcp'])
      sockets.push(socket)
      socket.on('message', raw => {
        const message = JSON.parse(raw.toString())
        if (message.id && message.method) socket.send(JSON.stringify({ id: message.id, result: { success: true } }))
      })
      await new Promise<void>((resolve, reject) => {
        socket.once('open', resolve)
        socket.once('error', reject)
      })
      return socket
    }
    try {
      const [a, b] = await Promise.all([listen(first), listen(second)])
      const source = await connect(a)
      const status = async (origin: string) => (await fetch(origin + '/api/status')).json()
      expect((await status(a)).sessions).toEqual(['shared-name'])
      expect((await status(b)).sessions).toEqual([])
      const other = await connect(b)
      expect((await status(b)).sessions).toEqual(['shared-name'])
      expect(source.readyState).toBe(WebSocket.OPEN)

      const url = '/api/sessions/shared-name/drawings?session=shared-name'
      const created = await fetch(a + url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ requestId: 'isolated-drawing', name: 'first', geometry: { type: 'Point', coordinates: [113, 22] } }),
      })
      expect(created.status).toBe(201)
      const { assetId } = await created.json()
      const asset = '/api/assets/' + assetId + '/data.geojson?session=shared-name'
      expect((await fetch(a + asset)).status).toBe(200)
      expect((await fetch(b + asset)).status).toBe(404)

      const stopped = new Promise<number>(resolve => source.once('close', resolve))
      await new Promise<void>((resolve, reject) => first.close(error => error ? reject(error) : resolve()))
      expect(await stopped).toBe(1001)
      expect(other.readyState).toBe(WebSocket.OPEN)
      expect((await status(b)).sessions).toEqual(['shared-name'])
    } finally {
      for (const socket of sockets) socket.terminate()
      await Promise.all([first, second].map(server =>
        new Promise<void>(resolve => server.close(() => resolve()))))
    }
  })

  it('allows only one embedded Runtime to own a file directory and releases it after flush', async () => {
    const state = await mkdtemp(join(tmpdir(), 'cesium-instance-owner-'))
    const options = { env: { CESIUM_STATE_DIR: state } }
    const first = createRuntimeApp(options)
    try {
      expect(() => createRuntimeApp(options)).toThrow('Another Runtime owns this CESIUM_STATE_DIR')
      await first.stop()
      const replacement = createRuntimeApp(options)
      await replacement.stop()
    } finally {
      await first.stop()
      await rm(state, { recursive: true, force: true })
    }
  })

  it('lets another Runtime bind after a listener fails to open', async () => {
    const blocker = createServer()
    await new Promise<void>(resolve => blocker.listen(0, '127.0.0.1', resolve))
    const address = blocker.address()
    if (!address || typeof address === 'string') throw new Error('Could not resolve test port')

    const first = createRuntimeHttpServer(createNetworkPolicy({}))
    await new Promise<void>(resolve => {
      first.once('error', () => resolve())
      first.listen(address.port, '127.0.0.1')
    })

    const fallback = createRuntimeHttpServer(createNetworkPolicy({}))
    await new Promise<void>(resolve => fallback.listen(0, '127.0.0.1', resolve))
    await new Promise<void>((resolve, reject) => {
      fallback.close(error => error ? reject(error) : resolve())
    })
    await new Promise<void>((resolve, reject) => {
      blocker.close(error => error ? reject(error) : resolve())
    })
  })

  it('enforces the configured WebSocket frame payload ceiling', async () => {
    const server = createRuntimeHttpServer(createNetworkPolicy({}), {
      maxWebSocketPayloadBytes: 64,
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Could not resolve test port')

    const ws = new WebSocket(`ws://127.0.0.1:${address.port}/?session=payload-test`, ['cesium-mcp'])
    await new Promise<void>((resolve, reject) => {
      ws.once('open', resolve)
      ws.once('error', reject)
    })
    const closed = new Promise<number>(resolve => ws.once('close', code => resolve(code)))
    ws.send('x'.repeat(65))
    expect(await closed).toBe(1009)

    await new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve())
    })
  })
})

describe('updateLayerStyle schema constraints (standalone reimplementation)', () => {
  const choroplethStyleSchema = z.object({
    field: z.string().min(1),
    breaks: z.array(z.number()).min(2),
    colors: z.array(z.string()).min(1),
  }).superRefine((value, ctx) => {
    if (value.colors.length !== value.breaks.length - 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['colors'],
        message: 'colors length must equal breaks length minus one',
      })
    }
    for (let i = 1; i < value.breaks.length; i++) {
      if (value.breaks[i]! <= value.breaks[i - 1]!) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['breaks', i],
          message: 'breaks must be strictly ascending',
        })
      }
    }
  })

  const layerStyleSchema = z.object({
    color: z.string().optional(),
    opacity: z.number().min(0).max(1).optional(),
    strokeWidth: z.number().min(0).optional(),
    pointSize: z.number().min(0).optional(),
    randomColor: z.boolean().optional(),
    gradient: z.tuple([z.string(), z.string()]).optional(),
    choropleth: choroplethStyleSchema.optional(),
    category: z.object({
      field: z.string().min(1),
      colors: z.array(z.string()).min(1).optional(),
    }).optional(),
  }).superRefine((value, ctx) => {
    const enabled = [
      value.choropleth !== undefined,
      value.category !== undefined,
      value.randomColor === true,
      value.gradient !== undefined,
    ].filter(Boolean).length
    if (enabled > 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Only one thematic style is allowed',
      })
    }
  })

  const imageryStyleSchema = z.object({
    alpha: z.number().min(0).max(1).optional(),
    brightness: z.number().optional(),
    contrast: z.number().optional(),
    hue: z.number().optional(),
    saturation: z.number().optional(),
    gamma: z.number().optional(),
  }).refine(value => Object.values(value).some(v => v !== undefined))

  const primitiveStyleSchema = z.object({
    color: z.string().optional(),
    opacity: z.number().min(0).max(1).optional(),
    outlineColor: z.string().optional(),
    outlineWidth: z.number().min(0).max(255).optional(),
    pointSize: z.number().min(0).max(255).optional(),
    lineWidth: z.number().min(0).max(255).optional(),
  }).refine(value => Object.values(value).some(v => v !== undefined))

  it('should accept one GeoJSON thematic style', () => {
    expect(layerStyleSchema.safeParse({
      category: { field: 'kind', colors: ['#FF0000'] },
    }).success).toBe(true)
  })

  it('should reject multiple GeoJSON thematic styles', () => {
    expect(layerStyleSchema.safeParse({
      randomColor: true,
      gradient: ['#000000', '#FFFFFF'],
    }).success).toBe(false)
  })

  it('should validate choropleth breaks and color count', () => {
    expect(layerStyleSchema.safeParse({
      choropleth: { field: 'value', breaks: [0, 10, 20], colors: ['#00FF00', '#FF0000'] },
    }).success).toBe(true)
    expect(layerStyleSchema.safeParse({
      choropleth: { field: 'value', breaks: [0, 20, 10], colors: ['#00FF00', '#FF0000'] },
    }).success).toBe(false)
    expect(layerStyleSchema.safeParse({
      choropleth: { field: 'value', breaks: [0, 10, 20], colors: ['#00FF00'] },
    }).success).toBe(false)
  })

  it('should reject empty imagery and primitive style objects', () => {
    expect(imageryStyleSchema.safeParse({}).success).toBe(false)
    expect(primitiveStyleSchema.safeParse({}).success).toBe(false)
  })
})
