import { PendingAcks, VIEWER_REPLACED_CLOSE_CODE } from '@mcp-suite/map-connection/server'
import { WebSocket } from 'ws'

import {
  assertPendingRequestCapacity,
  ownsBrowserSession,
  resolveBrowserTarget,
  type BrowserResponse,
} from './browser-session-router.js'
import { BrowserSessionReadiness, type BrowserPhase } from './browser-session-readiness.js'

export class BrowserCommandNotDispatchedError extends Error {}

interface BrowserCommandGatewayOptions {
  defaultSessionId: string
  maxPendingRequests: number
}

interface DispatchOptions {
  sessionId?: string
  timeoutMs: number
  onDispatch?: (sessionId: string, requestId: string) => void
}

interface BrowserCommandOutcome {
  result: unknown
  sessionId: string
  requestId: string
}

/** Owns socket identity, request correlation, pending timeouts, and restoration readiness. */
export class BrowserCommandGateway {
  readonly clients = new Map<string, WebSocket>()
  private readonly readiness = new BrowserSessionReadiness<WebSocket>()
  private readonly pending: PendingAcks<WebSocket, unknown>
  private nextRequestId = 0
  private activeExternalRequests = 0

  constructor(private readonly options: BrowserCommandGatewayOptions) {
    this.pending = new PendingAcks(options.maxPendingRequests)
  }

  owns(sessionId: string, client: WebSocket): boolean {
    return ownsBrowserSession(this.clients, sessionId, client)
  }

  phase(sessionId: string): BrowserPhase | undefined {
    const client = this.clients.get(sessionId)
    return client && this.readiness.phase(sessionId, client)
  }

  connect(sessionId: string, client: WebSocket): void {
    const previous = this.clients.get(sessionId)
    if (previous && previous !== client) {
      this.readiness.disconnect(sessionId, previous)
      this.pending.rejectClient(
        previous,
        new Error(`Browser session replaced: ${sessionId}`),
      )
      if (previous.readyState === WebSocket.OPEN) previous.close(VIEWER_REPLACED_CLOSE_CODE, 'replaced by new connection')
    }
    this.clients.set(sessionId, client)
    this.readiness.connect(sessionId, client)
  }

  disconnect(sessionId: string, client: WebSocket): boolean {
    const owned = this.owns(sessionId, client)
    this.readiness.disconnect(sessionId, client)
    if (owned) this.clients.delete(sessionId)
    this.pending.rejectClient(
      client,
      new Error(`Browser session disconnected: ${sessionId}`),
    )
    return owned
  }

  restored(sessionId: string, client: WebSocket): void {
    this.readiness.restored(sessionId, client)
  }

  restoreFailed(sessionId: string, client: WebSocket, error: Error): void {
    this.readiness.failed(sessionId, client, error)
  }

  settle(client: WebSocket, message: BrowserResponse): boolean {
    if (!message.id) return false
    const error = message.error
    if (error) return this.pending.settle(message.id, client, { ok: false, error: new Error(
      typeof error === 'object' && 'message' in error ? String(error.message) : JSON.stringify(error),
    ) })
    return this.pending.settle(message.id, client, { ok: true, value: message.result })
  }

  async request(
    action: string,
    params: Record<string, unknown>,
    { sessionId, timeoutMs, onDispatch }: DispatchOptions,
  ): Promise<BrowserCommandOutcome> {
    const recovery = action === 'session.restoreState'
    // Count waiting commands as well as already dispatched requests. Otherwise
    // a restoring browser could accumulate an unbounded number of awaiters.
    if (!recovery) {
      this.assertExternalCapacity()
      this.activeExternalRequests++
    }
    try {
      const target = resolveBrowserTarget(
        this.clients,
        sessionId,
        this.options.defaultSessionId,
        WebSocket.OPEN,
      )
      const client = target.client
      if (!client) {
        const message = sessionId
          ? `Browser session is not connected: ${sessionId}`
          : 'No browser connection. Open a CesiumJS page and connect its WebSocket bridge.'
        throw new BrowserCommandNotDispatchedError(message)
      }

      const targetSessionId = target.sessionId!
      if (action !== 'session.restoreState') {
        await this.readiness.waitUntilReady(targetSessionId, client, timeoutMs)
      }
      if (!this.owns(targetSessionId, client) || client.readyState !== WebSocket.OPEN) {
        throw new BrowserCommandNotDispatchedError(`Browser session replaced: ${targetSessionId}`)
      }
      this.assertPendingCapacity()

      const requestId = 'req_' + ++this.nextRequestId
      const result = await this.pending.request(requestId, client, timeoutMs, () => {
        try {
          onDispatch?.(targetSessionId, requestId)
          client.send(JSON.stringify({ jsonrpc: '2.0', id: requestId, method: action, params }))
        } catch (error) {
          throw new BrowserCommandNotDispatchedError(error instanceof Error ? error.message : String(error))
        }
      }, () => new Error('浏览器响应超时（' + timeoutMs + 'ms）'))
      return { result, sessionId: targetSessionId, requestId }
    } finally {
      if (!recovery) this.activeExternalRequests--
    }
  }

  push(sessionId: string | undefined, command: { action: string; params: Record<string, unknown> }): boolean {
    const target = resolveBrowserTarget(
      this.clients,
      sessionId,
      this.options.defaultSessionId,
      WebSocket.OPEN,
    )
    if (!target.client || !target.sessionId || this.phase(target.sessionId) !== 'ready') return false
    target.client.send(JSON.stringify({
      jsonrpc: '2.0',
      id: `push_${++this.nextRequestId}:${command.action}`,
      method: command.action,
      params: command.params,
    }))
    return true
  }

  private assertExternalCapacity(): void {
    this.assertCapacity(this.activeExternalRequests)
  }

  private assertPendingCapacity(): void {
    this.assertCapacity(this.pending.size)
  }

  private assertCapacity(current: number): void {
    try {
      assertPendingRequestCapacity(current, this.options.maxPendingRequests)
    } catch (error) {
      throw new BrowserCommandNotDispatchedError(
        error instanceof Error ? error.message : String(error),
      )
    }
  }
}
