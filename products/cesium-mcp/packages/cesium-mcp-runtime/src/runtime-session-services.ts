import { createHmac, randomUUID } from 'node:crypto'
import { existsSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import {
  DEFAULT_MAX_ASSET_BYTES_PER_SESSION,
  DEFAULT_MAX_ASSET_TOTAL_BYTES,
  DEFAULT_MAX_ASSETS_PER_SESSION,
  FileAssetStore,
  MemoryAssetStore,
  type MapAssetStore,
} from './asset-store.js'
import { withErrorCause } from './error-cause.js'
import { DEFAULT_MAP_SESSION_LIMIT, DEFAULT_SCENE_CHECKPOINT_LIMIT, DEFAULT_SCENE_HISTORY_TTL_MS, DEFAULT_SESSION_TTL_MS, MapSessionManager } from './map-session.js'
import { JsonFileMapSessionPersistence } from './map-session-persistence.js'
import { RedisAssetStore } from './redis-asset-store.js'
import { RedisRuntimeClient, redisRuntimeConfigFromEnv, type RedisKeyValueStore, type RedisRuntimeConfig, type RedisWriterLeaseStore } from './redis-client.js'
import { RedisSingleWriterStore } from './redis-single-writer.js'
import { RedisMapSessionPersistence } from './redis-map-session-persistence.js'

export function positiveIntegerEnv(
  name: string,
  fallback: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env[name]?.trim()
  if (!raw) return fallback
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive safe integer`)
  }
  return value
}

export class ScenePersistenceError extends Error {
  readonly cause?: unknown

  constructor(cause: unknown) {
    super('Scene persistence could not be confirmed. Read the current session before retrying.')
    this.name = 'ScenePersistenceError'
    withErrorCause(this, cause)
  }
}

export interface RuntimeSessionServicesOptions {
  env?: NodeJS.ProcessEnv
  onSessionDeleteError?: (sessionId: string, error: unknown) => void
  /** Testing or embedding: use an existing Redis transport instead of opening a new one. */
  redisStore?: RedisWriterLeaseStore
  /** Fail closed at the host level if a previously acquired lease is lost. */
  onRedisLeaseLost?: (error: Error) => void
}

/** Per-Runtime storage, session state, credentials, and cleanup ownership. */
export interface RuntimeSessionServices {
  readonly mapSessions: MapSessionManager
  readonly assetStore: MapAssetStore
  readonly redisStateClient?: RedisKeyValueStore
  readonly redisRuntimeConfig?: RedisRuntimeConfig
  readonly configuredStateDirectory?: string
  readonly viewerSessionCredentials: Map<string, string>
  getViewerSessionCredential(sessionId: string): string
  /** Connect/hydrate external storage once, before serving requests. */
  hydrate(): Promise<void>
  /** Confirm scene mutations after recoverable assets are written. */
  flushScene(): Promise<void>
  /** Drain persisted mutations and close the owned Redis connection. */
  flushAndClose(): Promise<void>
}

/**
 * An explicit factory, rather than a module singleton. Runtime bootstrap still
 * constructs a single instance, but tests and future HTTP servers can receive
 * independent state without importing the Runtime entrypoint.
 */
export function createRuntimeSessionServices(
  options: RuntimeSessionServicesOptions = {},
): RuntimeSessionServices {
  const env = options.env ?? process.env
  const stateDirectory = env.CESIUM_STATE_DIR?.trim()
  const configuredStateDirectory = stateDirectory ? resolve(stateDirectory) : undefined
  const configuredSessionTtlMs = Number(env.CESIUM_SESSION_TTL_MS)
  const sessionTtlMs = Number.isFinite(configuredSessionTtlMs) && configuredSessionTtlMs >= 0
    ? configuredSessionTtlMs
    : undefined
  const historyTtlMs = positiveIntegerEnv('CESIUM_SCENE_HISTORY_TTL_MS', DEFAULT_SCENE_HISTORY_TTL_MS, env)
  const redisRuntimeConfig = redisRuntimeConfigFromEnv(env)
  const redisStateClient = redisRuntimeConfig
    ? new RedisSingleWriterStore(options.redisStore ?? new RedisRuntimeClient(redisRuntimeConfig), {
        ttlMs: positiveIntegerEnv('CESIUM_REDIS_WRITER_LEASE_MS', 15_000, env),
        ...(options.onRedisLeaseLost ? { onLeaseLost: options.onRedisLeaseLost } : {}),
      })
    : undefined
  const redisSessionTtlSeconds = Math.max(
    1,
    Math.ceil(Math.max(sessionTtlMs ?? DEFAULT_SESSION_TTL_MS, historyTtlMs) / 1000),
  )
  const assetQuotaOptions = {
    maxAssetsPerSession: positiveIntegerEnv(
      'CESIUM_MAX_ASSETS_PER_SESSION', DEFAULT_MAX_ASSETS_PER_SESSION, env,
    ),
    maxBytesPerSession: positiveIntegerEnv(
      'CESIUM_MAX_ASSET_BYTES_PER_SESSION', DEFAULT_MAX_ASSET_BYTES_PER_SESSION, env,
    ),
    maxTotalBytes: positiveIntegerEnv(
      'CESIUM_MAX_ASSET_TOTAL_BYTES', DEFAULT_MAX_ASSET_TOTAL_BYTES, env,
    ),
  }
  const localAssetStore = configuredStateDirectory
    ? new FileAssetStore({ directory: join(configuredStateDirectory, 'assets'), ...assetQuotaOptions })
    : new MemoryAssetStore(assetQuotaOptions)
  const assetStore: MapAssetStore = redisStateClient
    ? new RedisAssetStore(redisStateClient, {
        ...assetQuotaOptions,
        maxPersistedBytes: positiveIntegerEnv(
          'CESIUM_REDIS_ASSET_MAX_BYTES', 5 * 1024 * 1024, env,
        ),
        ttlSeconds: positiveIntegerEnv(
          'CESIUM_REDIS_ASSET_TTL_SECONDS',
          Math.max(redisSessionTtlSeconds, 7 * 24 * 60 * 60), env,
        ),
      }, localAssetStore)
    : localAssetStore

  const viewerSessionCredentials = new Map<string, string>()
  const viewerCredentialSecret = env.CESIUM_VIEWER_SESSION_SECRET?.trim()
    || env.CESIUM_AUTH_TOKEN?.trim()
    || randomUUID()
  const getViewerSessionCredential = (sessionId: string): string => {
    const existing = viewerSessionCredentials.get(sessionId)
    if (existing) return existing
    const credential = createHmac('sha256', viewerCredentialSecret)
      .update(`cesium-viewer:${sessionId}`)
      .digest('base64url')
    viewerSessionCredentials.set(sessionId, credential)
    return credential
  }

  const fileMapSessionPersistence = configuredStateDirectory
    ? new JsonFileMapSessionPersistence(join(configuredStateDirectory, 'sessions'))
    : undefined
  // A completed file→Redis fallback must never run again after the remote
  // snapshot expires or is intentionally deleted. The local files remain intact
  // as a manual rollback source; the marker is committed after remote flush.
  const migrationMarker = configuredStateDirectory && redisStateClient
    ? join(configuredStateDirectory, '.redis-session-migration-v1')
    : undefined
  const pendingMigration = migrationMarker !== undefined && !existsSync(migrationMarker)
  const mapSessionPersistence = redisStateClient
    ? new RedisMapSessionPersistence(redisStateClient, {
        ttlSeconds: redisSessionTtlSeconds,
        initialStates: pendingMigration ? fileMapSessionPersistence?.loadAll() : undefined,
        beforeSave: () => assetStore.flush?.(),
      })
    : fileMapSessionPersistence
  const mapSessions = new MapSessionManager({
    maxSessions: positiveIntegerEnv('CESIUM_MAX_MAP_SESSIONS', DEFAULT_MAP_SESSION_LIMIT, env),
    checkpointLimit: positiveIntegerEnv('CESIUM_MAX_SCENE_CHECKPOINTS', DEFAULT_SCENE_CHECKPOINT_LIMIT, env),
    ...(sessionTtlMs !== undefined ? { ttlMs: sessionTtlMs } : {}),
    historyTtlMs,
    ...(mapSessionPersistence ? { persistence: mapSessionPersistence } : {}),
    onSessionDeleted: sessionId => {
      assetStore.deleteSession(sessionId)
      viewerSessionCredentials.delete(sessionId)
    },
    ...(options.onSessionDeleteError
      ? { onSessionDeleteError: options.onSessionDeleteError }
      : {}),
  })

  let hydratePromise: Promise<void> | undefined
  const hydrate = (): Promise<void> => {
    if (!redisStateClient) return Promise.resolve()
    hydratePromise ??= (async () => {
      await redisStateClient.connect()
      await assetStore.hydrate?.()
      await mapSessions.hydratePersistence()
      if (pendingMigration && migrationMarker) {
        const tempMarker = `${migrationMarker}.${randomUUID()}.tmp`
        try {
          writeFileSync(tempMarker, JSON.stringify({ version: 1, completedAt: new Date().toISOString() }))
          renameSync(tempMarker, migrationMarker)
        } catch (error) {
          rmSync(tempMarker, { force: true })
          throw error
        }
      }
    })().catch(error => {
      hydratePromise = undefined
      throw error
    })
    return hydratePromise
  }

  const flushScene = async (): Promise<void> => {
    try {
      await assetStore.flush?.()
      await mapSessions.flushPersistence()
    } catch (error) {
      throw new ScenePersistenceError(error)
    }
  }

  let closePromise: Promise<void> | undefined
  const flushAndClose = (): Promise<void> => {
    closePromise ??= (async () => {
      try {
        await flushScene()
      } finally {
        await redisStateClient?.close()
      }
    })()
    return closePromise
  }

  return {
    assetStore,
    mapSessions,
    hydrate,
    flushScene,
    flushAndClose,
    viewerSessionCredentials,
    getViewerSessionCredential,
    ...(redisStateClient ? { redisStateClient } : {}),
    ...(redisRuntimeConfig ? { redisRuntimeConfig } : {}),
    ...(configuredStateDirectory ? { configuredStateDirectory } : {}),
  }
}
