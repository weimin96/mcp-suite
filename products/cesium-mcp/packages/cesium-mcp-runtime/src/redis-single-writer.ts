import { randomUUID } from 'node:crypto'
import type { RedisKeyValueStore, RedisWriterLeaseStore } from './redis-client.js'

export class RedisWriterLeaseLostError extends Error {
  constructor(message = 'Redis writer lease was lost: stale Runtime must stop serving mutations') {
    super(message)
    this.name = 'RedisWriterLeaseLostError'
  }
}

export interface RedisSingleWriterOptions {
  /** Redis-side lease timeout. A stalled process loses its write rights. */
  ttlMs?: number
  /** Unique owner per Runtime process; normally generated, injectable for tests. */
  owner?: string
  leaseKey?: string
  onLeaseLost?: (error: Error) => void
}

/**
 * Enforces one active writer at the Redis command boundary. A former owner is
 * unable to mutate session or asset keys after its lease expires, even if its
 * old write queue resumes after a long GC pause or network interruption.
 *
 * This is an exclusive writer lease, not distributed multi-writer support.
 */
export class RedisSingleWriterStore implements RedisKeyValueStore {
  private readonly ttlMs: number
  private readonly owner: string
  private readonly leaseKey: string
  private readonly onLeaseLost?: (error: Error) => void
  private renewTimer?: NodeJS.Timeout
  private starting?: Promise<void>
  private closing?: Promise<void>
  private active = false
  private closed = false

  constructor(
    private readonly backend: RedisWriterLeaseStore,
    options: RedisSingleWriterOptions = {},
  ) {
    this.ttlMs = options.ttlMs ?? 15_000
    if (!Number.isSafeInteger(this.ttlMs) || this.ttlMs < 3_000) {
      throw new Error('Redis writer lease TTL must be an integer >= 3000 ms')
    }
    this.owner = options.owner ?? randomUUID()
    this.leaseKey = options.leaseKey ?? 'coord:writer-lease-v1'
    this.onLeaseLost = options.onLeaseLost
  }

  connect(): Promise<void> {
    if (this.closed) return Promise.reject(new RedisWriterLeaseLostError('Redis writer store has been closed'))
    if (this.active) return Promise.resolve()
    this.starting ??= (async () => {
      await this.backend.connect()
      const granted = await this.backend.acquireWriterLease(this.leaseKey, this.owner, this.ttlMs)
      if (!granted) throw new Error('Redis writer lease is held by another Runtime; refusing to start')
      if (this.closed) {
        await this.backend.releaseWriterLease(this.leaseKey, this.owner)
        throw new RedisWriterLeaseLostError('Redis writer store closed during startup')
      }
      this.active = true
      this.renewTimer = setInterval(() => {
        void this.renew().catch(error => this.lose(error))
      }, Math.max(1000, Math.floor(this.ttlMs / 3)))
      this.renewTimer.unref()
    })().catch(error => {
      this.starting = undefined
      throw error
    })
    return this.starting
  }

  private async renew(): Promise<void> {
    if (!this.active || this.closed) return
    const renewed = await this.backend.renewWriterLease(this.leaseKey, this.owner, this.ttlMs)
    if (!renewed) this.lose(new RedisWriterLeaseLostError())
  }

  private lose(error: unknown): RedisWriterLeaseLostError {
    const lost = error instanceof RedisWriterLeaseLostError
      ? error
      : new RedisWriterLeaseLostError(`Redis writer lease could not be renewed: ${error instanceof Error ? error.message : String(error)}`)
    if (!this.active || this.closed) return lost
    this.active = false
    if (this.renewTimer) clearInterval(this.renewTimer)
    this.renewTimer = undefined
    this.onLeaseLost?.(lost)
    return lost
  }

  private assertActive(): void {
    if (!this.active || this.closed) throw new RedisWriterLeaseLostError()
  }

  private async write(operation: () => Promise<boolean>): Promise<void> {
    await this.connect()
    this.assertActive()
    try {
      if (!(await operation())) throw this.lose(new RedisWriterLeaseLostError())
    } catch (error) {
      // Redis I/O errors are also fail-closed. A lost ACK must never leave the
      // Runtime assuming it still has an exclusive writer lease.
      throw this.lose(error)
    }
  }

  setJson(key: string, value: unknown, ttlSeconds?: number): Promise<void> {
    return this.write(() => this.backend.setJsonWithWriterLease(
      this.leaseKey, this.owner, key, value, ttlSeconds,
    ))
  }

  delete(key: string): Promise<void> {
    return this.write(() => this.backend.deleteWithWriterLease(this.leaseKey, this.owner, key))
  }

  async getJson<T>(key: string): Promise<T | undefined> {
    await this.connect()
    this.assertActive()
    return this.backend.getJson<T>(key)
  }

  async scanJson<T>(prefix: string): Promise<Array<{ key: string; value: T }>> {
    await this.connect()
    this.assertActive()
    return this.backend.scanJson<T>(prefix)
  }

  async ping(): Promise<string> {
    await this.connect()
    this.assertActive()
    return this.backend.ping()
  }

  close(): Promise<void> {
    this.closing ??= (async () => {
      this.closed = true
      if (this.renewTimer) clearInterval(this.renewTimer)
      this.renewTimer = undefined
      try {
        if (this.starting) await this.starting.catch(() => {})
        if (this.active) await this.backend.releaseWriterLease(this.leaseKey, this.owner)
      } finally {
        this.active = false
        await this.backend.close()
      }
    })()
    return this.closing
  }
}
