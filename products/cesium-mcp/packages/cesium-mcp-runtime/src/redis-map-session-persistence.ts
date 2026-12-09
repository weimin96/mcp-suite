import { createHash } from 'node:crypto'

import type { MapSessionState } from './map-session.js'
import type { MapSessionPersistence } from './map-session-persistence.js'
import type { RedisKeyValueStore } from './redis-client.js'
import { SessionWriteQueue } from './session-write-queue.js'

export interface RedisMapSessionPersistenceOptions {
  ttlSeconds?: number
  debounceMs?: number
  retryMs?: number
  initialStates?: unknown[]
  beforeSave?: () => Promise<void> | undefined
}

function sessionKey(sessionId: string): string {
  return 'session:' + createHash('sha256').update(sessionId).digest('hex')
}

export class RedisMapSessionPersistence implements MapSessionPersistence {
  private readonly store: RedisKeyValueStore
  private readonly ttlSeconds: number | undefined
  private readonly snapshots = new Map<string, MapSessionState>()
  private readonly writes: SessionWriteQueue

  constructor(
    store: RedisKeyValueStore,
    options: RedisMapSessionPersistenceOptions = {},
  ) {
    this.store = store
    this.ttlSeconds = options.ttlSeconds
    for (const candidate of options.initialStates ?? []) {
      if (
        typeof candidate !== 'object'
        || candidate === null
        || Array.isArray(candidate)
        || typeof (candidate as { sessionId?: unknown }).sessionId !== 'string'
      ) continue
      const state = structuredClone(candidate) as MapSessionState
      this.snapshots.set(state.sessionId, state)
    }
    if (
      this.ttlSeconds !== undefined
      && (!Number.isSafeInteger(this.ttlSeconds) || this.ttlSeconds < 1)
    ) {
      throw new Error('Redis map session ttlSeconds must be a positive integer')
    }
    this.writes = new SessionWriteQueue(async (id, operation) => {
      if (operation.kind === 'save') {
        await options.beforeSave?.()
        await this.store.setJson(sessionKey(id), operation.state, this.ttlSeconds)
      } else await this.store.delete(sessionKey(id))
    }, options)
  }

  loadAll(): unknown[] {
    return [...this.snapshots.values()].map(state => structuredClone(state))
  }

  async loadAllAsync(): Promise<unknown[]> {
    const localFallbacks = new Map(this.snapshots)
    const entries = await this.store.scanJson<MapSessionState>('session:')
    this.snapshots.clear()
    for (const { value } of entries) {
      if (!value || typeof value !== 'object' || typeof value.sessionId !== 'string') {
        continue
      }
      this.snapshots.set(value.sessionId, structuredClone(value))
      this.writes.discard(value.sessionId)
      localFallbacks.delete(value.sessionId)
    }
    if (localFallbacks.size > 0) {
      for (const state of localFallbacks.values()) {
        this.snapshots.set(state.sessionId, structuredClone(state))
      }
      for (const state of localFallbacks.values()) this.writes.save(state)
      await this.writes.flush()
    }
    return this.loadAll()
  }

  save(state: MapSessionState): void {
    const snapshot = structuredClone({
      ...state,
      connected: false,
    })
    this.snapshots.set(state.sessionId, snapshot)
    this.writes.save(snapshot)
  }

  delete(sessionId: string): void {
    this.snapshots.delete(sessionId)
    this.writes.delete(sessionId)
  }

  flush(): Promise<void> { return this.writes.flush() }
}
