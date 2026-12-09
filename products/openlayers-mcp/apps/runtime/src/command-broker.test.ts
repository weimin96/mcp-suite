import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { WebSocket } from 'ws'
import type { Server } from 'node:http'
import { MapCommandBroker, ViewerCommandTimeoutError, ViewerUnavailableError } from './command-broker.js'

describe('MapCommandBroker WebSocket protocol', () => {
  let server: Server
  let broker: MapCommandBroker
  let client: WebSocket
  let origin: string

  beforeEach(async () => {
    server = createServer()
    broker = new MapCommandBroker({ timeoutMs: 120 })
    broker.attach(server)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Expected a TCP server address')
    origin = `ws://127.0.0.1:${address.port}`
  })

  afterEach(async () => {
    client?.close()
    await broker.close()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })

  async function connect(sessionId = 'test-session'): Promise<void> {
    client = new WebSocket(`${origin}/viewer?sessionId=${sessionId}`)
    await once(client, 'open')
    client.send(JSON.stringify({
      type: 'ready',
      sessionId,
      engine: 'openlayers',
      protocolVersion: 1,
    }))
    const deadline = Date.now() + 1000
    while (!broker.isConnected(sessionId) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    expect(broker.isConnected(sessionId)).toBe(true)
  }

  it('routes a command to the matching Viewer and resolves its acknowledgement', async () => {
    await connect()
    const received = once(client, 'message').then(([raw]) => JSON.parse(raw.toString()) as {
      type: string
      id: string
      action: string
      params: Record<string, unknown>
    })
    const result = broker.send('test-session', 'set_view', { longitude: 114, latitude: 22 })
    const command = await received

    expect(command).toMatchObject({
      type: 'command',
      action: 'set_view',
      params: { longitude: 114, latitude: 22 },
    })
    client.send(JSON.stringify({
      type: 'result',
      id: command.id,
      result: { success: true, data: { center: [114, 22], zoom: 10 } },
    }))

    await expect(result).resolves.toEqual({ center: [114, 22], zoom: 10 })
  })

  it('fails explicitly when no Viewer is connected or a command times out', async () => {
    await expect(broker.send('missing', 'get_map_state', {})).rejects.toBeInstanceOf(ViewerUnavailableError)
    await connect()
    await expect(broker.send('test-session', 'get_map_state', {})).rejects.toBeInstanceOf(ViewerCommandTimeoutError)
  })

  it('rejects a Viewer handshake for a different session than its URL', async () => {
    client = new WebSocket(`${origin}/viewer?sessionId=expected`)
    await once(client, 'open')
    const closed = once(client, 'close')
    client.send(JSON.stringify({
      type: 'ready',
      sessionId: 'other',
      engine: 'openlayers',
      protocolVersion: 1,
    }))
    await closed
    expect(broker.isConnected('expected')).toBe(false)
    expect(broker.isConnected('other')).toBe(false)
  })

  it('requires a Viewer ticket scoped to the requested session when protected', async () => {
    const secureServer = createServer()
    const secureBroker = new MapCommandBroker({
      timeoutMs: 120,
      requireViewerTicket: true,
      allowedOrigins: ['http://maps.example.test'],
    })
    secureBroker.attach(secureServer)
    secureServer.listen(0, '127.0.0.1')
    await once(secureServer, 'listening')
    const address = secureServer.address()
    if (!address || typeof address === 'string') throw new Error('Expected a TCP server address')
    const ticket = secureBroker.issueViewerTicket('protected-session')
    const protocols = ['openlayers-mcp', `ticket.${ticket}`]
    const secureClient = new WebSocket(
      `ws://127.0.0.1:${address.port}/viewer?sessionId=protected-session`,
      protocols,
      { headers: { Origin: 'http://maps.example.test' } },
    )

    try {
      await once(secureClient, 'open')
      secureClient.send(JSON.stringify({
        type: 'ready',
        sessionId: 'protected-session',
        engine: 'openlayers',
        protocolVersion: 1,
      }))
      const deadline = Date.now() + 1000
      while (!secureBroker.isConnected('protected-session') && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 5))
      }
      expect(secureBroker.isConnected('protected-session')).toBe(true)

      const wrongSession = new WebSocket(
        `ws://127.0.0.1:${address.port}/viewer?sessionId=other-session`,
        protocols,
        { headers: { Origin: 'http://maps.example.test' } },
      )
      const rejectedStatus = await new Promise<number>(resolve => {
        wrongSession.once('unexpected-response', (_request, response) => resolve(response.statusCode))
      })
      expect(rejectedStatus).toBe(401)
    } finally {
      secureClient.close()
      await secureBroker.close()
      await new Promise<void>(resolve => secureServer.close(() => resolve()))
    }
  })
})

