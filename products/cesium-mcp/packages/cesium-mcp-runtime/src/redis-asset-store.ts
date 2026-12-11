import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { gzipSync, gunzipSync } from 'node:zlib'

import {
  MemoryAssetStore,
  type CreateArtifactInput,
  type CreateGeoJsonArtifactInput,
  type CreateShapefileZipInput,
  type GeoJsonFeatureCollection,
  type MapAsset,
  type MapAssetSnapshot,
  type MapAssetStore,
  type MemoryAssetStoreOptions,
  type SnapshotMapAssetStore,
} from './asset-store.js'
import type { RedisKeyValueStore } from './redis-client.js'

const DEFAULT_REDIS_ASSET_MAX_BYTES = 5 * 1024 * 1024
const DEFAULT_REDIS_ASSET_TTL_SECONDS = 7 * 24 * 60 * 60

interface RedisAssetRecord {
  version: 1
  asset: MapAsset
  sourceGzipBase64: string
  geoJsonGzipBase64?: string
  storageBytes: number
}

export interface RedisAssetStoreOptions extends MemoryAssetStoreOptions {
  maxPersistedBytes?: number
  ttlSeconds?: number
}

function assetKey(sessionId: string, assetId: string): string {
  const sessionHash = createHash('sha256').update(sessionId).digest('hex')
  return 'asset:' + sessionHash + ':' + assetId
}

function positiveInteger(value: number | undefined, fallback: number, label: string): number {
  const resolved = value ?? fallback
  if (!Number.isSafeInteger(resolved) || resolved < 1) {
    throw new Error(label + ' must be a positive safe integer')
  }
  return resolved
}

function decodeRecord(record: RedisAssetRecord): MapAssetSnapshot {
  const source = Uint8Array.from(gunzipSync(Buffer.from(record.sourceGzipBase64, 'base64')))
  const geoJsonBytes = record.asset.format === 'geojson'
    ? Uint8Array.from(source)
    : record.geoJsonGzipBase64
      ? Uint8Array.from(gunzipSync(Buffer.from(record.geoJsonGzipBase64, 'base64')))
      : undefined
  return {
    asset: structuredClone(record.asset),
    source,
    ...(geoJsonBytes ? { geoJsonBytes } : {}),
    storageBytes: record.storageBytes,
  }
}

export class RedisAssetStore implements MapAssetStore {
  private readonly store: RedisKeyValueStore
  private readonly delegate: SnapshotMapAssetStore
  private readonly maxPersistedBytes: number
  private readonly ttlSeconds: number
  private writeChain = Promise.resolve()
  private persistenceError?: Error

  constructor(
    store: RedisKeyValueStore,
    options: RedisAssetStoreOptions = {},
    delegate: SnapshotMapAssetStore = new MemoryAssetStore(options),
  ) {
    this.store = store
    this.delegate = delegate
    this.maxPersistedBytes = positiveInteger(
      options.maxPersistedBytes,
      DEFAULT_REDIS_ASSET_MAX_BYTES,
      'Redis asset maxPersistedBytes',
    )
    this.ttlSeconds = positiveInteger(
      options.ttlSeconds,
      DEFAULT_REDIS_ASSET_TTL_SECONDS,
      'Redis asset ttlSeconds',
    )
  }

  async hydrate(): Promise<void> {
    const records = await this.store.scanJson<RedisAssetRecord>('asset:')
    for (const { value } of records) {
      if (
        !value
        || value.version !== 1
        || !value.asset
        || value.asset.format === 'png'
        || value.asset.format === 'json'
      ) continue
      try {
        const snapshot = decodeRecord(value)
        if (snapshot.storageBytes > this.maxPersistedBytes) continue
        this.delegate.importSnapshot(snapshot)
      } catch (error) {
        console.error(
          '[asset-store] ignored malformed Redis asset: '
          + (error instanceof Error ? error.message : String(error)),
        )
      }
    }
  }

  async createShapefileZip(input: CreateShapefileZipInput): Promise<MapAsset> {
    const asset = await this.delegate.createShapefileZip(input)
    this.persistRecoverable(asset)
    return asset
  }

  createArtifact(input: CreateArtifactInput): MapAsset {
    return this.delegate.createArtifact(input)
  }

