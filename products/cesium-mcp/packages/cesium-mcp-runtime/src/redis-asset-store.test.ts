import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { FileAssetStore, MemoryAssetStore } from './asset-store.js'
import { RedisAssetStore } from './redis-asset-store.js'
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

describe('RedisAssetStore', () => {
  it('persists recoverable GeoJSON and hydrates it with the same asset id', async () => {
    const redis = new FakeRedisStore()
    const first = new RedisAssetStore(redis, {
      ttlSeconds: 7_200,
    })
    const asset = first.createGeoJsonArtifact({
      sessionId: 'thread-a',
      fileName: 'population.geojson',
      geoJson: {
        type: 'FeatureCollection',
        features: [{
          type: 'Feature',
          properties: { name: 'A' },
          geometry: {
            type: 'Point',
            coordinates: [114.05, 22.54],
          },
        }],
      },
    })
    await first.flush()

    expect(redis.setJson).toHaveBeenCalledTimes(1)
    expect(redis.setJson.mock.calls[0]?.[2]).toBe(7_200)

    const second = new RedisAssetStore(redis, {
      ttlSeconds: 7_200,
    })
    await second.hydrate()

    expect(second.get('thread-a', asset.assetId)).toMatchObject({
      assetId: asset.assetId,
      sessionId: 'thread-a',
      format: 'geojson',
    })
    expect(second.getGeoJson('thread-a', asset.assetId)).toMatchObject({
      type: 'FeatureCollection',
      features: [{
        properties: { name: 'A' },
      }],
    })
  })

  it('keeps exported PNG/JSON artifacts process-local', async () => {
    const redis = new FakeRedisStore()
    const store = new RedisAssetStore(redis)
    store.createArtifact({
      sessionId: 'thread-a',
      fileName: 'map.png',
      format: 'png',
      mimeType: 'image/png',
      bytes: new Uint8Array([1, 2, 3]),
    })
    store.createArtifact({
      sessionId: 'thread-a',
      fileName: 'scene.json',
      format: 'json',
      mimeType: 'application/json',
      bytes: new TextEncoder().encode('{}'),
    })
    await store.flush()

    expect(redis.setJson).not.toHaveBeenCalled()
    expect(redis.values.size).toBe(0)
  })

  it('propagates asynchronous Redis write failures to flush rather than acknowledging durability', async () => {
    const redis = new FakeRedisStore()
    const failure = new Error('writer lease lost')
    redis.setJson.mockRejectedValueOnce(failure)
    const store = new RedisAssetStore(redis)
    store.createGeoJsonArtifact({
      sessionId: 'thread-a',
      fileName: 'roads.geojson',
      geoJson: { type: 'FeatureCollection', features: [] },
    })
    await expect(store.flush()).rejects.toThrow('writer lease lost')
    // A subsequent successful write cannot erase the earlier durability gap.
    store.createGeoJsonArtifact({
      sessionId: 'thread-a',
      fileName: 'roads-new.geojson',
      geoJson: { type: 'FeatureCollection', features: [] },
    })
    await expect(store.flush()).rejects.toThrow('writer lease lost')
  })

  it('propagates failed asset deletions through the same flush gate', async () => {
    const redis = new FakeRedisStore()
    const store = new RedisAssetStore(redis)
    const asset = store.createGeoJsonArtifact({
      sessionId: 'thread-a',
      fileName: 'roads.geojson',
      geoJson: { type: 'FeatureCollection', features: [] },
    })
    await store.flush()
    redis.delete.mockRejectedValueOnce(new Error('stale Redis owner'))
    expect(store.delete('thread-a', asset.assetId)).toBe(true)
    await expect(store.flush()).rejects.toThrow('stale Redis owner')
  })

  it('skips Redis persistence when a recoverable asset exceeds the configured ceiling', async () => {
    const redis = new FakeRedisStore()
    const store = new RedisAssetStore(redis, {
      maxPersistedBytes: 32,
    })
    store.createGeoJsonArtifact({
      sessionId: 'thread-a',
      fileName: 'large.geojson',
      geoJson: {
        type: 'FeatureCollection',
        features: [{
          type: 'Feature',
          properties: { payload: 'x'.repeat(256) },
          geometry: null,
        }],
      },
    })
    await store.flush()

    expect(redis.setJson).not.toHaveBeenCalled()
  })

  it('restores a >5 MiB asset from the persistent file backend even when Redis skips it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cesium-large-asset-'))
    try {
      const redis = new FakeRedisStore()
      const config = { maxPersistedBytes: 5 * 1024 * 1024 }
      const first = new RedisAssetStore(redis, config, new FileAssetStore({ directory: dir }))
      const asset = first.createGeoJsonArtifact({
        sessionId: 'thread-large',
        fileName: 'large.geojson',
        geoJson: {
          type: 'FeatureCollection',
          features: [{
            type: 'Feature',
            properties: { payload: 'x'.repeat(5 * 1024 * 1024 + 128) },
            geometry: null,
          }],
        },
      })
      await first.flush()
      expect(redis.setJson).not.toHaveBeenCalled()

      const second = new RedisAssetStore(redis, config, new FileAssetStore({ directory: dir }))
      await second.hydrate()
      expect(second.get('thread-large', asset.assetId)?.assetId).toBe(asset.assetId)
      expect(second.getGeoJson('thread-large', asset.assetId)?.features).toHaveLength(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps pre-Redis local recoverable assets available through the wrapped backend', () => {
    const redis = new FakeRedisStore()
    const local = new MemoryAssetStore()
    const legacy = local.createGeoJsonArtifact({
      sessionId: 'thread-legacy',
      fileName: 'legacy.geojson',
      geoJson: {
        type: 'FeatureCollection',
        features: [{
          type: 'Feature',
          properties: { name: 'legacy' },
          geometry: null,
        }],
      },
    })
    const store = new RedisAssetStore(redis, {}, local)

    expect(store.get('thread-legacy', legacy.assetId)).toMatchObject({
      assetId: legacy.assetId,
      sessionId: 'thread-legacy',
    })
    expect(store.getGeoJson('thread-legacy', legacy.assetId)?.features[0]?.properties).toEqual({
      name: 'legacy',
    })
  })
})
