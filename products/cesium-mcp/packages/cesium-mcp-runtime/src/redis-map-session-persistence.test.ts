import { describe, expect, it, vi } from 'vitest'

import { MapSessionManager, type MapSessionState } from './map-session.js'
import { RedisMapSessionPersistence } from './redis-map-session-persistence.js'
import type { RedisKeyValueStore } from './redis-client.js'

class FakeRedisStore implements RedisKeyValueStore {
  readonly values = new Map<string, unknown>()
  readonly setJson = vi.fn(async (
    key: string,
    value: unknown,
    _ttlSeconds?: number,
  ) => {
    this.values.set(key, structuredClone(value))
  })
  readonly delete = vi.fn(async (key: string) => {
    this.values.delete(key)
  })

  async connect(): Promise<void> {}
  async close(): Promise<void> {}
  async ping(): Promise<string> { return 'PONG' }

  async getJson<T>(key: string): Promise<T | undefined> {
    const value = this.values.get(key)
    return value === undefined ? undefined : structuredClone(value) as T
  }

  async scanJson<T>(prefix: string): Promise<Array<{ key: string; value: T }>> {
    return [...this.values.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, value]) => ({
        key,
        value: structuredClone(value) as T,
      }))
  }
}

function persistedState(sessionId: string): MapSessionState {
  return {
    sessionId,
    revision: 1,
    connected: true,
    notes: [],
    assets: [],
    layers: [{ id: 'population', visible: true }],
    recentEvents: [],
    createdAt: new Date(1_000).toISOString(),
    updatedAt: new Date(2_000).toISOString(),
  }
}

describe('RedisMapSessionPersistence', () => {
  it('hydrates remote snapshots before serving sessions', async () => {
    const store = new FakeRedisStore()
    store.values.set('session:remote', persistedState('thread-a'))
    const persistence = new RedisMapSessionPersistence(store, {
      ttlSeconds: 3_600,
    })
    const sessions = new MapSessionManager({
      persistence,
      now: () => 3_000,
    })

    expect(sessions.get('thread-a')).toBeUndefined()
    await sessions.hydratePersistence()

    expect(sessions.get('thread-a')).toMatchObject({
      sessionId: 'thread-a',
      connected: false,
      layers: [{ id: 'population', visible: true }],
    })
  })

  it('coalesces writes, forces connected=false, and applies the configured TTL', async () => {
    const store = new FakeRedisStore()
    const persistence = new RedisMapSessionPersistence(store, {
      ttlSeconds: 7_200,
      debounceMs: 1_000,
    })
    const sessions = new MapSessionManager({
      persistence,
      now: () => 4_000,
    })

    sessions.setConnected('thread-a', true)
    sessions.upsertLayer('thread-a', {
      id: 'population',
      visible: true,
    })
    await sessions.flushPersistence()

    expect(store.setJson).toHaveBeenCalledTimes(1)
    expect(store.setJson.mock.calls[0]?.[2]).toBe(7_200)
    expect(store.setJson.mock.calls[0]?.[1]).toMatchObject({
      sessionId: 'thread-a',
      connected: false,
      layers: [{ id: 'population', visible: true }],
    })
  })

  it('deletes the remote snapshot when the session expires', async () => {
    const store = new FakeRedisStore()
    let now = 0
    const persistence = new RedisMapSessionPersistence(store, {
      debounceMs: 1_000,
    })
    const sessions = new MapSessionManager({
      persistence,
      now: () => now,
      ttlMs: 1_000,
    })
    sessions.getOrCreate('thread-a')
    await sessions.flushPersistence()
    expect(store.values.size).toBe(1)

    now = 2_000
    expect(sessions.cleanupExpired()).toBe(1)
    await sessions.flushPersistence()
    expect(store.values.size).toBe(0)
    expect(store.delete).toHaveBeenCalledTimes(1)
  })

  it('migrates legacy local snapshots into Redis without overwriting an existing remote session', async () => {
    const store = new FakeRedisStore()
    store.values.set('session:remote', {
      ...persistedState('thread-remote'),
      layers: [{ id: 'remote-layer', visible: true }],
    })
    const persistence = new RedisMapSessionPersistence(store, {
      ttlSeconds: 7_200,
      initialStates: [
        {
          ...persistedState('thread-local'),
          layers: [{ id: 'local-layer', visible: true }],
        },
        {
          ...persistedState('thread-remote'),
          layers: [{ id: 'stale-local-layer', visible: true }],
        },
      ],
    })
    const sessions = new MapSessionManager({
      persistence,
      now: () => 3_000,
    })

    await sessions.hydratePersistence()

    expect(sessions.get('thread-local')?.layers).toEqual([
      expect.objectContaining({ id: 'local-layer' }),
    ])
    expect(sessions.get('thread-remote')?.layers).toEqual([
      expect.objectContaining({ id: 'remote-layer' }),
    ])
    const migratedCall = store.setJson.mock.calls.find(
      call => (call[1] as { sessionId?: string }).sessionId === 'thread-local',
    )
    expect(migratedCall).toBeDefined()
    expect(
      store.setJson.mock.calls.some(
        call => (call[1] as { sessionId?: string }).sessionId === 'thread-remote',
      ),
    ).toBe(false)
  })
})