  createGeoJsonArtifact(input: CreateGeoJsonArtifactInput): MapAsset {
    const asset = this.delegate.createGeoJsonArtifact(input)
    this.persistRecoverable(asset)
    return asset
  }

  get(sessionId: string, assetId: string): MapAsset | undefined {
    return this.delegate.get(sessionId, assetId)
  }

  list(sessionId: string): MapAsset[] {
    return this.delegate.list(sessionId)
  }

  getGeoJson(sessionId: string, assetId: string): GeoJsonFeatureCollection | undefined {
    return this.delegate.getGeoJson(sessionId, assetId)
  }

  getGeoJsonBytes(sessionId: string, assetId: string): Uint8Array | undefined {
    return this.delegate.getGeoJsonBytes(sessionId, assetId)
  }

  openMapPreview(sessionId: string, assetId: string) {
    return this.delegate.openMapPreview(sessionId, assetId)
  }

  getSource(sessionId: string, assetId: string): Uint8Array | undefined {
    return this.delegate.getSource(sessionId, assetId)
  }

  openGeoJson(sessionId: string, assetId: string): Readable | undefined {
    return this.delegate.openGeoJson(sessionId, assetId)
  }

  openSource(sessionId: string, assetId: string): Readable | undefined {
    return this.delegate.openSource(sessionId, assetId)
  }

  exportSnapshot(sessionId: string, assetId: string): MapAssetSnapshot | undefined {
    return this.delegate.exportSnapshot(sessionId, assetId)
  }

  /** Import a product-owned Work asset copy into this live session. The durable Work copy remains
   * the authority; Redis only receives the working set for the opened session. */
  importSnapshot(snapshot: MapAssetSnapshot): void {
    this.delegate.importSnapshot(snapshot)
    this.persistRecoverable(snapshot.asset)
  }

  delete(sessionId: string, assetId: string): boolean {
    const asset = this.delegate.get(sessionId, assetId)
    const deleted = this.delegate.delete(sessionId, assetId)
    if (deleted && asset && asset.format !== 'png' && asset.format !== 'json') {
      this.enqueue(() => this.store.delete(assetKey(sessionId, assetId)))
    }
    return deleted
  }

  deleteSession(sessionId: string): number {
    const assets = this.delegate.list(sessionId)
    const removed = this.delegate.deleteSession(sessionId)
    for (const asset of assets) {
      if (asset.format === 'png' || asset.format === 'json') continue
      this.enqueue(() => this.store.delete(assetKey(sessionId, asset.assetId)))
    }
    return removed
  }

  stats(): { count: number; sessions: number; bytes: number } {
    return this.delegate.stats()
  }

  async flush(): Promise<void> {
    await this.writeChain
    // Never claim durable completion if a queued write was only logged. The
    // Runtime must fail startup/shutdown instead of losing recoverable assets.
    if (this.persistenceError) throw this.persistenceError
  }

  private persistRecoverable(asset: MapAsset): void {
    const snapshot = this.delegate.exportSnapshot(asset.sessionId, asset.assetId)
    if (!snapshot || snapshot.storageBytes > this.maxPersistedBytes) {
      if (snapshot) {
        console.error(
          '[asset-store] Redis persistence skipped for ' + asset.assetId + ': '
          + snapshot.storageBytes + ' bytes exceeds ' + this.maxPersistedBytes,
        )
      }
      return
    }
    const record: RedisAssetRecord = {
      version: 1,
      asset: snapshot.asset,
      sourceGzipBase64: gzipSync(snapshot.source).toString('base64'),
      ...(snapshot.geoJsonBytes && asset.format !== 'geojson'
        ? { geoJsonGzipBase64: gzipSync(snapshot.geoJsonBytes).toString('base64') }
        : {}),
      storageBytes: snapshot.storageBytes,
    }
    this.enqueue(() => this.store.setJson(
      assetKey(asset.sessionId, asset.assetId),
      record,
      this.ttlSeconds,
    ))
  }

  private enqueue(operation: () => Promise<void>): void {
    const next = this.writeChain.then(operation)
    this.writeChain = next.catch(error => {
      const failure = error instanceof Error ? error : new Error(String(error))
      this.persistenceError ??= failure
      console.error('[asset-store] Redis persistence failed: ' + failure.message)
    })
  }
}
