import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RedisKeyValueStore } from './redis-client.js'

import { createRuntimeSessionServices, positiveIntegerEnv } from './runtime-session-services.js'

const temporaryDirectories: string[] = []

afterEach(() => {
  for (const dir of temporaryDirectories.splice(0)) rmSync(dir, { recursive: true, force: true })
})

class FakeRedisStore implements RedisKeyValueStore {
  readonly values = new Map<string, unknown>()
  private leaseOwner: string | undefined
  readonly acquireWriterLease = vi.fn(async (_key: string, owner: string, _ttl: number) => {
    if (this.leaseOwner) return false
    this.leaseOwner = owner
    return true
  })
  readonly renewWriterLease = vi.fn(async (_key: string, owner: string, _ttl: number) => {
    return this.leaseOwner === owner
  })
  readonly releaseWriterLease = vi.fn(async (_key: string, owner: string) => {
    if (this.leaseOwner === owner) this.leaseOwner = undefined
  })
  readonly setJsonWithWriterLease = vi.fn(async (
    _lease: string, owner: string, key: string, value: unknown,
  ) => {
    if (this.leaseOwner !== owner) return false
    this.values.set(key, structuredClone(value))
    return true
  })
  readonly deleteWithWriterLease = vi.fn(async (_lease: string, owner: string, key: string) => {
    if (this.leaseOwner !== owner) return false
    this.values.delete(key)
    return true
  })
  readonly connect = vi.fn(async () => {})
  readonly close = vi.fn(async () => {})
  async ping() { return 'PONG' }
  async getJson<T>(key: string): Promise<T | undefined> {
    const value = this.values.get(key)
    return value === undefined ? undefined : structuredClone(value) as T
  }
  async setJson(key: string, value: unknown): Promise<void> {
    this.values.set(key, structuredClone(value))
  }
  async delete(key: string): Promise<void> {
    this.values.delete(key)
  }
  async scanJson<T>(prefix: string): Promise<Array<{ key: string; value: T }>> {
    return [...this.values.entries()].filter(([key]) => key.startsWith(prefix))
      .map(([key, value]) => ({ key, value: structuredClone(value) as T }))
  }
}

const sampleGeoJson = {
  type: 'FeatureCollection' as const,
  features: [{
    type: 'Feature' as const,
    geometry: { type: 'Point', coordinates: [114.05, 22.54] },
    properties: { name: 'site-A' },
  }],
}

