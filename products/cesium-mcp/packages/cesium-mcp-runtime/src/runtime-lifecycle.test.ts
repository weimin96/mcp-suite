import { EventEmitter } from 'node:events'

import { afterEach, describe, expect, it, vi } from 'vitest'
import { RuntimeLifecycle } from './runtime-lifecycle.js'

afterEach(() => vi.useRealTimers())

describe('RuntimeLifecycle', () => {
  it('starts only one cleanup timer and unregisters signals after an idempotent stop', async () => {
    vi.useFakeTimers()
    const signals = new EventEmitter()
    const sessions = { cleanupExpired: vi.fn().mockReturnValueOnce(0).mockReturnValueOnce(2) }
    const flushAndClose = vi.fn().mockResolvedValue(undefined)
    const onCleanup = vi.fn()
    const lifecycle = new RuntimeLifecycle(sessions, { flushAndClose }, {
      cleanupIntervalMs: 50,
      signals,
      onCleanup,
    })
    lifecycle.start()
    lifecycle.start()
    expect(signals.listenerCount('SIGTERM')).toBe(1)
    expect(signals.listenerCount('SIGINT')).toBe(1)
    await vi.advanceTimersByTimeAsync(100)
    expect(sessions.cleanupExpired).toHaveBeenCalledTimes(2)
    expect(onCleanup).toHaveBeenCalledOnce()
    expect(onCleanup).toHaveBeenCalledWith(2)
    await lifecycle.stop()
    await lifecycle.stop()
    await vi.advanceTimersByTimeAsync(150)
    expect(sessions.cleanupExpired).toHaveBeenCalledTimes(2)
    expect(flushAndClose).toHaveBeenCalledTimes(1)
    expect(signals.listenerCount('SIGTERM')).toBe(0)
    expect(signals.listenerCount('SIGINT')).toBe(0)
    lifecycle.start()
    expect(signals.listenerCount('SIGTERM')).toBe(0)
  })

  it('reports per-instance cleanup failures and keeps scheduling', async () => {
    vi.useFakeTimers()
    const signals = new EventEmitter()
    const failure = new Error('storage cleanup failed')
    const sessions = { cleanupExpired: vi.fn().mockImplementationOnce(() => { throw failure }).mockReturnValue(1) }
    const onCleanupError = vi.fn()
    const onCleanup = vi.fn()
    const lifecycle = new RuntimeLifecycle(sessions, { flushAndClose: vi.fn().mockResolvedValue(undefined) }, {
      cleanupIntervalMs: 20, signals, onCleanupError, onCleanup,
    })
    lifecycle.start()
    await vi.advanceTimersByTimeAsync(40)
    expect(onCleanupError).toHaveBeenCalledWith(failure)
    expect(onCleanup).toHaveBeenCalledWith(1)
    await lifecycle.stop()
  })

  it('flushes once on a termination signal and reports success', async () => {
    const signals = new EventEmitter()
    const flushAndClose = vi.fn().mockResolvedValue(undefined)
    const onSignalStopped = vi.fn()
    const lifecycle = new RuntimeLifecycle({ cleanupExpired: () => 0 }, { flushAndClose }, {
      cleanupIntervalMs: 1000, signals, onSignalStopped,
    })
    lifecycle.start()
    signals.emit('SIGTERM')
    await lifecycle.stop()
    await Promise.resolve()
    expect(flushAndClose).toHaveBeenCalledOnce()
    expect(onSignalStopped).toHaveBeenCalledWith('SIGTERM')
    expect(signals.listenerCount('SIGINT')).toBe(0)
  })

  it('reports flush failure on a shutdown signal without unhandled rejection', async () => {
    const signals = new EventEmitter()
    const failure = new Error('disk write failed')
    const flushAndClose = vi.fn().mockRejectedValue(failure)
    const onSignalStopped = vi.fn()
    const lifecycle = new RuntimeLifecycle({ cleanupExpired: () => 0 }, { flushAndClose }, {
      cleanupIntervalMs: 1000, signals, onSignalStopped,
    })
    lifecycle.start()
    signals.emit('SIGINT')
    await expect(lifecycle.stop()).rejects.toThrow('disk write failed')
    await Promise.resolve()
    expect(onSignalStopped).toHaveBeenCalledWith('SIGINT', failure)
  })

  it('rejects invalid cleanup intervals before attaching any signals', () => {
    expect(() => new RuntimeLifecycle({ cleanupExpired: () => 0 }, {
      flushAndClose: async () => {},
    }, { cleanupIntervalMs: 0 })).toThrow('positive safe integer')
  })
})
