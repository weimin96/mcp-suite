import { createClient } from 'redis'

export interface RedisRuntimeConfig {
  host: string
  port: number
  password?: string
  database: number
  keyPrefix: string
  connectTimeoutMs: number
}

export interface RedisKeyValueStore {
  connect(): Promise<void>
  close(): Promise<void>
  getJson<T>(key: string): Promise<T | undefined>
  setJson(key: string, value: unknown, ttlSeconds?: number): Promise<void>
  delete(key: string): Promise<void>
  scanJson<T>(prefix: string): Promise<Array<{ key: string; value: T }>>
  ping(): Promise<string>
}

/** Redis-side fencing commands: lease validation and mutation share one Lua transaction. */
export interface RedisWriterLeaseStore extends RedisKeyValueStore {
  acquireWriterLease(leaseKey: string, owner: string, ttlMs: number): Promise<boolean>
  renewWriterLease(leaseKey: string, owner: string, ttlMs: number): Promise<boolean>
  releaseWriterLease(leaseKey: string, owner: string): Promise<void>
  setJsonWithWriterLease(
    leaseKey: string, owner: string, key: string, value: unknown, ttlSeconds?: number,
  ): Promise<boolean>
  deleteWithWriterLease(leaseKey: string, owner: string, key: string): Promise<boolean>
}

const RENEW_WRITER_LEASE = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
return redis.call('PEXPIRE', KEYS[1], ARGV[2])
`
const RELEASE_WRITER_LEASE = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
return redis.call('DEL', KEYS[1])
`
const SET_WITH_WRITER_LEASE = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
if tonumber(ARGV[3]) > 0 then
  redis.call('SET', KEYS[2], ARGV[2], 'EX', ARGV[3])
else
  redis.call('SET', KEYS[2], ARGV[2])
end
return 1
`
const DELETE_WITH_WRITER_LEASE = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('DEL', KEYS[2])
return 1
`

function envInteger(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  minimum: number,
): number {
  const raw = env[name]?.trim()
  if (!raw) return fallback
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new Error(name + ' must be an integer >= ' + minimum)
  }
  return value
}

export function redisRuntimeConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): RedisRuntimeConfig | undefined {
  const backend = env.CESIUM_STATE_BACKEND?.trim().toLowerCase()
  if (backend !== 'redis') return undefined

  const host = env.CESIUM_REDIS_HOST?.trim() || env.REDIS_HOST?.trim()
  if (!host) {
    throw new Error(
      'CESIUM_STATE_BACKEND=redis requires CESIUM_REDIS_HOST or REDIS_HOST',
    )
  }
  const password = env.CESIUM_REDIS_PASSWORD ?? env.REDIS_PASSWORD
  return {
    host,
    port: envInteger(
      env,
      env.CESIUM_REDIS_PORT ? 'CESIUM_REDIS_PORT' : 'REDIS_PORT',
      6379,
      1,
    ),
    ...(password ? { password } : {}),
    database: envInteger(
      env,
      env.CESIUM_REDIS_DATABASE ? 'CESIUM_REDIS_DATABASE' : 'REDIS_DATABASE',
      0,
      0,
    ),
    keyPrefix: env.CESIUM_REDIS_KEY_PREFIX?.trim() || 'cesium:mcp',
    connectTimeoutMs: envInteger(
      env,
      'CESIUM_REDIS_CONNECT_TIMEOUT_MS',
      5_000,
      100,
    ),
  }
}

function normalizePrefix(value: string): string {
  return value.replace(/:+$/g, '')
}

export class RedisRuntimeClient implements RedisWriterLeaseStore {
  private readonly client
  private readonly keyPrefix: string
  private connectPromise: Promise<void> | undefined

  constructor(config: RedisRuntimeConfig) {
    this.keyPrefix = normalizePrefix(config.keyPrefix)
    this.client = createClient({
      socket: {
        host: config.host,
        port: config.port,
        connectTimeout: config.connectTimeoutMs,
        reconnectStrategy: retries => Math.min(250 * 2 ** retries, 5_000),
      },
      database: config.database,
      ...(config.password ? { password: config.password } : {}),
    })
    this.client.on('error', error => {
      console.error(
        '[redis] client error: ' + (error instanceof Error ? error.message : String(error)),
      )
    })
  }

