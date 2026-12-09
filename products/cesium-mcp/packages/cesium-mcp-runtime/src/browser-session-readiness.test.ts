import { describe, expect, it } from 'vitest'
import { BrowserSessionReadiness } from './browser-session-readiness.js'

describe('browser session readiness', () => {
  it('delays commands until the current viewer restores', async () => {
    const readiness = new BrowserSessionReadiness<object>()
    const client = {}
    readiness.connect('thread', client)
    let received = false
    const command = readiness.waitUntilReady('thread', client, 1000).then(() => { received = true })
    await Promise.resolve()
    expect(received).toBe(false)
    readiness.restored('thread', client)
    await command
    expect(received).toBe(true)
    expect(readiness.phase('thread')).toBe('ready')
  })

  it('rejects waiters on replacement and ignores an old recovery completion', async () => {
    const readiness = new BrowserSessionReadiness<object>()
    const old = {}
    const next = {}
    readiness.connect('thread', old)
    const pending = readiness.waitUntilReady('thread', old, 1000)
    const failure = expect(pending).rejects.toThrow('replaced')
    readiness.connect('thread', next)
    await failure
    readiness.restored('thread', old)
    expect(readiness.phase('thread', next)).toBe('restoring')
    readiness.restored('thread', next)
    await expect(readiness.waitUntilReady('thread', next, 10)).resolves.toBeUndefined()
  })

  it('propagates restoration failure without dispatching waiting commands', async () => {
    const readiness = new BrowserSessionReadiness<object>()
    const client = {}
    readiness.connect('thread', client)
    const waiting = readiness.waitUntilReady('thread', client, 1000)
    const failure = expect(waiting).rejects.toThrow('invalid layer')
    readiness.failed('thread', client, new Error('invalid layer'))
    await failure
    await expect(readiness.waitUntilReady('thread', client, 1000)).rejects.toThrow('invalid layer')
  })

  it('times out a stuck restoration and rejects waiters on disconnect', async () => {
    const readiness = new BrowserSessionReadiness<object>()
    const client = {}
    readiness.connect('thread', client)
    await expect(readiness.waitUntilReady('thread', client, 10)).rejects.toThrow('timed out')
    const pending = readiness.waitUntilReady('thread', client, 1000)
    const failure = expect(pending).rejects.toThrow('disconnected')
    readiness.disconnect('thread', client)
    await failure
    expect(readiness.phase('thread')).toBeUndefined()
  })
})
