import { afterEach, describe, expect, it, vi } from 'vitest'

import type { RedisWriterLeaseStore } from './redis-client.js'
import { RedisSingleWriterStore, RedisWriterLeaseLostError } from './redis-single-writer.js'

class FakeRedisWithAtomicLease implements RedisWriterLeaseStore {
  readonly values = new Map<string, unknown>()
  private leases = new Map<string, { owner: string; until: number }>()
  readonly connect = vi.fn(async () => {})
  readonly close = vi.fn(async () => {})
  readonly renewWriterLease = vi.fn(async (key: string, owner: string, ttlMs: number) => {
    if (this.leaseOwner(key) !== owner) return false
    this.leases.set(key, { owner, until: Date.now() + ttlMs })
    return true
  })
  async ping() { return 'PONG' }
  private leaseOwner(key: string): string | undefined {
    const entry = this.leases.get(key)
    if (!entry) return undefined
    if (entry.until <= Date.now()) {
      this.leases.delete(key)
      return undefined
    }
    return entry.owner
  }
  async acquireWriterLease(key: string, owner: string, ttlMs: number): Promise<boolean> {
    if (this.leaseOwner(key)) return false
    this.leases.set(key, { owner, until: Date.now() + ttlMs })
    return true
  }
  async releaseWriterLease(key: string, owner: string): Promise<void> {
    if (this.leaseOwner(key) === owner) this.leases.delete(key)
  }
  async setJsonWithWriterLease(
    leaseKey: string, owner: string, key: string, value: unknown,
  ): Promise<boolean> {
    if (this.leaseOwner(leaseKey) !== owner) return false
    this.values.set(key, structuredClone(value))
    return true
  }
  async deleteWithWriterLease(leaseKey: string, owner: string, key: string): Promise<boolean> {
    if (this.leaseOwner(leaseKey) !== owner) return false
    this.values.delete(key)
    return true
  }
  async getJson<T>(key: string): Promise<T | undefined> {
    const value = this.values.get(key)
    return value === undefined ? undefined : structuredClone(value) as T
  }
  async setJson(key: string, value: unknown): Promise<void> {
    this.values.set(key, structuredClone(value))
  }
  async delete(key: string): Promise<void> { this.values.delete(key) }
  async scanJson<T>(prefix: string): Promise<Array<{ key: string; value: T }>> {
    return [...this.values.entries()].filter(([key]) => key.startsWith(prefix))
      .map(([key, value]) => ({ key, value: structuredClone(value) as T }))
  }
  /** Simulate Redis lease expiration while a process is stalled or partitioned. */
  expire(key = 'coord:writer-lease-v1') { this.leases.delete(key) }
}

afterEach(() => vi.useRealTimers())

describe('RedisSingleWriterStore', () => {
  it('allows only one active writer and hands ownership over after clean shutdown', async () => {
    const redis = new FakeRedisWithAtomicLease()
    const first = new RedisSingleWriterStore(redis, { owner: 'owner-a' })
    const competing = new RedisSingleWriterStore(redis, { owner: 'owner-b' })
    await first.connect()
    await first.setJson('session:1', { revision: 1 }, 60)
    await expect(competing.connect()).rejects.toThrow('held by another Runtime')
    expect(redis.values.get('session:1')).toEqual({ revision: 1 })
    await first.close()
    await competing.connect()
    await competing.setJson('session:1', { revision: 2 })
    expect(redis.values.get('session:1')).toEqual({ revision: 2 })
    await expect(first.setJson('session:1', { revision: -1 })).rejects.toBeInstanceOf(RedisWriterLeaseLostError)
    expect(redis.values.get('session:1')).toEqual({ revision: 2 })
    await competing.close()
  })

  it('fences stale writes and deletes after the lease expires and a second writer takes over', async () => {
    const redis = new FakeRedisWithAtomicLease()
    const onLeaseLost = vi.fn()
    const oldRuntime = new RedisSingleWriterStore(redis, { owner: 'old', onLeaseLost })
    const newRuntime = new RedisSingleWriterStore(redis, { owner: 'new' })
    await oldRuntime.connect()
    await oldRuntime.setJson('session:foo', { revision: 1 })
    redis.expire()
    await newRuntime.connect()
    await newRuntime.setJson('session:foo', { revision: 8 })

    await expect(oldRuntime.setJson('session:foo', { revision: 2 }))
      .rejects.toBeInstanceOf(RedisWriterLeaseLostError)
    await expect(oldRuntime.delete('session:foo'))
      .rejects.toBeInstanceOf(RedisWriterLeaseLostError)
    expect(redis.values.get('session:foo')).toEqual({ revision: 8 })
    expect(onLeaseLost).toHaveBeenCalledOnce()
    await oldRuntime.close()
    await newRuntime.close()
  })

  it('renews the current lease and fails closed when renewal is rejected', async () => {
    vi.useFakeTimers()
    const redis = new FakeRedisWithAtomicLease()
    const onLeaseLost = vi.fn()
    const runtime = new RedisSingleWriterStore(redis, {
      owner: 'worker-1', ttlMs: 3_000, onLeaseLost,
    })
    await runtime.connect()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(redis.renewWriterLease).toHaveBeenCalledOnce()
    await runtime.setJson('asset:123', { size: 3 })
    redis.expire()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(onLeaseLost).toHaveBeenCalledOnce()
    await expect(runtime.setJson('asset:123', { size: 4 }))
      .rejects.toBeInstanceOf(RedisWriterLeaseLostError)
    expect(redis.values.get('asset:123')).toEqual({ size: 3 })
    await runtime.close()
  })

  it('rejects unsupported TTLs and prevents double acquisition by one Runtime', async () => {
    const redis = new FakeRedisWithAtomicLease()
    expect(() => new RedisSingleWriterStore(redis, { ttlMs: 1000 }))
      .toThrow('TTL must be an integer >= 3000 ms')
    const instance = new RedisSingleWriterStore(redis, { owner: 'same' })
    await Promise.all([instance.connect(), instance.connect()])
    expect(redis.connect).toHaveBeenCalledTimes(1)
    await instance.close()
    await instance.close()
    expect(redis.close).toHaveBeenCalledTimes(1)
  })
})
