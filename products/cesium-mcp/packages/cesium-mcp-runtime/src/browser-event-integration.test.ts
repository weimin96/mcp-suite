import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'

import { createRuntimeHttpServer } from './index.js'
import { createNetworkPolicy } from './network-policy.js'
import { MAX_BROWSER_EVENT_BYTES } from './browser-protocol.js'
import { DEFAULT_BROWSER_EVENT_RATE_LIMIT } from './event-rate-limit.js'

const AUTH_TOKEN = 'browser-event-secret'

interface JsonRpcReply {
  id?: string
  result?: {
    accepted?: boolean
    eventId?: string
    duplicate?: boolean
  }
  error?: {
    code?: number
    message?: string
  }
}

describe('browser session event transport', () => {
  const server = createRuntimeHttpServer(createNetworkPolicy({ CESIUM_AUTH_TOKEN: AUTH_TOKEN }))
  const sockets: WebSocket[] = []
  let baseUrl: string

  beforeAll(async () => {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address() as { port: number }
    baseUrl = `http://127.0.0.1:${address.port}`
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

  async function connect(sessionId: string): Promise<WebSocket> {
    const ws = new WebSocket(
      baseUrl.replace('http:', 'ws:') + `/?session=${encodeURIComponent(sessionId)}`,
      ['cesium-mcp', `cesium-token.${Buffer.from(AUTH_TOKEN).toString('base64url')}`],
      { origin: baseUrl },
    )
    sockets.push(ws)
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve())
      ws.once('error', reject)
    })
    return ws
  }

  async function request(ws: WebSocket, message: Record<string, unknown>): Promise<JsonRpcReply> {
    const id = String(message.id)
    const reply = new Promise<JsonRpcReply>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${id}`)), 1000)
      const onMessage = (raw: WebSocket.RawData) => {
        const value = JSON.parse(raw.toString()) as JsonRpcReply
        if (value.id !== id) return
        clearTimeout(timer)
        ws.off('message', onMessage)
        resolve(value)
      }
      ws.on('message', onMessage)
    })
    ws.send(JSON.stringify(message))
    return reply
  }

  async function burstRequests(
    ws: WebSocket,
    messages: Record<string, unknown>[],
  ): Promise<JsonRpcReply[]> {
    const ids = new Set(messages.map(message => String(message.id)))
    const replies: JsonRpcReply[] = []
    return new Promise<JsonRpcReply[]>((resolve, reject) => {
      const timer = setTimeout(() => {
        ws.off('message', onMessage)
        reject(new Error(`Timed out waiting for browser event burst (${replies.length}/${messages.length})`))
      }, 3_000)
      const onMessage = (raw: WebSocket.RawData) => {
        const value = JSON.parse(raw.toString()) as JsonRpcReply
        if (!value.id || !ids.has(value.id)) return
        replies.push(value)
        if (replies.length !== messages.length) return
        clearTimeout(timer)
        ws.off('message', onMessage)
        resolve(replies)
      }
      ws.on('message', onMessage)
      for (const message of messages) ws.send(JSON.stringify(message))
    })
  }

  it('acks a browser event and marks a retry as duplicate', async () => {
    const ws = await connect('event-thread-a')
    const event = {
      jsonrpc: '2.0',
      id: 'browser_req_1',
      method: 'session.event',
      params: {
        eventId: 'phase2-event-1',
        type: 'selection.changed',
        payload: { kind: 'bbox', bbox: [113, 22, 114, 23] },
      },
    }

    expect(await request(ws, event)).toEqual({
      jsonrpc: '2.0',
      id: 'browser_req_1',
      result: {
        accepted: true,
        eventId: 'phase2-event-1',
        duplicate: false,
      },
    })

    expect(await request(ws, { ...event, id: 'browser_req_2' })).toEqual({
      jsonrpc: '2.0',
      id: 'browser_req_2',
      result: {
        accepted: true,
        eventId: 'phase2-event-1',
        duplicate: true,
      },
    })
  })

  it('keeps event deduplication across a browser reconnect', async () => {
    const sessionId = 'event-reconnect-thread'
    const first = await connect(sessionId)
    const event = {
      jsonrpc: '2.0',
      id: 'browser_req_3',
      method: 'session.event',
      params: {
        eventId: 'phase2-reconnect-event',
        type: 'selection.cleared',
        payload: {},
      },
    }

    expect((await request(first, event)).result?.duplicate).toBe(false)
    first.close()
    await new Promise<void>(resolve => first.once('close', () => resolve()))

    const second = await connect(sessionId)
    expect((await request(second, { ...event, id: 'browser_req_4' })).result?.duplicate).toBe(true)
  })

  it('returns an explicit JSON-RPC error for an invalid browser event', async () => {
    const ws = await connect('event-invalid-thread')
    const reply = await request(ws, {
      jsonrpc: '2.0',
      id: 'browser_req_5',
      method: 'session.event',
      params: {
        eventId: '',
        type: 'selection.changed',
        payload: {},
      },
    })

    expect(reply.error?.code).toBe(-32602)
    expect(reply.error?.message).toContain('Invalid session.event')
  })

  it('returns an explicit error for an oversized browser event', async () => {
    const ws = await connect('event-size-thread')
    const reply = await request(ws, {
      jsonrpc: '2.0',
      id: 'browser_req_6',
      method: 'session.event',
      params: {
        eventId: 'phase2-big-event',
        type: 'note.submitted',
        payload: { text: 'x'.repeat(MAX_BROWSER_EVENT_BYTES) },
      },
    })

    expect(reply.error).toEqual({
      code: -32602,
      message: `session.event exceeds ${MAX_BROWSER_EVENT_BYTES} bytes`,
    })
  })

  it('rate-limits a browser event burst without closing the WebSocket', async () => {
    const ws = await connect('event-rate-thread')
    const messages = Array.from({ length: DEFAULT_BROWSER_EVENT_RATE_LIMIT + 5 }, (_, index) => ({
      jsonrpc: '2.0',
      id: `rate_req_${index}`,
      method: 'session.event',
      params: {
        eventId: `rate-event-${index}`,
        type: 'selection.cleared',
        payload: {},
      },
    }))

    const replies = await burstRequests(ws, messages)
    const rateLimited = replies.filter(reply => reply.error?.code === -32029)
    expect(rateLimited).toHaveLength(5)
    expect(rateLimited[0]?.error?.message).toContain('Browser event rate exceeds')
    expect(ws.readyState).toBe(WebSocket.OPEN)

    const metrics = await fetch(baseUrl + '/api/metrics', {
      headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
    })
    expect(metrics.status).toBe(200)
    expect(await metrics.json()).toMatchObject({
      browserEvents: {
        accepted: expect.any(Number),
        rateLimited: expect.any(Number),
      },
    })
  })
})
