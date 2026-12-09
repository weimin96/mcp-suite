import { randomUUID } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { MapSessionManager } from './map-session.js'
import { RedisRuntimeClient, type RedisRuntimeConfig } from './redis-client.js'
import { RedisMapSessionPersistence } from './redis-map-session-persistence.js'
import { RedisAssetStore } from './redis-asset-store.js'
import { RedisSingleWriterStore, RedisWriterLeaseLostError } from './redis-single-writer.js'

/**
 * Runs against real Redis only when CESIUM_TEST_REDIS_PORT is provided. A local
 * ephemeral Redis container can be used; no production Redis is ever required.
 */
const redisPort = Number(process.env.CESIUM_TEST_REDIS_PORT || 0)
const realRedis = redisPort > 0 ? describe : describe.skip

realRedis('real Redis writer fencing and session durability', () => {
  function makeBackend(namespace: string) {
    const config: RedisRuntimeConfig = {
      host: '127.0.0.1', port: redisPort, database: 0,
      keyPrefix: namespace, connectTimeoutMs: 1_000,
    }
    return new RedisRuntimeClient(config)
  }

  it('enforces one writer via Redis and rejects stale writes/deletes after ownership changes', async () => {
    const namespace = `cesium:integration:${randomUUID()}`
    const backendA = makeBackend(namespace)
    const backendB = makeBackend(namespace)
    const old = new RedisSingleWriterStore(backendA, { owner: 'process-old', ttlMs: 5_000 })
    const next = new RedisSingleWriterStore(backendB, { owner: 'process-new', ttlMs: 5_000 })
    try {
      await old.connect()
      await old.setJson('session:example', { revision: 1 })
      await expect(next.connect()).rejects.toThrow('held by another Runtime')
      // Simulates the old process losing ownership (stop-the-world pause,
      // lease expiry or revocation); Redis scripts are the final write fence.
      await backendA.releaseWriterLease('coord:writer-lease-v1', 'process-old')
      await next.connect()
      await next.setJson('session:example', { revision: 2 })
      await expect(old.setJson('session:example', { revision: 999 }))
        .rejects.toBeInstanceOf(RedisWriterLeaseLostError)
      await expect(old.delete('session:example'))
        .rejects.toBeInstanceOf(RedisWriterLeaseLostError)
      expect(await next.getJson('session:example')).toEqual({ revision: 2 })
    } finally {
      await old.close()
      await next.close()
    }
  })

  it('persistently transfers recoverable assets between fenced writer generations', async () => {
    const namespace = `cesium:integration:${randomUUID()}`
    const old = new RedisSingleWriterStore(makeBackend(namespace), { owner: 'asset-old' })
    const next = new RedisSingleWriterStore(makeBackend(namespace), { owner: 'asset-new' })
    try {
      await old.connect()
      const original = new RedisAssetStore(old)
      const asset = original.createGeoJsonArtifact({
        sessionId: 'geo-thread',
        fileName: 'water.geojson',
        geoJson: {
          type: 'FeatureCollection',
          features: [{
            type: 'Feature',
            properties: { name: 'lake' },
            geometry: { type: 'Point', coordinates: [114, 22] },
          }],
        },
      })
      await original.flush()
      await old.close()

      await next.connect()
      const restored = new RedisAssetStore(next)
      await restored.hydrate()
      expect(restored.get('geo-thread', asset.assetId)?.assetId).toBe(asset.assetId)
      expect(restored.getGeoJson('geo-thread', asset.assetId)?.features[0]?.properties)
        .toEqual({ name: 'lake' })
      expect(restored.delete('geo-thread', asset.assetId)).toBe(true)
      await restored.flush()
    } finally {
      await old.close()
      await next.close()
    }
  })

  it('hydrates real Redis session snapshots across process-local manager generations, and respects TTL', async () => {
    const namespace = `cesium:integration:${randomUUID()}`
    const firstWriter = new RedisSingleWriterStore(makeBackend(namespace), { owner: 'first' })
    const secondWriter = new RedisSingleWriterStore(makeBackend(namespace), { owner: 'second' })
    try {
      await firstWriter.connect()
      const persistence = new RedisMapSessionPersistence(firstWriter, { ttlSeconds: 2 })
      const sessions = new MapSessionManager({ persistence })
      sessions.upsertLayer('thread-1', { id: 'roads', name: 'Road network', visible: false })
      await sessions.flushPersistence()
      await firstWriter.close()

      await secondWriter.connect()
      const restored = new MapSessionManager({
        persistence: new RedisMapSessionPersistence(secondWriter, { ttlSeconds: 2 }),
      })
      await restored.hydratePersistence()
      expect(restored.get('thread-1')?.layers).toEqual([
        expect.objectContaining({ id: 'roads', visible: false }),
      ])
      await new Promise(resolve => setTimeout(resolve, 2200))
      const expired = new MapSessionManager({
        persistence: new RedisMapSessionPersistence(secondWriter, { ttlSeconds: 2 }),
      })
      await expired.hydratePersistence()
      expect(expired.get('thread-1')).toBeUndefined()
    } finally {
      await firstWriter.close()
      await secondWriter.close()
    }
  }, 15_000)
})
