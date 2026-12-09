import { describe, expect, it, vi } from 'vitest'
import { SessionWriteQueue } from './session-write-queue.js'
import type { MapSessionState } from './map-session.js'

function state(revision: number): MapSessionState {
  return { sessionId: 'thread', revision, connected: true, notes: [], assets: [], layers: [], recentEvents: [], createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() }
}

describe('SessionWriteQueue', () => {
  it('shares in-flight failure and never replays a failed older save over a newer save', async () => {
    let reject!: (error: Error) => void
    let started!: () => void
    const entered = new Promise<void>(resolve => { started = resolve })
    const revisions: number[] = []
    const write = vi.fn(async (_id, op) => {
      if (op.kind !== 'save') throw new Error('unexpected delete')
      if (op.state.revision === 1) {
        started()
        await new Promise<void>((_, fail) => { reject = fail })
      }
      revisions.push(op.state.revision)
      expect(op.state.connected).toBe(false)
    })
    const queue = new SessionWriteQueue(write, { debounceMs: 10000, retryMs: 10000 })
    queue.save(state(1))
    const first = queue.flush()
    await entered
    queue.save(state(2))
    const second = queue.flush()
    expect(second).toBe(first)
    const failures = Promise.all([expect(first).rejects.toThrow('offline'), expect(second).rejects.toThrow('offline')])
    reject(new Error('offline'))
    await failures
    await queue.flush()
    expect(revisions).toEqual([2])
  })

  it('does not resurrect a deleted session after a failed in-flight save', async () => {
    let reject!: (error: Error) => void
    let started!: () => void
    const entered = new Promise<void>(resolve => { started = resolve })
    const write = vi.fn(async (_id, op) => {
      if (op.kind === 'save') {
        started()
        await new Promise<void>((_, fail) => { reject = fail })
      }
    })
    const queue = new SessionWriteQueue(write, { debounceMs: 10000, retryMs: 10000 })
    queue.save(state(1))
    const flush = queue.flush()
    await entered
    queue.delete('thread')
    const failure = expect(flush).rejects.toThrow('offline')
    reject(new Error('offline'))
    await failure
    await queue.flush()
    expect(write.mock.calls.map(([, op]) => op.kind)).toEqual(['save', 'delete'])
  })
})