describe('createRuntimeSessionServices', () => {
  it('isolates map sessions, assets, and credentials between independently constructed runtimes', () => {
    const first = createRuntimeSessionServices({ env: { CESIUM_VIEWER_SESSION_SECRET: 'runtime-a' } })
    const second = createRuntimeSessionServices({ env: { CESIUM_VIEWER_SESSION_SECRET: 'runtime-b' } })

    const asset = first.assetStore.createGeoJsonArtifact({
      sessionId: 'thread-a',
      fileName: 'points.geojson',
      geoJson: sampleGeoJson,
    })
    first.mapSessions.applyBrowserEvent('thread-a', {
      eventId: 'asset-1',
      type: 'asset.uploaded',
      payload: { assetId: asset.assetId, name: asset.name, format: asset.format },
    })
    const firstCredential = first.getViewerSessionCredential('thread-a')
    const secondCredential = second.getViewerSessionCredential('thread-a')

    expect(first.mapSessions.get('thread-a')?.assets).toHaveLength(1)
    expect(second.mapSessions.get('thread-a')).toBeUndefined()
    expect(second.assetStore.get('thread-a', asset.assetId)).toBeUndefined()
    expect(firstCredential).not.toBe(secondCredential)
    expect(first.getViewerSessionCredential('thread-a')).toBe(firstCredential)

    second.mapSessions.getOrCreate('thread-a')
    second.mapSessions.clear('thread-a')
    expect(first.mapSessions.get('thread-a')?.assets).toHaveLength(1)
    expect(first.viewerSessionCredentials.has('thread-a')).toBe(true)
  })

  it('cleans up assets and cached viewer credentials when its own session is deleted', () => {
    const runtime = createRuntimeSessionServices({ env: {} })
    const asset = runtime.assetStore.createGeoJsonArtifact({
      sessionId: 'thread-b',
      fileName: 'temporary.geojson',
      geoJson: sampleGeoJson,
    })
    runtime.mapSessions.getOrCreate('thread-b')
    runtime.getViewerSessionCredential('thread-b')
    expect(runtime.mapSessions.clear('thread-b')).toBe(true)
    expect(runtime.assetStore.get('thread-b', asset.assetId)).toBeUndefined()
    expect(runtime.viewerSessionCredentials.has('thread-b')).toBe(false)
  })

  it('honors per-runtime quota configuration without altering other instances', () => {
    const limited = createRuntimeSessionServices({
      env: { CESIUM_MAX_MAP_SESSIONS: '1', CESIUM_MAX_ASSETS_PER_SESSION: '1' },
    })
    const normal = createRuntimeSessionServices({ env: {} })
    limited.mapSessions.getOrCreate('thread-a')
    expect(() => limited.mapSessions.getOrCreate('thread-b')).toThrow('Map session capacity reached')
    expect(normal.mapSessions.getOrCreate('thread-b').sessionId).toBe('thread-b')

    limited.assetStore.createGeoJsonArtifact({ sessionId: 'thread-a', fileName: 'a.geojson', geoJson: sampleGeoJson })
    expect(() => limited.assetStore.createGeoJsonArtifact({
      sessionId: 'thread-a', fileName: 'b.geojson', geoJson: sampleGeoJson,
    })).toThrow('limit')
    normal.assetStore.createGeoJsonArtifact({ sessionId: 'thread-a', fileName: 'c.geojson', geoJson: sampleGeoJson })
    normal.assetStore.createGeoJsonArtifact({ sessionId: 'thread-a', fileName: 'd.geojson', geoJson: sampleGeoJson })
    expect(normal.assetStore.list('thread-a')).toHaveLength(2)
  })

  it('reports session cleanup failures through the instance-scoped callback', () => {
    const onSessionDeleteError = vi.fn()
    const runtime = createRuntimeSessionServices({
      env: { CESIUM_SESSION_TTL_MS: '0' },
      onSessionDeleteError,
    })
    runtime.mapSessions.getOrCreate('thread-a')
    const deleteSession = vi.spyOn(runtime.assetStore, 'deleteSession')
      .mockImplementationOnce(() => { throw new Error('cleanup failed') })
    expect(runtime.mapSessions.cleanupExpired()).toBe(0)
    expect(onSessionDeleteError).toHaveBeenCalledWith('thread-a', expect.any(Error))
    expect(runtime.mapSessions.get('thread-a')).toBeDefined()
    deleteSession.mockRestore()
    expect(runtime.mapSessions.cleanupExpired()).toBe(1)
    expect(runtime.mapSessions.get('thread-a')).toBeUndefined()
  })

  it('retains 3D model IDs and immutable edits across a real file-backed Runtime restart', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'cesium-entity-history-'))
    temporaryDirectories.push(stateDir)
    const env = { CESIUM_STATE_DIR: stateDir }
    const original = createRuntimeSessionServices({ env })
    original.mapSessions.recordSceneEntityCreated('entity-history-file', {
      entityId: 'glb-stable-001', layerId: 'model_glb-stable-001', action: 'addModel',
      createParams: { longitude: 114.1, latitude: 22.5, height: 100, url: 'https://example.com/building.glb' },
    })
    const v1 = original.mapSessions.createSceneCheckpoint('entity-history-file', { runId: 'run-original' })
    original.mapSessions.recordSceneEntityUpdated('entity-history-file', 'glb-stable-001', { scale: 3, show: false })
    const v2 = original.mapSessions.createSceneCheckpoint('entity-history-file', { runId: 'run-updated' })
    await original.flushAndClose()

    const recovered = createRuntimeSessionServices({ env })
    expect(recovered.mapSessions.listSceneCheckpoints('entity-history-file').map(item => item.id))
      .toEqual([v1.id, v2.id])
    const model = recovered.mapSessions.get('entity-history-file')?.entities?.[0]
    expect(model).toMatchObject({
      entityId: 'glb-stable-001', action: 'addModel',
      updateParams: { scale: 3, show: false },
    })
    expect(recovered.mapSessions.getSceneCheckpoint('entity-history-file', v1.id)?.state.entities?.[0]?.updateParams)
      .toBeUndefined()
    const last = recovered.mapSessions.get('entity-history-file')!
    recovered.mapSessions.forkSceneCheckpoint('entity-history-file', v1.id, last.revision,
      recovered.mapSessions.sceneFingerprint('entity-history-file')!)
    expect(recovered.mapSessions.get('entity-history-file')?.entities?.[0]?.updateParams).toBeUndefined()
    await recovered.flushAndClose()
  })

  it('imports on-disk sessions into Redis once and never resurrects expired sessions', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'cesium-redis-one-time-'))
    temporaryDirectories.push(stateDir)
    const fileRuntime = createRuntimeSessionServices({ env: { CESIUM_STATE_DIR: stateDir } })
    fileRuntime.mapSessions.applyBrowserEvent('deleted-thread', {
      eventId: 'initial-selection',
      type: 'selection.changed',
      payload: { selectionId: 'original', kind: 'bbox', bbox: [114, 22, 115, 23] },
    })
    await fileRuntime.flushAndClose()

    const env = {
      CESIUM_STATE_DIR: stateDir,
      CESIUM_STATE_BACKEND: 'redis',
      CESIUM_REDIS_HOST: 'localhost',
    }
    const store = new FakeRedisStore()
    const firstRedis = createRuntimeSessionServices({ env, redisStore: store })
    await firstRedis.hydrate()
    expect(firstRedis.mapSessions.get('deleted-thread')?.selection?.id).toBe('original')
    expect([...store.values.values()]).toContainEqual(expect.objectContaining({ sessionId: 'deleted-thread' }))
    const marker = join(stateDir, '.redis-session-migration-v1')
    expect(existsSync(marker)).toBe(true)
    await firstRedis.flushAndClose()

    // Simulate natural Redis TTL expiry or intentional remote deletion.
    store.values.clear()
    const secondRedis = createRuntimeSessionServices({ env, redisStore: store })
    await secondRedis.hydrate()
    expect(secondRedis.mapSessions.get('deleted-thread')).toBeUndefined()
    expect(store.values.size).toBe(0)
    await secondRedis.flushAndClose()
    // The old file snapshot remains for explicit operator recovery, not implicit replay.
    expect(existsSync(marker)).toBe(true)
  })

  it('restores scene history and historical asset references from Redis after reconnect', async () => {
    const env = {
      CESIUM_STATE_BACKEND: 'redis',
      CESIUM_REDIS_HOST: 'localhost',
      CESIUM_MAX_SCENE_CHECKPOINTS: '5',
      CESIUM_SCENE_HISTORY_TTL_MS: '7776000000',
    }
    const store = new FakeRedisStore()
    const first = createRuntimeSessionServices({ env, redisStore: store })
    await first.hydrate()
    const assetA = first.assetStore.createGeoJsonArtifact({
      sessionId: 'redis-scene-history', fileName: 'a.geojson', geoJson: sampleGeoJson,
    })
    first.mapSessions.registerVisualizationLayer('redis-scene-history', 'asset-a', {
      assetId: assetA.assetId, format: assetA.format, name: assetA.name,
    }, { id: 'roads', dataRefId: assetA.assetId })
    const v1 = first.mapSessions.createSceneCheckpoint('redis-scene-history', {
      runId: 'run-redis-1', messageId: 'msg-redis-1', label: '旧版效果',
    })
    first.mapSessions.upsertLayer('redis-scene-history', { id: 'roads', visible: false })
    const v2 = first.mapSessions.createSceneCheckpoint('redis-scene-history', {
      runId: 'run-redis-2', label: '新版效果',
    })
    await first.flushAndClose()

    const second = createRuntimeSessionServices({ env, redisStore: store })
    await second.hydrate()
    expect(second.mapSessions.listSceneCheckpoints('redis-scene-history').map(item => item.id))
      .toEqual([v1.id, v2.id])
    expect(second.mapSessions.getSceneCheckpoint('redis-scene-history', v1.id)?.state.layers[0])
      .toMatchObject({ id: 'roads', dataRefId: assetA.assetId })
    expect(second.assetStore.getGeoJson('redis-scene-history', assetA.assetId))
      .toMatchObject(sampleGeoJson)
    expect(second.mapSessions.createSceneCheckpoint('redis-scene-history', {
      runId: 'run-redis-1', label: 'duplicate',
    }).id).toBe(v1.id)
    const live = second.mapSessions.get('redis-scene-history')!
    const hash = second.mapSessions.sceneFingerprint('redis-scene-history')!
    const fork = second.mapSessions.forkSceneCheckpoint('redis-scene-history', v1.id, live.revision, hash)
    expect(fork.parentId).toBe(v1.id)
    expect(second.mapSessions.get('redis-scene-history')?.layers[0]?.visible).toBeUndefined()
    await second.flushAndClose()
  })

  it('never commits migration completion when Redis hydration fails', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'cesium-redis-failure-'))
    temporaryDirectories.push(stateDir)
    const store = new FakeRedisStore()
    store.connect.mockRejectedValueOnce(new Error('Redis unavailable'))
    const runtime = createRuntimeSessionServices({
      env: {
        CESIUM_STATE_DIR: stateDir,
        CESIUM_STATE_BACKEND: 'redis',
        CESIUM_REDIS_HOST: 'localhost',
      },
      redisStore: store,
    })
    await expect(runtime.hydrate()).rejects.toThrow('Redis unavailable')
    expect(existsSync(join(stateDir, '.redis-session-migration-v1'))).toBe(false)
    await runtime.hydrate()
    expect(existsSync(join(stateDir, '.redis-session-migration-v1'))).toBe(true)
    await runtime.flushAndClose()
  })

  it('honors shared positive-integer configuration parsing and supports explicit lifecycle flush', async () => {
    const runtime = createRuntimeSessionServices({ env: {} })
    runtime.mapSessions.getOrCreate('thread')
    await runtime.hydrate()
    await runtime.flushAndClose()
    await runtime.flushAndClose()
    expect(positiveIntegerEnv('MAX', 2, { MAX: '7' })).toBe(7)
    expect(() => positiveIntegerEnv('MAX', 2, { MAX: 'bad' })).toThrow('positive safe integer')
  })

})
