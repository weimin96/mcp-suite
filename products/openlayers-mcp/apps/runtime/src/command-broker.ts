import { randomBytes, randomUUID } from 'node:crypto'
import type { IncomingMessage, Server } from 'node:http'
import { WebSocket, WebSocketServer } from 'ws'
import type { RawData } from 'ws'
import type { MapCommandResult, MapToolName, MapViewerStatus } from '@openlayers-mcp/contracts'
import { isValidSessionId } from '@openlayers-mcp/core'
import { isControlSessionId, PendingAcks, VIEWER_REPLACED_CLOSE_CODE } from '@mcp-suite/map-connection/server'

import type { ManagedViewerAccess, ViewerGrant } from '@mcp-suite/map-connection/viewer-access'

interface ViewerConnection {
  socket: WebSocket
  status: MapViewerStatus
}

interface ViewerReadyMessage {
  type: 'ready'
  sessionId: string
  engine: 'openlayers'
  protocolVersion: 1
}

interface ViewerResultMessage {
  type: 'result'
  id: string
  result: MapCommandResult
}

type ViewerMessage = ViewerReadyMessage | ViewerResultMessage | {
  type: 'event'
  event: string
  data?: unknown
}

function decodeMessage(raw: RawData): ViewerMessage {
  const text = typeof raw === 'string'
    ? raw
    : Array.isArray(raw)
      ? Buffer.concat(raw).toString('utf8')
      : raw.toString()
  const parsed: unknown = JSON.parse(text)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new TypeError('Viewer message must be a JSON object')
  }
  const message = parsed as Record<string, unknown>
  if (message.type === 'ready') {
    if (typeof message.sessionId !== 'string' || !isValidSessionId(message.sessionId)) {
      throw new TypeError('Viewer supplied an invalid sessionId')
    }
    if (message.engine !== 'openlayers' || message.protocolVersion !== 1) {
      throw new TypeError('Unsupported Viewer engine or protocol version')
    }
    return message as unknown as ViewerReadyMessage
  }
  if (message.type === 'result') {
    if (typeof message.id !== 'string' || !message.result || typeof message.result !== 'object') {
      throw new TypeError('Invalid Viewer command result')
    }
    return message as unknown as ViewerResultMessage
  }
  if (message.type === 'event' && typeof message.event === 'string') {
    return message as unknown as ViewerMessage
  }
  throw new TypeError('Unknown Viewer message type')
}

export class ViewerUnavailableError extends Error {}
export class ViewerCommandTimeoutError extends Error {}

export class MapCommandBroker {
  private readonly websocketServer = new WebSocketServer({ noServer: true, maxPayload: 34 * 1024 * 1024 })
  private readonly viewers = new Map<string, ViewerConnection>()
  private readonly pending = new PendingAcks<WebSocket, unknown>(512)
  private readonly managedAccess: ManagedViewerAccess | undefined
  private readonly timeoutMs: number
  private readonly requireViewerTicket: boolean
  private readonly allowedOrigins: Set<string> | undefined
  private readonly tickets = new Map<string, { sessionId: string; expiresAt: number }>()

  constructor(options: {
    managedAccess?: ManagedViewerAccess | undefined
    timeoutMs?: number
    requireViewerTicket?: boolean
    allowedOrigins?: string[]
  } = {}) {
    this.managedAccess = options.managedAccess
    this.timeoutMs = options.timeoutMs ?? 10_000
    this.requireViewerTicket = options.requireViewerTicket ?? false
    this.allowedOrigins = options.allowedOrigins ? new Set(options.allowedOrigins) : undefined
    this.websocketServer.on('connection', (socket, request) => this.handleConnection(socket, request))
  }

  requiresTicket(sessionId: string): boolean {
    return this.requireViewerTicket || isControlSessionId(sessionId)
  }

  issueViewerTicket(sessionId: string, ttlMs = 8 * 60 * 60 * 1000, grant?: ViewerGrant): string {
    if (!isValidSessionId(sessionId)) throw new TypeError('Invalid sessionId for Viewer ticket')
    if (isControlSessionId(sessionId)) {
      if (!this.managedAccess || !grant) throw new Error('Missing managed Viewer authorization')
      return this.managedAccess.issue(sessionId, grant)
    }
    if (!Number.isInteger(ttlMs) || ttlMs < 1_000 || ttlMs > 24 * 60 * 60 * 1000) {
      throw new RangeError('Viewer ticket lifetime must be between 1000ms and 24 hours')
    }
    const now = Date.now()
    for (const [ticket, record] of this.tickets) {
      if (record.expiresAt <= now) this.tickets.delete(ticket)
    }
    if (this.tickets.size >= 1024) throw new Error('Viewer ticket capacity reached')
    const ticket = randomBytes(24).toString('base64url')
    this.tickets.set(ticket, { sessionId, expiresAt: now + ttlMs })
    return ticket
  }

  attach(server: Server): void {
    server.on('upgrade', (request, socket, head) => {
      const deny = (status: number) => { if (!socket.destroyed) socket.end(`HTTP/1.1 ${status} Rejected\r\nConnection: close\r\n\r\n`) }
      const url = new URL(request.url ?? '/', 'http://localhost')
      if (url.pathname !== '/viewer') {
        socket.destroy()
        return
      }
      const sessionId = url.searchParams.get('sessionId') ?? 'default'
      if (!isValidSessionId(sessionId)) {
        socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
        socket.destroy()
        return
      }
      // A pending introspection may outlive the TCP handshake/client.
      void this.isAuthorizedUpgrade(request, sessionId).then(allowed => {
        if (socket.destroyed) return
        if (!allowed) return deny(401)
        this.websocketServer.handleUpgrade(request, socket, head, websocket => {
          this.websocketServer.emit('connection', websocket, request)
        })
      }).catch(() => deny(503))
    })
  }

