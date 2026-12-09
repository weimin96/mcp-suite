import { describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { BrowserCommandGateway } from './browser-command-gateway.js'

function client() {
  const commands: Array<{ id: string; method: string; params: Record<string, unknown> }> = []
  return {
    readyState: WebSocket.OPEN,
    send: vi.fn((raw: string) => { commands.push(JSON.parse(raw)) }),
    close: vi.fn(),
    commands,
  }
}

describe('BrowserCommandGateway', () => {
  it('ignores replies from a different socket and propagates the owner error', async () => {
    const broker = new BrowserCommandGateway({ defaultSessionId: 'default', maxPendingRequests: 2 })
    const owner = client(), stranger = client()
    broker.connect('thread', owner as unknown as WebSocket)
    broker.restored('thread', owner as unknown as WebSocket)
    const pending = broker.request('flyTo', {}, { sessionId: 'thread', timeoutMs: 1000 })
    await Promise.resolve()
    const id = owner.commands[0]!.id
    expect(broker.settle(stranger as unknown as WebSocket, { id, result: 'wrong' })).toBe(false)
    expect(broker.settle(owner as unknown as WebSocket, { id, error: { message: 'Viewer rejected command' } })).toBe(true)
    await expect(pending).rejects.toThrow('Viewer rejected command')
    expect(broker.settle(owner as unknown as WebSocket, { id, result: 'late' })).toBe(false)
  })

  it('gates commands by socket readiness and correlates the response', async () => {
    const broker = new BrowserCommandGateway({ defaultSessionId: 'default', maxPendingRequests: 2 })
    const ws = client()
    broker.connect('thread', ws as unknown as WebSocket)
    const request = broker.request('flyTo', { longitude: 114 }, { sessionId: 'thread', timeoutMs: 1000 })
    await Promise.resolve()
    expect(ws.commands).toHaveLength(0)

    const restore = broker.request('session.restoreState', {}, { sessionId: 'thread', timeoutMs: 1000 })
    await Promise.resolve()
    expect(ws.commands[0]?.method).toBe('session.restoreState')
    expect(broker.settle(ws as unknown as WebSocket, {
      id: ws.commands[0]!.id, result: { success: true },
    })).toBe(true)
    await restore
    broker.restored('thread', ws as unknown as WebSocket)
    const command = await (async () => {
      while (ws.commands.length < 2) await new Promise(resolve => setTimeout(resolve, 0))
      return ws.commands[1]!
    })()
    expect(command).toEqual({
      jsonrpc: '2.0',
      id: command.id,
      method: 'flyTo',
      params: { longitude: 114 },
    })
    expect(broker.settle(ws as unknown as WebSocket, {
      id: command.id, result: { success: true, data: { longitude: 114 } },
    })).toBe(true)
    await expect(request).resolves.toMatchObject({
      sessionId: 'thread', requestId: command.id,
      result: { success: true },
    })
  })

  it('fails old waiters on replacement and never routes old messages into a new session', async () => {
    const broker = new BrowserCommandGateway({ defaultSessionId: 'default', maxPendingRequests: 2 })
    const oldClient = client()
    const newClient = client()
    broker.connect('thread', oldClient as unknown as WebSocket)
    const command = broker.request('flyTo', {}, { sessionId: 'thread', timeoutMs: 1000 })
    const failure = expect(command).rejects.toThrow('replaced')
    broker.connect('thread', newClient as unknown as WebSocket)
    await failure
    expect(oldClient.close).toHaveBeenCalledWith(4001, 'replaced by new connection')
    broker.restored('thread', oldClient as unknown as WebSocket)
    expect(broker.phase('thread')).toBe('restoring')
    expect(broker.settle(oldClient as unknown as WebSocket, { id: 'req_1', result: {} })).toBe(false)
    expect(broker.push('thread', { action: 'setView', params: {} })).toBe(false)
    broker.restored('thread', newClient as unknown as WebSocket)
    expect(broker.push('thread', { action: 'setView', params: {} })).toBe(true)
    expect(newClient.commands[0]?.method).toBe('setView')
  })

  it('bounds commands waiting for a restore without starving the restore request itself', async () => {
    const broker = new BrowserCommandGateway({ defaultSessionId: 'default', maxPendingRequests: 1 })
    const ws = client()
    broker.connect('thread', ws as unknown as WebSocket)
    const waiting = broker.request('flyTo', {}, { sessionId: 'thread', timeoutMs: 1000 })
    await expect(broker.request('getView', {}, { sessionId: 'thread', timeoutMs: 1000 }))
      .rejects.toThrow('Too many pending browser commands')
    const restore = broker.request('session.restoreState', {}, { sessionId: 'thread', timeoutMs: 1000 })
    expect(ws.commands[0]?.method).toBe('session.restoreState')
    broker.settle(ws as unknown as WebSocket, {
      id: ws.commands[0]!.id, result: { success: true },
    })
    await restore
    broker.restored('thread', ws as unknown as WebSocket)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(ws.commands[1]?.method).toBe('flyTo')
    broker.settle(ws as unknown as WebSocket, {
      id: ws.commands[1]!.id, result: { success: true },
    })
    await expect(waiting).resolves.toMatchObject({ result: { success: true } })
  })

  it('bounds pending requests and rejects them on disconnect without cross-session routing', async () => {
    const broker = new BrowserCommandGateway({ defaultSessionId: 'default', maxPendingRequests: 1 })
    const ws = client()
    broker.connect('thread', ws as unknown as WebSocket)
    broker.restored('thread', ws as unknown as WebSocket)
    const first = broker.request('flyTo', {}, { sessionId: 'thread', timeoutMs: 1000 })
    const failure = expect(first).rejects.toThrow('disconnected')
    await expect(broker.request('getView', {}, { sessionId: 'thread', timeoutMs: 1000 }))
      .rejects.toThrow('Too many pending browser commands')
    expect(broker.disconnect('thread', ws as unknown as WebSocket)).toBe(true)
    await failure
    expect(broker.phase('thread')).toBeUndefined()
    await expect(broker.request('flyTo', {}, { sessionId: 'thread', timeoutMs: 1000 }))
      .rejects.toThrow('not connected')
  })
})
