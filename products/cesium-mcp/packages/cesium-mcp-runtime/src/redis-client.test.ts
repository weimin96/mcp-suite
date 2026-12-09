import { describe, expect, it } from 'vitest'

import { redisRuntimeConfigFromEnv } from './redis-client.js'

describe('redisRuntimeConfigFromEnv', () => {
  it('stays disabled unless Redis is selected as the state backend', () => {
    expect(redisRuntimeConfigFromEnv({
      REDIS_HOST: 'redis.internal',
    })).toBeUndefined()
  })

  it('supports the standard REDIS_* deployment variables without exposing credentials', () => {
    expect(redisRuntimeConfigFromEnv({
      CESIUM_STATE_BACKEND: 'redis',
      REDIS_HOST: 'redis.internal',
      REDIS_PORT: '6380',
      REDIS_PASSWORD: 'secret-value',
      REDIS_DATABASE: '3',
      CESIUM_REDIS_KEY_PREFIX: 'product:cesium',
    })).toEqual({
      host: 'redis.internal',
      port: 6380,
      password: 'secret-value',
      database: 3,
      keyPrefix: 'product:cesium',
      connectTimeoutMs: 5_000,
    })
  })

  it('rejects Redis mode without a host', () => {
    expect(() => redisRuntimeConfigFromEnv({
      CESIUM_STATE_BACKEND: 'redis',
    })).toThrow('requires CESIUM_REDIS_HOST or REDIS_HOST')
  })
})