  async send(
    sessionId: string,
    action: MapToolName,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    const viewer = this.viewers.get(sessionId)
    if (!viewer || viewer.socket.readyState !== WebSocket.OPEN) {
      throw new ViewerUnavailableError(`Map Viewer is not connected for session "${sessionId}"`)
    }
    if (this.pending.size >= 512) throw new Error('Map command queue is full (512 pending commands)')

    const id = randomUUID()
    return this.pending.request(id, viewer.socket, this.timeoutMs,
      () => viewer.socket.send(JSON.stringify({ type: 'command', id, action, params })),
      () => new ViewerCommandTimeoutError(`Map command "${action}" timed out after ${this.timeoutMs}ms`))
  }

  getViewerStatuses(): MapViewerStatus[] {
    return [...this.viewers.values()].map(({ status }) => ({ ...status }))
  }

  getConnectionCounts(): { viewerConnected: number; viewerReady: number } {
    const open = (socket: WebSocket) => socket.readyState === WebSocket.OPEN
    return {
      viewerConnected: [...this.websocketServer.clients].filter(open).length,
      viewerReady: [...this.viewers.values()].filter(viewer => open(viewer.socket)).length,
    }
  }

  isConnected(sessionId: string): boolean {
    const viewer = this.viewers.get(sessionId)
    return Boolean(viewer && viewer.socket.readyState === WebSocket.OPEN)
  }

  close(): Promise<void> {
    this.pending.clear(new ViewerUnavailableError('Runtime is shutting down'))
    this.managedAccess?.close()
    this.tickets.clear()
    for (const socket of this.websocketServer.clients) socket.close(1001, 'Runtime shutting down')
    this.viewers.clear()
    return new Promise(resolve => this.websocketServer.close(() => resolve()))
  }

  private viewerTicket(request: IncomingMessage): string | undefined {
    const offered = request.headers['sec-websocket-protocol']
    const protocols = Array.isArray(offered) ? offered.join(',') : offered ?? ''
    return protocols.split(',').map(value => value.trim())
      .find(value => value.startsWith('ticket.'))?.slice('ticket.'.length)
  }

  private async isAuthorizedUpgrade(request: IncomingMessage, sessionId: string): Promise<boolean> {
    const origin = request.headers.origin
    if (this.allowedOrigins && (!origin || !this.allowedOrigins.has(origin))) return false
    const ticket = this.viewerTicket(request)
    if (isControlSessionId(sessionId)) return await this.managedAccess?.allows(sessionId, ticket) ?? false
    if (!ticket) return !this.requireViewerTicket
    const record = this.tickets.get(ticket)
    return Boolean(record && record.sessionId === sessionId && record.expiresAt > Date.now())
  }

  private handleConnection(socket: WebSocket, request: IncomingMessage): void {
    const url = new URL(request.url ?? '/', 'http://localhost')
    const expectedSessionId = url.searchParams.get('sessionId') ?? 'default'
    if (isControlSessionId(expectedSessionId)) {
      if (!this.managedAccess) { socket.close(1008, 'Managed access unavailable'); return }
      socket.once('close', this.managedAccess.watch(expectedSessionId, this.viewerTicket(request),
        () => socket.close(1008, 'Viewer authorization ended')))
    }
    let sessionId: string | undefined
    socket.on('message', raw => {
      if (socket.readyState !== WebSocket.OPEN) return
      try {
        const message = decodeMessage(raw)
        if (message.type === 'ready') {
          if (message.sessionId !== expectedSessionId) throw new Error('Viewer sessionId does not match its connection URL')
          if (sessionId && sessionId !== message.sessionId) throw new Error('Viewer session cannot change after connection')
          // A connection may complete its ready handshake after a newer ticket
          // already took over, even if its own HTTP upgrade was authorized.
          if (isControlSessionId(expectedSessionId) && !this.managedAccess?.admit(expectedSessionId, this.viewerTicket(request))) {
            socket.close(1008, 'Viewer ticket is no longer current')
            return
          }
          sessionId = message.sessionId
          const previous = this.viewers.get(sessionId)
          if (previous && previous.socket !== socket) {
            this.pending.rejectClient(previous.socket, new ViewerUnavailableError('Viewer connection was replaced'))
            previous.socket.close(VIEWER_REPLACED_CLOSE_CODE, 'Viewer connection replaced')
          }
          this.viewers.set(sessionId, {
            socket,
            status: {
              sessionId,
              connected: true,
              engine: 'openlayers',
              protocolVersion: 1,
              connectedAt: new Date().toISOString(),
            },
          })
          return
        }

        if (message.type === 'result') {
          this.pending.settle(message.id, socket, message.result.success
            ? { ok: true, value: message.result.data }
            : { ok: false, error: new Error(message.result.error || 'Map command failed') })
          return
        }

        if (message.type === 'event') {
          if (message.event === 'map:ready' && !sessionId) {
            throw new Error('Viewer must complete its ready handshake before sending events')
          }
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        socket.close(1008, reason.slice(0, 120))
      }
    })

    socket.on('close', () => {
      if (sessionId && this.viewers.get(sessionId)?.socket === socket) this.viewers.delete(sessionId)
      this.pending.rejectClient(socket, new ViewerUnavailableError('Map Viewer disconnected'))
    })
    socket.on('error', () => {
      this.pending.rejectClient(socket, new ViewerUnavailableError('Map Viewer socket failed'))
    })

  }

}