  async connect(): Promise<void> {
    if (this.client.isReady) return
    this.connectPromise ??= this.client.connect().then(() => undefined)
      .finally(() => {
        this.connectPromise = undefined
      })
    await this.connectPromise
  }

  async close(): Promise<void> {
    if (!this.client.isOpen) return
    await this.client.quit()
  }

  async ping(): Promise<string> {
    await this.connect()
    return this.client.ping()
  }

  async getJson<T>(key: string): Promise<T | undefined> {
    await this.connect()
    const raw = await this.client.get(this.key(key))
    if (raw === null) return undefined
    return JSON.parse(raw) as T
  }

  async setJson(key: string, value: unknown, ttlSeconds?: number): Promise<void> {
    await this.connect()
    const raw = JSON.stringify(value)
    if (ttlSeconds !== undefined && ttlSeconds > 0) {
      await this.client.set(this.key(key), raw, { EX: ttlSeconds })
      return
    }
    await this.client.set(this.key(key), raw)
  }

  async delete(key: string): Promise<void> {
    await this.connect()
    await this.client.del(this.key(key))
  }

  async acquireWriterLease(leaseKey: string, owner: string, ttlMs: number): Promise<boolean> {
    await this.connect()
    return await this.client.set(this.key(leaseKey), owner, { NX: true, PX: ttlMs }) === 'OK'
  }

  async renewWriterLease(leaseKey: string, owner: string, ttlMs: number): Promise<boolean> {
    await this.connect()
    const result = await this.client.eval(RENEW_WRITER_LEASE, {
      keys: [this.key(leaseKey)],
      arguments: [owner, String(ttlMs)],
    })
    return result === 1
  }

  async releaseWriterLease(leaseKey: string, owner: string): Promise<void> {
    await this.connect()
    await this.client.eval(RELEASE_WRITER_LEASE, {
      keys: [this.key(leaseKey)],
      arguments: [owner],
    })
  }

  async setJsonWithWriterLease(
    leaseKey: string, owner: string, key: string, value: unknown, ttlSeconds?: number,
  ): Promise<boolean> {
    await this.connect()
    const result = await this.client.eval(SET_WITH_WRITER_LEASE, {
      keys: [this.key(leaseKey), this.key(key)],
      arguments: [owner, JSON.stringify(value), String(ttlSeconds ?? 0)],
    })
    return result === 1
  }

  async deleteWithWriterLease(leaseKey: string, owner: string, key: string): Promise<boolean> {
    await this.connect()
    const result = await this.client.eval(DELETE_WITH_WRITER_LEASE, {
      keys: [this.key(leaseKey), this.key(key)],
      arguments: [owner],
    })
    return result === 1
  }

  async scanJson<T>(prefix: string): Promise<Array<{ key: string; value: T }>> {
    await this.connect()
    const fullPrefix = this.key(prefix)
    const entries: Array<{ key: string; value: T }> = []
    let cursor = '0'
    do {
      const response = await this.client.sendCommand([
        'SCAN',
        cursor,
        'MATCH',
        fullPrefix + '*',
        'COUNT',
        '100',
      ]) as unknown as [string, string[]]
      cursor = String(response[0])
      const keys = response[1] ?? []
      for (const key of keys) {
        const raw = await this.client.get(key)
        if (raw === null || raw === undefined) continue
        try {
          entries.push({
            key: key.slice(this.keyPrefix.length + 1),
            value: JSON.parse(raw) as T,
          })
        } catch {
          // Ignore malformed values in our namespace rather than blocking startup.
        }
      }
    } while (cursor !== '0')
    return entries
  }

  private key(key: string): string {
    const normalized = key.replace(/^:+/g, '')
    return this.keyPrefix + ':' + normalized
  }
}
