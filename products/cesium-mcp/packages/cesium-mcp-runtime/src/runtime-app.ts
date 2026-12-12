/**
 * cesium-mcp-runtime — MCP Server for Cesium
 *
 * 通过标准 MCP 协议暴露 Cesium 操控工具，
 * 通过 WebSocket 桥接到浏览器中的 cesium-mcp-bridge 执行。
 *
 * 架构：
 *   AI Agent ←→ MCP Server (stdio) ←→ WebSocket ←→ Browser (cesium-mcp-bridge)
 *   Backend  ←→ HTTP POST /api/command  ←→ WebSocket ←→ Browser (cesium-mcp-bridge)
 */
import { toNodeHandler } from '@modelcontextprotocol/node'
import {
  createMcpHandler,
  McpServer,
} from '@modelcontextprotocol/server'
import type {
  CallToolResult,
  McpHttpHandler,
} from '@modelcontextprotocol/server'
import { WebSocketServer, WebSocket, type RawData } from 'ws'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { AsyncLocalStorage } from 'node:async_hooks'
import { existsSync, mkdirSync, readFileSync, realpathSync, createReadStream, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, isAbsolute, resolve, sep, extname } from 'node:path'
import { isBridgeFailure } from './tool-result.js'
import { resolveBrowserTarget } from './browser-session-router.js'
import { BrowserCommandGateway, BrowserCommandNotDispatchedError } from './browser-command-gateway.js'
import { createCesiumCatalogReader, type CesiumCatalogReader } from './default-layer-catalog.js'
import { errorCauseOf } from './error-cause.js'
import { signScopedPluginIdentity,verifyScopedPluginIdentity } from '@mcp-suite/control-contracts/plugin-identity'
import { bindNativeRequest,nativeViewerGrant,bindControlRequest, type ManagedRequestContext } from './map-control.js'
import { createRuntimeHeartbeat, introspectControlKey } from '@mcp-suite/control-client'
import { ManagedViewerAccess } from '@mcp-suite/map-connection/viewer-access'
import { ControlError, isAdapterAuthorized, isControlKey, isControlSessionId, scopedSessionId } from '@mcp-suite/map-connection/server'
import { authorizeHttp, checkNetworkRequest, createNetworkPolicy, requestCredential } from './network-policy.js'
import type { NetworkPolicy } from './network-policy.js'
import { getViewerHtml } from './viewer-html.js'
import {
  CESIUM_SESSION_HEADER,
  resolveMapRequestContext,
} from './map-request-context.js'
import { isValidMapSessionId } from './map-session-id.js'
import type { MapRequestContext } from './map-request-context.js'
import { parseBrowserMessage, type BrowserEventAck } from './browser-protocol.js'
import {
  MapSessionCapacityError,
} from './map-session.js'
import type { MapViewState, SessionLayerState } from './map-session.js'
import {
  DEFAULT_MAX_ASSET_UPLOAD_BYTES,
} from './asset-store.js'
import type { GeoJsonFeatureCollection, MapAssetStore } from './asset-store.js'
import { buildMapSessionRestorePayload } from './map-session-recovery.js'
import { convergeSessionRestoration } from './session-restore-convergence.js'
import { createRuntimeSessionServices, positiveIntegerEnv } from './runtime-session-services.js'
import { RuntimeLifecycle } from './runtime-lifecycle.js'
import {
  DEFAULT_BROWSER_EVENT_RATE_LIMIT,
  DEFAULT_BROWSER_EVENT_RATE_WINDOW_MS,
  FixedWindowRateLimiter,
} from './event-rate-limit.js'
import { RuntimeMetrics } from './runtime-metrics.js'
import {
  TOOLSETS,
  createRuntimeToolRegistry,
  createToolState,
  readToolsets,
  toolMeta,
  toolToToolset as TOOL_TO_TOOLSET,
} from './runtime-tool-registry.js'
import {
  registerRuntimeSessionToolDefinitions,
} from './runtime-session-tools.js'
import type { RuntimeSessionToolDependencies } from './runtime-session-tools.js'
import {
  registerRuntimeSpecialToolDefinitions,
} from './runtime-special-tools.js'
import type { RuntimeSpecialToolDependencies } from './runtime-special-tools.js'
import { buildRuntimeMcpServer } from './runtime-mcp-builder.js'
import type { BuildMcpServerOptions } from './runtime-mcp-builder.js'
import {
  createRuntimeMcpServer,
  registerRuntimeResources,
  resolveCesiumMcpAppViewerOrigin,
} from './runtime-mcp-resources.js'
import type { RuntimeResourceDependencies } from './runtime-mcp-resources.js'

import {
  AssetHttpError,
  readFetchBodyWithLimit,
  readJsonRequestBody,
} from './runtime-http-io.js'
import { createSceneHttpHandler } from './runtime-scene-http.js'
import { WorkStore, WorkStoreError } from './work-store.js'
import { WorkService } from './work-service.js'
import { createShareHttpHandler } from './share-http.js'
import {
  registerRuntimeWorkToolDefinitions,
} from './runtime-work-tools.js'

declare const __VERSION__: string
const RUNTIME_VERSION = typeof __VERSION__ === 'string' ? __VERSION__ : '0.0.0-dev'
const MAX_PORT_RETRIES = 10

// Redis owns its cross-process lease. Local file storage also needs a single
// owner when multiple Runtime apps are embedded in this one Node process.
const ownedStateDirectories = new Set<string>()

function localStateDirectory(env: NodeJS.ProcessEnv): string | undefined {
  const path = env.CESIUM_STATE_DIR?.trim()
  if (!path) return undefined
  mkdirSync(path, { recursive: true })
  const directory = realpathSync(path)
  if (ownedStateDirectories.has(directory)) {
    throw new Error('Another Runtime owns this CESIUM_STATE_DIR in the current process')
  }
  return directory
}

export interface RuntimeHttpServerOptions {
  maxWebSocketPayloadBytes?: number
  maxJsonBodyBytes?: number
  maxMcpBodyBytes?: number
  maxCommandBatchSize?: number
}

export interface RuntimeAppOptions {
  env?: NodeJS.ProcessEnv
  policy?: NetworkPolicy
  onFailure?: (error: unknown) => void
}

export function isViewerRequest(method: string | undefined, url: string | undefined): boolean {
  if (method !== 'GET') return false
  const path = new URL(url ?? '/', 'http://localhost').pathname
  return path === '/' || path === '/index.html'
}

export function createRuntimeApp(options: RuntimeAppOptions = {}) {
  const env = { ...(options.env ?? process.env) }
  const native=env.CESIUM_NATIVE_PLUGIN==='1'
  if(native){
    if(!env.MCP_RESOURCE_DATA_DIR||!isAbsolute(env.MCP_RESOURCE_DATA_DIR)||env.CESIUM_STATE_DIR||env.CESIUM_STATE_BACKEND?.trim().toLowerCase()==='redis'||env.CESIUM_VIEWER_DEV_ORIGIN||env.CESIUM_MCP_PUBLIC_ORIGIN)throw Error('Native Cesium requires platform storage and forbids legacy runtime overrides')
    env.CESIUM_STATE_DIR=env.MCP_RESOURCE_DATA_DIR
  }
  const WS_PORT = parseInt(env.CESIUM_WS_PORT ?? '9100')
  const networkPolicy = options.policy ?? createNetworkPolicy(env)

  function relayHeaders(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      ...(networkPolicy.token ? { Authorization: `Bearer ${networkPolicy.token}` } : {}),
    }
  }

  /** 按 sessionId 管理已连接的浏览器 */
  const DEFAULT_SESSION_ID = env.DEFAULT_SESSION_ID ?? 'default'
  if (isControlSessionId(DEFAULT_SESSION_ID)) throw new Error('DEFAULT_SESSION_ID uses the reserved control namespace')

  /** 浏览器主动事件的去重窗口。 */
  const runtimeMetrics = new RuntimeMetrics()

  const configuredBrowserEventRateLimit = Number(env.CESIUM_BROWSER_EVENT_RATE_LIMIT)
  const browserEventRateLimit = Number.isInteger(configuredBrowserEventRateLimit)
    && configuredBrowserEventRateLimit > 0
    ? configuredBrowserEventRateLimit
    : DEFAULT_BROWSER_EVENT_RATE_LIMIT
  const configuredBrowserEventRateWindowMs = Number(env.CESIUM_BROWSER_EVENT_RATE_WINDOW_MS)
  const browserEventRateWindowMs = Number.isFinite(configuredBrowserEventRateWindowMs)
    && configuredBrowserEventRateWindowMs >= 100
    ? configuredBrowserEventRateWindowMs
    : DEFAULT_BROWSER_EVENT_RATE_WINDOW_MS

  function logRuntimeEvent(event: string, fields: Record<string, string | number | boolean | undefined>): void {
    console.error(`[cesium-mcp] ${JSON.stringify({ event, ...fields })}`)
  }

  const maxWebSocketPayloadBytes = positiveIntegerEnv(
    'CESIUM_WS_MAX_PAYLOAD_BYTES',
    32 * 1024 * 1024,
    env,
  )
  const maxHttpJsonBodyBytes = positiveIntegerEnv(
    'CESIUM_HTTP_JSON_MAX_BYTES',
    32 * 1024 * 1024,
    env,
  )
  const maxMcpHttpBodyBytes = positiveIntegerEnv(
    'CESIUM_MCP_HTTP_MAX_BYTES',
    32 * 1024 * 1024,
    env,
  )
  const maxPendingBrowserRequests = positiveIntegerEnv(
    'CESIUM_MAX_PENDING_BROWSER_REQUESTS',
    1024,
    env,
  )
  const maxCommandBatchSize = positiveIntegerEnv(
    'CESIUM_MAX_COMMAND_BATCH',
    100,
    env,
  )
  const browserGateway = new BrowserCommandGateway({
    defaultSessionId: DEFAULT_SESSION_ID,
    maxPendingRequests: maxPendingBrowserRequests,
  })
  const browserClients = browserGateway.clients

  const showMapConnectTimeoutMs = positiveIntegerEnv(
    'CESIUM_SHOW_MAP_CONNECT_TIMEOUT_MS',
    8_000,
    env,
  )
  const configuredCleanupIntervalMs = Number(env.CESIUM_SESSION_CLEANUP_INTERVAL_MS)
  const sessionCleanupIntervalMs = Number.isFinite(configuredCleanupIntervalMs) && configuredCleanupIntervalMs >= 1000
    ? configuredCleanupIntervalMs
    : 60_000
  const stateDirectory = localStateDirectory(env)
  const runtimeSessionServices = createRuntimeSessionServices({
    env: { ...env, CESIUM_AUTH_TOKEN: networkPolicy.token },
    onRedisLeaseLost: error => {
      logRuntimeEvent('redis.writer_lease_lost', { error: error.message })
      fail(error)
    },
    onSessionDeleteError: (sessionId, error) => {
      logRuntimeEvent('map_session.cleanup_failed', {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      })
    },
  })
  const {
    assetStore,
    mapSessions,
    viewerSessionCredentials,
    getViewerSessionCredential,
    flushScene,
  } = runtimeSessionServices
  // Work/share state is product-owned and deliberately independent from session TTLs.
  // Without CESIUM_STATE_DIR there is no durable Work store, and Work tools report that limitation.
  const workStore = stateDirectory
    ? new WorkStore({ directory: join(stateDirectory, 'works'), assetStore })
    : undefined
  const workService = workStore
    ? new WorkService({
        workStore,
        mapSessions,
        assetStore,
        control: networkPolicy.control,
        flushScene,
        ...(env.CESIUM_MCP_PUBLIC_ORIGIN?.trim() ? { publicBase: env.CESIUM_MCP_PUBLIC_ORIGIN.trim() } : {}),
      })
    : undefined
  const handleShareHttpRequest = createShareHttpHandler({
    ...(workStore ? { workStore } : {}),
    control: networkPolicy.control,
    ...(env.CESIUM_TIANDITU_TOKEN?.trim() ? { tiandituToken: env.CESIUM_TIANDITU_TOKEN.trim() } : {}),
  })

  const runtimeLifecycle = new RuntimeLifecycle(mapSessions, { flushAndClose: closeRuntimeResources }, {
    cleanupIntervalMs: sessionCleanupIntervalMs,
    onCleanup: removed => console.error(`[map-session] cleaned up ${removed} expired session(s)`),
    onCleanupError: error => logRuntimeEvent('map_session.cleanup_failed', {
      error: error instanceof Error ? error.message : String(error),
    }),
    signals: false,
  })

  let _relayPort = 0 // >0 means relay mode: forward commands to an existing instance
  let _runtimeHttpPort = WS_PORT

  /** Application-level browser session context for one MCP HTTP request. */
  const _httpSessionStore = new AsyncLocalStorage<MapRequestContext>()
  const controlContext = new AsyncLocalStorage<ManagedRequestContext>()
  const registry = createRuntimeToolRegistry(env.CESIUM_LOCALE, () => controlContext.getStore()?.sessionId)

  function resolveWorkSpaceId(): string {
    const grant = controlContext.getStore()?.grant
    if (grant?.spaceId) return grant.spaceId
    if (!workStore) throw new WorkStoreError(503, '作品持久化未配置：需要设置 CESIUM_STATE_DIR')
    const configuredSpace = env.CESIUM_WORK_SPACE_ID?.trim()
    return configuredSpace || workStore.localSpaceId
  }
  const { toolDefs: _toolDefs } = registry
  const { sets: _configuredToolsets, all: allToolsets } = readToolsets(env.CESIUM_TOOLSETS)
  const configuredToolState = createToolState(_configuredToolsets)

  function resolveRequestSessionId(paramSessionId?: string): string | undefined {
    const requestContext = _httpSessionStore.getStore()
    if (requestContext?.bound && paramSessionId && paramSessionId !== requestContext.sessionId) {
      throw new Error(
        `Bound browser session ${requestContext.sessionId} cannot be overridden by tool sessionId ${paramSessionId}`,
      )
    }
    return requestContext?.bound
      ? requestContext.sessionId
      : paramSessionId ?? requestContext?.sessionId
  }

  function resolveMapSessionId(paramSessionId?: string): string {
    const requestedSessionId = resolveRequestSessionId(paramSessionId)
    if (requestedSessionId) return requestedSessionId
    return resolveBrowserTarget(
      browserClients,
      undefined,
      DEFAULT_SESSION_ID,
      WebSocket.OPEN,
    ).sessionId ?? DEFAULT_SESSION_ID
  }

  function isGeoJsonFeatureCollection(value: unknown): value is GeoJsonFeatureCollection {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false
    const record = value as Record<string, unknown>
    return record.type === 'FeatureCollection' && Array.isArray(record.features)
  }


  const DEFAULT_STAGED_GEOJSON_COLOR = '#3B82F6'

  async function persistGeoJsonForBrowser(
    params: Record<string, unknown>,
  ): Promise<unknown> {
    if (!isGeoJsonFeatureCollection(params.data)) {
      throw new Error('persistGeoJsonForBrowser requires a GeoJSON FeatureCollection')
    }
    const geoJson = params.data
    const paramSessionId = typeof params.sessionId === 'string'
      ? params.sessionId
      : undefined
    const sessionId = resolveMapSessionId(paramSessionId)
    const layerId = typeof params.id === 'string' && params.id
      ? params.id
      : undefined
    const layerName = typeof params.name === 'string' && params.name
      ? params.name
      : layerId ?? 'GeoJSON resource'
    const asset = assetStore.createGeoJsonArtifact({
      sessionId,
      fileName: `${layerName.replace(/[^\p{L}\p{N}._-]+/gu, '_').slice(0, 120) || 'resource'}.geojson`,
      geoJson,
    })
    try {
      const eventId = `asset_resource_${asset.assetId}`
      mapSessions.applyBrowserEvent(sessionId, {
        eventId,
        type: 'asset.uploaded',
        payload: {
          assetId: asset.assetId,
          name: asset.name,
          format: asset.format,
          mimeType: asset.mimeType,
          size: asset.size,
          metadata: asset.metadata,
        },
      })
    } catch (error) {
      assetStore.delete(sessionId, asset.assetId)
      throw error
    }

    const layerIdToLoad = layerId ?? stableAssetLayerId(asset.assetId)
    const style = params.style && typeof params.style === 'object'
      ? params.style as Record<string, unknown>
      : undefined
    const labelField = typeof params.labelField === 'string'
      ? params.labelField
      : undefined
    const labelStyle = params.labelStyle && typeof params.labelStyle === 'object'
      ? params.labelStyle as Record<string, unknown>
      : undefined
    const cluster = params.cluster && typeof params.cluster === 'object'
      ? params.cluster as SessionLayerState['cluster']
      : undefined
    const color = typeof style?.color === 'string'
      ? style.color
      : DEFAULT_STAGED_GEOJSON_COLOR
    const stagedResult = () => ({
      success: true,
      data: {
        id: layerIdToLoad,
        name: layerName,
        type: 'GeoJSON',
        visible: true,
        color,
        dataRefId: asset.assetId,
      },
      message: 'Layer staged in the map session and will be restored when the Viewer connects.',
    })
    const stageForRestore = async () => {
      mapSessions.upsertLayer(sessionId, {
        id: layerIdToLoad,
        name: layerName,
        type: 'GeoJSON',
        visible: true,
        color,
        dataRefId: asset.assetId,
        ...(style ? { style } : {}),
        ...(labelField ? { labelField } : {}),
        ...(labelStyle ? { labelStyle } : {}),
        ...(cluster ? { cluster } : {}),
      })
      await flushScene()
      return stagedResult()
    }

    if (!(await isBrowserSessionConnected(sessionId))) {
      return stageForRestore()
    }

    return sendToBrowser('session.loadAssetLayer', {
      sessionId,
      assetId: asset.assetId,
      assetPath: `/api/assets/${encodeURIComponent(asset.assetId)}/data.geojson?session=${encodeURIComponent(sessionId)}`,
      layerId: layerIdToLoad,
      name: layerName,
      ...(style ? { style } : {}),
      ...(labelField ? { labelField } : {}),
      ...(labelStyle ? { labelStyle } : {}),
      ...(cluster ? { cluster } : {}),
      ...(typeof params.autoFlyTo === 'boolean' ? { autoFlyTo: params.autoFlyTo } : {}),
      reportEvent: true,
    }).then(async result => {
      if (!isBridgeFailure(result)) await flushScene()
      return result
    }).catch(error => {
      if (error instanceof BrowserCommandNotDispatchedError) {
        // The Viewer can disappear between the connectivity check above and
        // dispatch. Keep the asset + desired layer state instead of turning a
        // transient UI lifecycle race into an MCP failure. The next Viewer
        // handshake restores this layer from MapSession state.
        return stageForRestore()
      }
      throw error
    })
  }

  function sendToBrowser(action: string, params: Record<string, unknown>, timeoutMs = 30000): Promise<unknown> {
    if (action === 'addGeoJsonLayer' && isGeoJsonFeatureCollection(params.data)) {
      try {
        return persistGeoJsonForBrowser(params)
      } catch (error) {
        return Promise.reject(error)
      }
    }
    const startedAt = Date.now()
    // Extract sessionId from params for multi-browser routing (transparent to tool handlers)
    const { sessionId: paramSessionId, ...cleanParams } = params as { sessionId?: string; [k: string]: unknown }
    let sessionId: string | undefined
    let routedSessionId: string | undefined
    let routedRequestId: string | undefined

    const complete = (result: unknown): unknown => {
      const latencyMs = Date.now() - startedAt
      const succeeded = !isBridgeFailure(result)
      runtimeMetrics.recordCommand(latencyMs, succeeded)
      logRuntimeEvent(succeeded ? 'command.completed' : 'command.failed', {
        action,
        sessionId: routedSessionId ?? sessionId,
        requestId: routedRequestId,
        latencyMs,
      })
      return result
    }
    const fail = (error: unknown): never => {
      const latencyMs = Date.now() - startedAt
      runtimeMetrics.recordCommand(latencyMs, false)
      logRuntimeEvent('command.failed', {
        action,
        sessionId: routedSessionId ?? sessionId,
        requestId: routedRequestId,
        latencyMs,
      })
      throw error
    }

    try {
      sessionId = resolveRequestSessionId(paramSessionId)
    } catch (error) {
      try { fail(error) } catch (failed) { return Promise.reject(failed) }
    }
    if (_relayPort > 0) {
      return _sendViaRelay(action, cleanParams, timeoutMs, sessionId).then(complete, fail)
    }
    return browserGateway.request(action, cleanParams, {
      sessionId,
      timeoutMs,
      onDispatch: (targetSessionId, requestId) => {
        routedSessionId = targetSessionId
        routedRequestId = requestId
      },
    }).then(async ({ result, sessionId: targetSessionId, requestId }) => {
      if (recordSuccessfulLayerCommand(targetSessionId, requestId, action, cleanParams, result)) {
        await flushScene()
      }
      return complete(result)
    }).catch(fail)
  }

  function asRecord(value: unknown): Record<string, unknown> | undefined {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? value as Record<string, unknown>
      : undefined
  }

  function readBridgeData(value: unknown): unknown {
    const envelope = asRecord(value)
    if (!envelope) return undefined
    if (envelope.success === false) {
      throw new Error(typeof envelope.error === 'string' ? envelope.error : 'Browser command failed')
    }
    return envelope.data
  }

  function stableAssetLayerId(assetId: string): string {
    return `asset-layer:${assetId}`
  }

  const runtimeSessionToolDependencies: RuntimeSessionToolDependencies = {
    defaultSessionId: DEFAULT_SESSION_ID,
    browserClients,
    mapSessions,
    assetStore,
    resolveMapSessionId,
    refreshMapSessionFromBrowser,
    isBrowserSessionConnected,
    sendToBrowser,
    stableAssetLayerId,
    flushScene,
    asRecord,
    readBridgeData,
  }

  function nativeViewerUrl():string|undefined{
    const scope=controlContext.getStore(),identity=scope?.identity
    if(!identity||!scope||!networkPolicy.nativeSecret)return
    const proof=signScopedPluginIdentity(networkPolicy.nativeSecret,{kind:'viewer',pluginId:identity.pluginId,keyId:identity.keyId,instance:identity.instance,sessionId:scope.sessionId,appOrigin:identity.appOrigin})
    const url=new URL('/__suite__/native/'+proof,identity.appOrigin)
    url.hash=new URLSearchParams({nativeTicket:scope.access.issue(scope.sessionId,scope.grant)}).toString()
    return url.href
  }
  const runtimeSpecialToolDependencies: RuntimeSpecialToolDependencies = {
    sendToBrowser,
    resolveMapSessionId,
    waitForBrowserSession,
    nativeViewerUrl,
    asRecord,
    readBridgeData,
    readFetchBodyWithLimit,
  }

  const runtimeResourceDependencies: RuntimeResourceDependencies = {
    defaultSessionId: DEFAULT_SESSION_ID,
    resolveRequestSessionId: () => resolveRequestSessionId(),
    resolveMapSessionId: () => resolveMapSessionId(),
    mapSessions,
    assetStore,
    sendToBrowser,
    nativeViewerUrl,
    viewerOrigin: () => controlContext.getStore()?.identity?.appOrigin??resolveCesiumMcpAppViewerOrigin(_relayPort || _runtimeHttpPort, env),
    getViewerSessionCredential: id => {
      if (!isControlSessionId(id)) return getViewerSessionCredential(id)
      const scope = controlContext.getStore()
      if (scope?.sessionId !== id) throw new Error('Viewer session is not authorized')
      return scope.access.issue(id, scope.grant)
    },
  }

  async function restoreMapSessionInBrowser(
    sessionId: string,
    sendReadyIfEmpty = false,
  ): Promise<void> {
    const readPayload = () => {
      const state = mapSessions.get(sessionId)
      if (!state) return undefined
      const persisted = buildMapSessionRestorePayload(state, assetStore)
      return persisted ?? (sendReadyIfEmpty
        ? { revision: state.revision, notes: [], layers: [] }
        : undefined)
    }
    const restored = await convergeSessionRestoration(readPayload, async payload => {
      const result = await sendToBrowser('session.restoreState', { sessionId, ...payload }, 30000)
      if (isBridgeFailure(result)) {
        throw new Error(`Browser restoration failed: ${JSON.stringify(result)}`)
      }
    })
    if (restored.attempts > 0) {
      console.error(`[map-session] restored browser state: session=${sessionId}, revision=${restored.revision}, attempts=${restored.attempts}`)
    }
  }

  const RESTORABLE_ASSET_LAYER_ACTIONS = new Set([
    'addHeatmap',
    'addFlowLineLayer',
    'addBarChartLayer',
    'addPulsePointLayer',
    'addProportionalSymbolLayer',
    'addExtrudedPolygonLayer',
  ])

  function recordRestorableVisualizationLayer(
    sessionId: string,
    requestId: string,
    action: string,
    params: Record<string, unknown>,
    result: unknown,
  ): boolean {
    if (!RESTORABLE_ASSET_LAYER_ACTIONS.has(action) || !isGeoJsonFeatureCollection(params.data)) {
      return false
    }
    const resultData = asRecord(readBridgeData(result))
    const layerId = typeof resultData?.id === 'string'
      ? resultData.id
      : typeof params.id === 'string'
        ? params.id
        : undefined
    if (!layerId) {
      throw new Error(`Browser rendered ${action} without a recoverable layer ID`)
    }

    const layerName = typeof resultData?.name === 'string'
      ? resultData.name
      : typeof params.name === 'string'
        ? params.name
        : layerId
    const restoreParams = Object.fromEntries(
      Object.entries(params).filter(([key]) => key !== 'data' && key !== 'sessionId'),
    )

    let asset: ReturnType<MapAssetStore['createGeoJsonArtifact']>
    try {
      asset = assetStore.createGeoJsonArtifact({
        sessionId,
        fileName: `${layerName.replace(/[^\p{L}\p{N}._-]+/gu, '_').slice(0, 120) || 'visualization'}.geojson`,
        geoJson: params.data,
      })
    } catch (error) {
      throw new Error(`Browser rendered ${action} (${layerId}), but recoverable asset creation failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    try {
      mapSessions.registerVisualizationLayer(
        sessionId,
        `asset_visualization_${requestId}_${asset.assetId}`,
        {
          assetId: asset.assetId,
          name: asset.name,
          format: asset.format,
          mimeType: asset.mimeType,
          size: asset.size,
          metadata: asset.metadata,
        },
        {
          id: layerId,
          name: layerName,
          ...(typeof resultData?.type === 'string' ? { type: resultData.type } : {}),
          ...(typeof resultData?.visible === 'boolean' ? { visible: resultData.visible } : { visible: true }),
          ...(typeof resultData?.color === 'string' ? { color: resultData.color } : {}),
          dataRefId: asset.assetId,
          loadOptions: {
            restoreAction: action,
            restoreParams,
          },
        },
      )
      return true
    } catch (error) {
      try {
        assetStore.delete(sessionId, asset.assetId)
      } catch (cleanupError) {
        logRuntimeEvent('map_session.asset_rollback_failed', {
          sessionId,
          assetId: asset.assetId,
          error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
        })
      }
      throw new Error(
        `Browser rendered ${action} (${layerId}), but map session registration failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  function recordSuccessfulLayerCommand(
    sessionId: string,
    requestId: string,
    action: string,
    params: Record<string, unknown>,
    result: unknown,
  ): boolean {
    const envelope = asRecord(result)
    if (envelope?.success === false) return false
    if (recordRestorableVisualizationLayer(sessionId, requestId, action, params, result)) return true
    const entityTypeToPrefix: Record<string, string> = {
      addMarker: 'marker', addPolyline: 'polyline',
      addPolygon: 'polygon', addModel: 'model',
    }
    if (action in entityTypeToPrefix) {
      const entityId = asRecord(readBridgeData(result))?.entityId
      if (typeof entityId !== 'string' || !entityId) {
        throw new Error(`Browser rendered ${action} without a recoverable entity ID`)
      }
      const layerId = `${entityTypeToPrefix[action]}_${entityId}`
      mapSessions.recordSceneEntityCreated(sessionId, {
        entityId,
        layerId,
        action: action as 'addMarker' | 'addPolyline' | 'addPolygon' | 'addModel',
        createParams: Object.fromEntries(Object.entries(params).filter(([key]) => key !== 'sessionId' && key !== 'entityId')),
      })
      return true
    }
    if (action === 'updateEntity' && typeof params.entityId === 'string') {
      mapSessions.recordSceneEntityUpdated(sessionId, params.entityId,
        Object.fromEntries(Object.entries(params).filter(([key]) => key !== 'entityId' && key !== 'sessionId')))
      return true
    }
    if (action === 'removeEntity' && typeof params.entityId === 'string') {
      mapSessions.recordSceneEntityRemoved(sessionId, params.entityId)
      return true
    }

    let type: 'layer.visibilityChanged' | 'layer.styleChanged' | 'layer.removed' | 'layers.cleared' | undefined
    let payload: Record<string, unknown> | undefined
    if (
      action === 'setLayerVisibility'
      && typeof params.id === 'string'
      && typeof params.visible === 'boolean'
    ) {
      type = 'layer.visibilityChanged'
      payload = { layerId: params.id, visible: params.visible }
    } else if (action === 'updateLayerStyle' && typeof params.layerId === 'string') {
      const style = Object.fromEntries(
        ['labelStyle', 'layerStyle', 'imageryStyle', 'primitiveStyle', 'heatmapStyle', 'clusterStyle', 'trajectoryStyle', 'flowStyle', 'barStyle', 'pulseStyle', 'symbolStyle', 'extrusionStyle', 'tileStyle']
          .filter(key => params[key] !== undefined)
          .map(key => [key, params[key]]),
      )
      if (Object.keys(style).length > 0) {
        type = 'layer.styleChanged'
        payload = { layerId: params.layerId, style }
      }
    } else if (action === 'removeLayer' && typeof params.id === 'string') {
      type = 'layer.removed'
      payload = { layerId: params.id }
    } else if (action === 'clearAll') {
      type = 'layers.cleared'
      payload = {}
    }

    if (!type || !payload) return false
    mapSessions.applyBrowserEvent(sessionId, {
      eventId: `command_${requestId}`,
      type,
      payload,
    })
    return true
  }

  function parseViewState(value: unknown): MapViewState | undefined {
    const view = asRecord(value)
    if (!view) return undefined
    const fields = ['longitude', 'latitude', 'height', 'heading', 'pitch', 'roll'] as const
    if (fields.some(field => typeof view[field] !== 'number')) return undefined
    return {
      longitude: view.longitude as number,
      latitude: view.latitude as number,
      height: view.height as number,
      heading: view.heading as number,
      pitch: view.pitch as number,
      roll: view.roll as number,
      ...(
        view.sceneMode === '2D' || view.sceneMode === '3D'
          ? { sceneMode: view.sceneMode }
          : {}
      ),
      ...(
        Array.isArray(view.bounds)
        && view.bounds.length === 4
        && view.bounds.every(value => typeof value === 'number')
          ? { bounds: view.bounds as [number, number, number, number] }
          : {}
      ),
    }
  }

  function parseLayerStates(value: unknown): SessionLayerState[] | undefined {
    const data = asRecord(value)
    if (!data || !Array.isArray(data.layers)) return undefined
    const layers: SessionLayerState[] = []
    for (const candidate of data.layers) {
      const layer = asRecord(candidate)
      if (!layer || typeof layer.id !== 'string') continue
      layers.push({
        id: layer.id,
        ...(typeof layer.name === 'string' ? { name: layer.name } : {}),
        ...(typeof layer.type === 'string' ? { type: layer.type } : {}),
        ...(typeof layer.visible === 'boolean' ? { visible: layer.visible } : {}),
        ...(typeof layer.color === 'string' ? { color: layer.color } : {}),
        ...(typeof layer.dataRefId === 'string' ? { dataRefId: layer.dataRefId } : {}),
      })
    }
    return layers
  }

  async function refreshMapSessionFromBrowser(sessionId: string): Promise<string[]> {
    const ws = browserClients.get(sessionId)
    if (ws?.readyState !== WebSocket.OPEN) return []

    const warnings: string[] = []
    const revision = mapSessions.getOrCreate(sessionId).revision
    try {
      const view = parseViewState(readBridgeData(await sendToBrowser('getView', { sessionId })))
      if (view) mapSessions.updateView(sessionId, view, revision)
      else warnings.push('Browser returned an invalid view state')
    } catch (error) {
      warnings.push(`Could not refresh view: ${error instanceof Error ? error.message : String(error)}`)
    }

    try {
      const layers = parseLayerStates(readBridgeData(await sendToBrowser('listLayers', { sessionId })))
      if (layers) mapSessions.reconcileObservedLayers(sessionId, layers, revision)
      else warnings.push('Browser returned an invalid layer list')
    } catch (error) {
      warnings.push(`Could not refresh layers: ${error instanceof Error ? error.message : String(error)}`)
    }

    return warnings
  }

  async function isBrowserSessionConnected(sessionId: string): Promise<boolean> {
    if (_relayPort <= 0) {
      return browserClients.get(sessionId)?.readyState === WebSocket.OPEN
    }
    try {
      const response = await fetch(
        `http://127.0.0.1:${_relayPort}/api/status`,
        {
          headers: relayHeaders(),
          signal: AbortSignal.timeout(1_000),
        },
      )
      if (!response.ok) return false
      const payload = await response.json() as {
        sessions?: unknown
      }
      return Array.isArray(payload.sessions)
        && payload.sessions.includes(sessionId)
    } catch {
      return false
    }
  }

  /** Availability for browser tools requires restoration, not just a live socket. */
  async function isBrowserSessionReady(sessionId: string): Promise<boolean> {
    if (_relayPort <= 0) {
      return browserClients.get(sessionId)?.readyState === WebSocket.OPEN
        && browserGateway.phase(sessionId) === 'ready'
    }
    try {
      const response = await fetch(`http://127.0.0.1:${_relayPort}/api/status`, {
        headers: relayHeaders(),
        signal: AbortSignal.timeout(1_000),
      })
      if (!response.ok) return false
      const status = await response.json() as { readiness?: Record<string, unknown> }
      return status.readiness?.[sessionId] === 'ready'
    } catch {
      return false
    }
  }

  async function waitForBrowserSession(
    sessionId: string,
    timeoutMs = showMapConnectTimeoutMs,
  ): Promise<{ connected: boolean; waitedMs: number }> {
    const startedAt = Date.now()
    while (Date.now() - startedAt < timeoutMs) {
      if (await isBrowserSessionReady(sessionId)) {
        return {
          connected: true,
          waitedMs: Date.now() - startedAt,
        }
      }
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    return {
      connected: await isBrowserSessionReady(sessionId),
      waitedMs: Date.now() - startedAt,
    }
  }

  /** 将命令推送到指定 session 的浏览器（fire-and-forget，不等待响应） */
  function pushToBrowser(sessionId: string | undefined, command: { action: string; params: Record<string, unknown> }): boolean {
    if (_relayPort > 0) {
      _pushViaRelay(sessionId, command)
      return true
    }
    return browserGateway.push(sessionId, command)
  }

  /** Relay mode: forward sendToBrowser via HTTP POST to existing instance */
  async function _sendViaRelay(action: string, params: Record<string, unknown>, timeoutMs: number, sessionId?: string): Promise<unknown> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const resp = await fetch(`http://127.0.0.1:${_relayPort}/api/relay`, {
        method: 'POST',
        headers: relayHeaders(),
        body: JSON.stringify({ action, params, sessionId }),
        signal: controller.signal,
      })
      const data = await resp.json() as { ok: boolean; result?: unknown; error?: string }
      if (!data.ok) throw new Error(data.error ?? 'Relay failed')
      return data.result
    } catch (err: unknown) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw new Error(`浏览器响应超时（${timeoutMs}ms, via relay）`)
      }
      throw err
    } finally {
      clearTimeout(timer)
    }
  }

  /** Relay mode: forward pushToBrowser via HTTP POST to existing instance */
  function _pushViaRelay(sessionId: string | undefined, command: { action: string; params: Record<string, unknown> }) {
    fetch(`http://127.0.0.1:${_relayPort}/api/command`, {
      method: 'POST',
      headers: relayHeaders(),
      body: JSON.stringify({ sessionId, command }),
    }).catch(() => { /* fire-and-forget */ })
  }

  // Server-side tools: handlers run on Node.js, NOT forwarded to browser bridge
  const SERVER_SIDE_TOOLS = new Set(['geocode'])
  const INTERNAL_RELAY_ACTIONS = new Set([
    'session.loadAssetLayer',
    'session.requestInteraction',
    'session.restoreState',
    'session.exportSelectedFeatures',
  ])

  class ToolInputError extends Error {}

  async function _validateRegisteredToolInput(
    action: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const def = _toolDefs.get(action)
    if (!def) throw new ToolInputError(`Unknown Cesium command "${action}"`)
    const validated = await def.inputSchema['~standard'].validate(params)
    if (validated.issues) {
      throw new ToolInputError(
        `Invalid ${action} input: ${validated.issues.map(issue => issue.message).join('; ')}`,
      )
    }
    return validated.value as Record<string, unknown>
  }

  function _unwrapToolResult(action: string, mcpResult: CallToolResult): unknown {
    if (mcpResult.isError) {
      const text = mcpResult.content.find(item => item.type === 'text')?.text
      throw new Error(text || `${action} failed`)
    }
    if (mcpResult.structuredContent !== undefined) return mcpResult.structuredContent
    const firstContent = mcpResult.content[0]
    const text = firstContent?.type === 'text' ? firstContent.text : undefined
    if (text) {
      try { return JSON.parse(text) } catch { return text }
    }
    return mcpResult
  }

  async function _invokeRegisteredTool(action: string, params: Record<string, unknown>): Promise<unknown> {
    const validatedParams = await _validateRegisteredToolInput(action, params)
    return _invokeValidatedRegisteredTool(action, validatedParams)
  }

  async function _invokeValidatedRegisteredTool(
    action: string,
    validatedParams: Record<string, unknown>,
  ): Promise<unknown> {
    const def = _toolDefs.get(action)
    if (!def) throw new ToolInputError(`Unknown Cesium command "${action}"`)
    return _unwrapToolResult(action, await def.invoke(validatedParams))
  }

  const handleSceneHttpRequest = createSceneHttpHandler({
    sessionTools: runtimeSessionToolDependencies,
    maxHttpJsonBodyBytes,
    logRuntimeEvent,
    isLocalViewerReady: sessionId => browserGateway.phase(sessionId) === 'ready',
    restoreMapSessionInBrowser,
  })

  function viewerCounts() {
    const connected = [...browserClients.entries()].filter(([, ws]) => ws.readyState === WebSocket.OPEN)
    return { viewerConnected:connected.length, viewerReady:connected.filter(([id]) => browserGateway.phase(id) === 'ready').length }
  }

  /** HTTP 请求处理：POST /api/command */
  async function handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    policy: NetworkPolicy,
    maxJsonBodyBytes = maxHttpJsonBodyBytes,
    maxCommandBatch = maxCommandBatchSize,
    viewerAccess?: ManagedViewerAccess,
    readCatalog?: CesiumCatalogReader,
  ) {
    const requestPath = new URL(req.url ?? '/', 'http://localhost').pathname
    if(native){
      if(requestPath==='/health'&&req.method==='GET'){res.writeHead(200,{'Content-Type':'application/json'}).end('{"ok":true}');return}
      const proof=verifyScopedPluginIdentity(networkPolicy.nativeSecret!,req.headers['x-mcp-suite-viewer-scope'],'viewer-request')
      if(!proof||proof.pluginId!=='cesium.mcp'||!isControlSessionId(proof.sessionId)){res.writeHead(401).end();return}
      if(req.method==='GET'&&requestPath.startsWith('/cesium-static/')){
        const root=resolve(env.CESIUM_STATIC_DIR??'/suite/cesium-static')
        try{
          const path=realpathSync(resolve(root,decodeURIComponent(requestPath.slice('/cesium-static/'.length))))
          if(!path.startsWith(realpathSync(root)+sep)||!statSync(path).isFile())throw Error('Not an asset')
          const type:Record<string,string>={'.js':'application/javascript','.css':'text/css','.json':'application/json','.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.svg':'image/svg+xml','.wasm':'application/wasm','.webp':'image/webp','.ktx2':'image/ktx2'}
          res.writeHead(200,{'Content-Type':type[extname(path)]??'application/octet-stream','Content-Length':statSync(path).size,'Cache-Control':'private, max-age=3600'})
          createReadStream(path).on('error',()=>res.destroy()).pipe(res)
        }catch{res.writeHead(404).end()}
        return
      }
      if(!isViewerRequest(req.method,req.url)&&requestPath!=='/bridge.js'){
        const url=new URL(req.url??'/','http://localhost')
        const session=resolveMapRequestContext(url.href,typeof req.headers['x-cesium-session-id']==='string'?req.headers['x-cesium-session-id']:undefined)
        if(!session.context||session.error||!nativeViewerGrant(req,policy,viewerAccess,session.context.sessionId)||!await viewerAccess?.allows(session.context.sessionId,requestCredential(req))){
          res.writeHead(401).end();return
        }
        // Only session-scoped Viewer APIs. Do not expose relay, command or proxy.
        if(!['/api/default-layers','/api/works'].includes(requestPath)&&!requestPath.startsWith('/api/assets/')&&!requestPath.startsWith('/api/sessions/')){
          res.writeHead(404).end();return
        }
      }
    }

    if (requestPath === '/api/control/v1/status') {
      if (!authorizeHttp(req, res, { ...policy, token: undefined })) return
      res.setHeader('Cache-Control', 'no-store')
      if (!policy.control || req.method !== 'GET') { res.writeHead(404).end(); return }
      if (!isAdapterAuthorized(policy.control, req.headers.authorization)) { res.writeHead(401).end(); return }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        product: 'cesium', ...viewerCounts(),
      }))
      return
    }
    const catalogRequest = requestPath === '/api/default-layers'
    const scopedViewerTokens: string[] = []
    if (catalogRequest || requestPath.startsWith('/api/assets/') || requestPath.startsWith('/api/sessions/') || requestPath.startsWith('/api/works')) {
      const resolved = resolveMapRequestContext(
        `http://localhost${req.url ?? '/'}`,
        typeof req.headers['x-cesium-session-id'] === 'string'
          ? req.headers['x-cesium-session-id']
          : undefined,
      )
      const sessionId = resolved.context?.sessionId
      if (catalogRequest && req.method !== 'OPTIONS' && (!sessionId || resolved.error || Array.isArray(req.headers['x-cesium-session-id']) ||
          new URL(req.url!, 'http://localhost').searchParams.getAll('session').length > 1)) {
        res.writeHead(400).end(); return
      }
      if (catalogRequest && policy.control && sessionId && !isControlSessionId(sessionId) && req.method !== 'OPTIONS') {
        res.writeHead(403).end(); return
      }
      const supplied = requestCredential(req)
      if (sessionId && isControlSessionId(sessionId) && req.method !== 'OPTIONS') {
        try {
          if (!await viewerAccess?.allows(sessionId, supplied)) { res.writeHead(401).end(); return }
        } catch { res.writeHead(503).end(); return }
      }
      const token = sessionId
        ? (isControlSessionId(sessionId) ? supplied : viewerSessionCredentials.get(sessionId))
        : undefined
      if (token) scopedViewerTokens.push(token)
    }
    if (!authorizeHttp(req, res, policy, scopedViewerTokens)) return

    // CORS
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS')
    res.setHeader(
      'Access-Control-Allow-Headers',
      `Content-Type, Authorization, ${CESIUM_SESSION_HEADER}`,
    )

    if (req.method === 'OPTIONS') {
      res.writeHead(204)
      res.end()
      return
    }

    // Anonymous share page and token-gated read APIs. The token is checked by the share
    // handler against the control plane; no normal Viewer session or ticket is involved.
    const shareResult = await handleShareHttpRequest(req, res, requestPath)
    if (shareResult.handled) return

    function workRequestSession(): string {
      const resolved = resolveMapRequestContext(
        `http://localhost${req.url ?? '/'}`,
        typeof req.headers['x-cesium-session-id'] === 'string'
          ? req.headers['x-cesium-session-id']
          : undefined,
      )
      if (resolved.error || !resolved.context?.sessionId) {
        throw new AssetHttpError(400, resolved.error ?? `Work requests require ${CESIUM_SESSION_HEADER} or ?session=...`)
      }
      return resolved.context.sessionId
    }

    function workHttpSpaceId(sessionId: string): string {
      if (!workStore) throw new WorkStoreError(503, '作品持久化未配置：需要设置 CESIUM_STATE_DIR')
      const grant = viewerAccess?.grant(sessionId, requestCredential(req))
      if (grant?.spaceId) return grant.spaceId
      const configured = env.CESIUM_WORK_SPACE_ID?.trim()
      return configured || workStore.localSpaceId
    }

    function workRequestPublicBase(): string | undefined {
      if (env.CESIUM_MCP_PUBLIC_ORIGIN?.trim()) return undefined
      const host = req.headers.host
      return host ? `http://${host}` : undefined
    }

    function workHttpError(error: unknown): void {
      const status = error instanceof WorkStoreError
        ? error.status
        : error instanceof AssetHttpError
          ? error.status
          : error instanceof ControlError
            ? error.status
            : 500
      const message = error instanceof WorkStoreError || error instanceof AssetHttpError || error instanceof ControlError
        ? error.message
        : '作品服务暂时不可用'
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: message }))
    }

    if (requestPath === '/api/works') {
      try {
        if (!workStore) throw new WorkStoreError(503, '作品持久化未配置：需要设置 CESIUM_STATE_DIR')
        const sessionId = workRequestSession()
        if (req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify({ works: workStore.worksForSession(sessionId) }))
          return
        }
        if (req.method === 'POST') {
          if (!workService) throw new WorkStoreError(503, '作品持久化未配置：需要设置 CESIUM_STATE_DIR')
          const body = await readJsonRequestBody(req, 8 * 1024) as { title?: unknown; workId?: unknown }
          const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim() : undefined
          const workId = typeof body.workId === 'string' ? body.workId : undefined
          if (title && title.length > 120) throw new WorkStoreError(400, '作品标题不能超过 120 个字符')
          const saved = workService.save({
            spaceId: workHttpSpaceId(sessionId),
            sessionId,
            ...(workId ? { workId } : {}),
            ...(title ? { title } : {}),
            source: 'manual',
          })
          res.writeHead(201, { 'Content-Type': 'application/json' }).end(JSON.stringify(saved))
          return
        }
        res.writeHead(405, { Allow: 'GET, POST' }).end()
      } catch (error) {
        workHttpError(error)
      }
      return
    }

    const workShareMatch = requestPath.match(/^\/api\/works\/([^/]+)\/share$/)
    if (workShareMatch) {
      try {
        if (!workStore || !workService) throw new WorkStoreError(503, '作品持久化未配置：需要设置 CESIUM_STATE_DIR')
        if (req.method !== 'POST') {
          res.writeHead(405, { Allow: 'POST' }).end()
          return
        }
        let workId: string
        try { workId = decodeURIComponent(workShareMatch[1]!) } catch { throw new WorkStoreError(400, '无效的作品 ID') }
        const sessionId = workRequestSession()
        if (!workStore.hasVersionFromSession(workId, sessionId)) {
          throw new WorkStoreError(404, '作品不存在')
        }
        const body = await readJsonRequestBody(req, 8 * 1024) as { revision?: unknown; title?: unknown }
        const revision = typeof body.revision === 'number' ? body.revision : undefined
        const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim() : undefined
        const detail = workStore.get(workId, revision)
        const shared = await workService.share({
          spaceId: detail.work.spaceId,
          workId,
          ...(revision !== undefined ? { revision } : {}),
          ...(title ? { title } : {}),
          ...(workRequestPublicBase() ? { publicBase: workRequestPublicBase() } : {}),
        })
        res.writeHead(201, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ publicUrl: shared.publicUrl, revision: shared.revision, title: shared.title }))
      } catch (error) {
        workHttpError(error)
      }
      return
    }

    if (catalogRequest) {
      res.setHeader('Cache-Control', 'private, no-store')
      if (req.method !== 'GET') { res.writeHead(405, { Allow: 'GET, OPTIONS' }).end(); return }
      try {
        const published = await readCatalog!()
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(published))
      } catch (error) {
        const status = error instanceof ControlError ? error.status : 503
        // A managed reader already served its last authorized value for transient failure.
        res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'Cesium default layers unavailable', clear: Boolean(policy.control) }))
      }
      return
    }

    if (req.method === 'GET' && requestPath === '/api/metrics') {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
      })
      res.end(JSON.stringify(runtimeMetrics.snapshot({
        sessions: mapSessions.stats(),
        assets: assetStore.stats(),
      })))
      return
    }

    if (requestPath.startsWith('/api/assets/') || requestPath.startsWith('/api/sessions/')) {
      if (await handleSceneHttpRequest(req, res)) return
    }

    if (req.method === 'POST' && req.url?.startsWith('/api/command')) {
      try {
        const payload = await readJsonRequestBody(req, maxJsonBodyBytes) as {
          sessionId?: string
          commands?: Array<{ action: string; params: Record<string, unknown> }>
          command?: { action: string; params: Record<string, unknown> }
        }
        const sessionId = payload.sessionId
        const commands = Array.isArray(payload.commands) ? payload.commands : [payload.command]
        if (commands.length > maxCommandBatch) {
          throw new AssetHttpError(413, `Command batch exceeds ${maxCommandBatch} entries`)
        }

        if (sessionId !== undefined && !isValidMapSessionId(sessionId)) {
          throw new AssetHttpError(400, 'Invalid browser session')
        }

        if (isControlSessionId(sessionId) || commands.some(cmd => isControlSessionId(cmd?.params?.sessionId))) {
          throw new AssetHttpError(403, 'Reserved browser session')
        }
        let accepted = 0
        let sent = 0
        for (const cmd of commands) {
          if (!cmd) continue
          if (typeof cmd.action !== 'string' || !cmd.action) {
            throw new ToolInputError('Command action is required')
          }
          const validatedParams = await _validateRegisteredToolInput(cmd.action, cmd.params ?? {})
          if (SERVER_SIDE_TOOLS.has(cmd.action)) {
            accepted++
            void _invokeValidatedRegisteredTool(cmd.action, validatedParams).catch(error => {
              logRuntimeEvent('command.async_failed', {
                action: cmd.action,
                sessionId,
                error: error instanceof Error ? error.message : String(error),
              })
            })
          } else if (pushToBrowser(sessionId, { action: cmd.action, params: validatedParams })) {
            accepted++
            sent++
          }
        }

        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          ok: accepted === commands.length,
          accepted,
          sent,
          total: commands.length,
        }))
      } catch (error) {
        const status = error instanceof AssetHttpError ? error.status : 400
        const message = error instanceof Error ? error.message : 'Invalid JSON'
        res.writeHead(status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: message }))
      }
      return
    }

    // POST /api/relay — request-response command relay (used by secondary instances)
    if (req.method === 'POST' && req.url?.startsWith('/api/relay')) {
      let payload: { action: string; params: Record<string, unknown>; sessionId?: string }
      try {
        payload = await readJsonRequestBody(req, maxJsonBodyBytes) as typeof payload
      } catch (error) {
        const status = error instanceof AssetHttpError ? error.status : 400
        const message = error instanceof Error ? error.message : 'Invalid JSON'
        res.writeHead(status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: message }))
        return
      }
      try {
        const { action, params, sessionId } = payload
        if (typeof action !== 'string' || !action) {
          throw new ToolInputError('Command action is required')
        }
        if (sessionId !== undefined && !isValidMapSessionId(sessionId)) {
          throw new ToolInputError('Invalid browser session')
        }
        if (isControlSessionId(sessionId) || isControlSessionId(params?.sessionId)) {
          res.writeHead(403).end()
          return
        }
        let result: unknown
        if (_toolDefs.has(action)) {
          const routedParams = sessionId ? { ...(params ?? {}), sessionId } : (params ?? {})
          result = await _invokeRegisteredTool(action, routedParams)
        } else if (INTERNAL_RELAY_ACTIONS.has(action)) {
          const routedParams = sessionId ? { ...(params ?? {}), sessionId } : (params ?? {})
          result = await sendToBrowser(action, routedParams)
        } else {
          throw new ToolInputError(`Unknown Cesium command "${action}"`)
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, result }))
      } catch (err) {
        res.writeHead(err instanceof ToolInputError ? 400 : 200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }))
      }
      return
    }

    // GET /api/status — 连接状态
    if (req.method === 'GET' && req.url?.startsWith('/api/status')) {
      const sessions = Array.from(browserClients.keys()).filter(id => !isControlSessionId(id))
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        ok: true,
        server: 'cesium-mcp-runtime',
        sessions,
        connections: sessions.length,
        readiness: Object.fromEntries(sessions.map(sessionId => [
          sessionId,
          browserGateway.phase(sessionId),
        ])),
      }))
      return
    }

    // GET /api/tools — list enabled tools with JSON Schema
    if (req.method === 'GET' && req.url?.startsWith('/api/tools')) {
      // Support ?toolsets=view,layer filtering
      const parsedToolsUrl = new URL(req.url, 'http://localhost')
      const tsParam = parsedToolsUrl.searchParams.get('toolsets')?.trim()
      const allowedTools = tsParam
        ? new Set(tsParam.split(',').flatMap(s => TOOLSETS[s.trim()] ?? []))
        : null // null = no filter, show all enabled
      const tools: Array<{
        name: string
        description: string
        inputSchema: Record<string, unknown>
        outputSchema?: Record<string, unknown>
        _meta?: Record<string, unknown>
      }> = []
      for (const [name, definition] of _toolDefs.entries()) {
        if (allowedTools ? !allowedTools.has(name) : !configuredToolState.enabledTools.has(name)) continue
        const toolset = TOOL_TO_TOOLSET.get(name)
        const meta = toolMeta(name, toolset)
        tools.push({
          name,
          description: definition.description,
          inputSchema: definition.inputJsonSchema,
          ...(definition.outputJsonSchema
            ? { outputSchema: definition.outputJsonSchema }
            : {}),
          ...(meta ? { _meta: meta } : {}),
        })
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, tools }))
      return
    }

    // GET /proxy?url=... — CORS proxy for local resources
    if (req.method === 'GET' && req.url?.startsWith('/proxy')) {
      const parsed = new URL(req.url, `http://localhost:${WS_PORT}`)
      const targetUrl = parsed.searchParams.get('url')
      if (!targetUrl) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Missing ?url= parameter' }))
        return
      }
      try {
        const target = new URL(targetUrl)
        if (!['http:', 'https:'].includes(target.protocol)) {
          throw new AssetHttpError(400, 'Proxy target must use HTTP or HTTPS')
        }
        if (!policy.proxyAllowedOrigins.has(target.origin)) {
          throw new AssetHttpError(403, 'Proxy target origin is not allowlisted')
        }
        const proxyResp = await fetch(target, { redirect: 'manual' })
        if (proxyResp.status >= 300 && proxyResp.status < 400) {
          throw new AssetHttpError(502, 'Proxy redirects are not allowed')
        }
        const contentType = proxyResp.headers.get('content-type') || 'application/octet-stream'
        const buffer = Buffer.from(await readFetchBodyWithLimit(
          proxyResp,
          DEFAULT_MAX_ASSET_UPLOAD_BYTES,
        ))
        res.writeHead(proxyResp.status, {
          'Content-Type': contentType,
        })
        res.end(buffer)
      } catch (error) {
        const status = error instanceof AssetHttpError ? error.status : 502
        res.writeHead(status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      }
      return
    }

    // GET /bridge.js — serve the locally bundled cesium-mcp-bridge (so the viewer always
    // runs the dist shipped alongside this runtime, not a stale unpkg@latest)
    if (req.method === 'GET' && req.url === '/bridge.js') {
      const bundle = _findLocalBridgeBundle()
      if (bundle) {
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Cache-Control': 'no-store',
        })
        res.end(bundle)
        return
      }
      res.writeHead(404)
      res.end('// local bridge bundle not found')
      return
    }

    // GET / — serve built-in viewer page
    if (isViewerRequest(req.method, req.url)) {
      const devViewerOrigin = env.CESIUM_VIEWER_DEV_ORIGIN?.trim()
      const viteUpstream = req.headers['x-cesium-viewer-upstream'] === '1'
      if (devViewerOrigin && !viteUpstream) {
        try {
          const redirect = new URL(req.url ?? '/', devViewerOrigin)
          res.writeHead(307, {
            Location: redirect.toString(),
            'Cache-Control': 'no-store',
          })
          res.end()
          return
        } catch {
          // Invalid development origin falls back to the built-in production viewer.
        }
      }
      const token = env.CESIUM_ION_TOKEN || ''
      const html = getViewerHtml(token, Boolean(policy.token)||native, env.CESIUM_TIANDITU_TOKEN ?? '', native)
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(html)
      return
    }

    res.writeHead(404)
    res.end('Not Found')
  }

  /** Locate the bundled bridge IIFE shipped alongside this runtime (monorepo sibling or npm dep). Cached. */
  let _bridgeBundleCache: string | null | undefined
  function _findLocalBridgeBundle(): string | null {
    const cacheBundle = !env.CESIUM_VIEWER_DEV_ORIGIN
    if (cacheBundle && _bridgeBundleCache !== undefined) return _bridgeBundleCache
    const here = dirname(fileURLToPath(import.meta.url))
    const file = 'cesium-mcp-bridge.browser.global.js'
    const candidates = [
      // npm package: the Runtime ships the browser bundle in its own dist.
      join(here, file),
      // monorepo: runtime/dist → ../../cesium-mcp-bridge/dist
      join(here, '..', '..', 'cesium-mcp-bridge', 'dist', file),
      // npm install: node_modules/cesium-mcp-runtime/dist → node_modules/cesium-mcp-bridge/dist
      join(here, '..', '..', '..', 'cesium-mcp-bridge', 'dist', file),
      join(here, '..', 'node_modules', 'cesium-mcp-bridge', 'dist', file),
    ]
    for (const c of candidates) {
      if (existsSync(c)) {
        const bundle = readFileSync(c, 'utf-8')
        if (cacheBundle) _bridgeBundleCache = bundle
        return bundle
      }
    }
    if (cacheBundle) _bridgeBundleCache = null
    return null
  }

  /** Probe a port to check if a cesium-mcp-runtime instance is already running */
  async function _probeExistingInstance(port: number): Promise<boolean> {
    try {
      const resp = await fetch(`http://127.0.0.1:${port}/api/status`, { headers: relayHeaders(), signal: AbortSignal.timeout(1500) })
      if (!resp.ok) return false
      const data = await resp.json() as { server?: string }
      return data.server === 'cesium-mcp-runtime'
    } catch {
      return false
    }
  }

  /** Try to bind HTTP server to a specific port. Returns true on success. */
  function _tryListen(httpServer: ReturnType<typeof createServer>, port: number): Promise<boolean> {
    return new Promise(resolve => {
      const onError = (err: NodeJS.ErrnoException) => {
        httpServer.removeListener('listening', onListening)
        if (err.code === 'EADDRINUSE') resolve(false)
        else { console.error('[cesium-mcp-runtime] HTTP server error:', err.message); resolve(false) }
      }
      const onListening = () => {
        httpServer.removeListener('error', onError)
        resolve(true)
      }
      httpServer.once('error', onError)
      httpServer.once('listening', onListening)
      httpServer.listen(port, networkPolicy.host)
    })
  }

  function createHttpServer(options: RuntimeHttpServerOptions = {}, ownsApp = false) {
    if (viewerListener) throw new Error('This Runtime already has a Viewer listener')
    if (stopping) throw new Error('Runtime is shutting down')
    const policy = networkPolicy
    const commandBatchLimit = options.maxCommandBatchSize ?? maxCommandBatchSize
    if (!Number.isSafeInteger(commandBatchLimit) || commandBatchLimit < 1) {
      throw new Error('maxCommandBatchSize must be a positive safe integer')
    }
    const httpServer = createServer((req, res) => {
      if (new URL(req.url ?? '/', 'http://localhost').pathname === '/mcp') { serveMcp(req, res, options.maxMcpBodyBytes); return }
      accept(res, () => handleHttpRequest(
        req,
        res,
        policy,
        options.maxJsonBodyBytes ?? maxHttpJsonBodyBytes,
        commandBatchLimit, viewerAccess, readCatalog,
      ))
    })
    httpServers.add(httpServer)
    viewerListener = httpServer
    httpServer.once('listening', () => {
      const address = httpServer.address()
      if (address && typeof address !== 'string') _runtimeHttpPort = address.port
      // HTTP MCP is stateless. Viewer bindings and stored map sessions are not MCP transports.
      void start().then(() => {
        if (stopping || !httpServer.listening) return
        stopHeartbeat = createRuntimeHeartbeat(policy.control, 'cesium', () => ({
          mcpSessions: 0, inFlightRequests, ...viewerCounts(),
        }))
      }).catch(fail)
    })
    const wss = new WebSocketServer({
      server: httpServer,
      maxPayload: options.maxWebSocketPayloadBytes ?? maxWebSocketPayloadBytes,
      verifyClient: ({ req }, done) => {
        const authorize = async () => {
          await start()
          if (stopping || req.socket.destroyed) { done(false, 503, 'Runtime unavailable'); return }
          const connectionUrl = new URL(req.url ?? '/', 'http://localhost')
          const requestedSessionId = connectionUrl.searchParams.get('session')
          if (requestedSessionId !== null && !isValidMapSessionId(requestedSessionId)) {
            done(false, 400, 'Invalid browser session')
            return
          }
          const sessionId = requestedSessionId ?? 'default'
          const central = isControlSessionId(sessionId)
          const supplied = requestCredential(req, true)
          if(native&&(!nativeViewerGrant(req,policy,viewerAccess,sessionId,true)||req.headers.origin!=='http://'+req.headers.host)){done(false,401,'Native Viewer identity required');return}
          if (central && (!viewerAccess || !supplied)) {
            done(false, 401, 'Valid Viewer ticket required')
            return
          }
          const sessionCredential = central ? supplied : viewerSessionCredentials.get(sessionId)
          const error = checkNetworkRequest(
            req,
            policy,
            true,
            sessionCredential ? [sessionCredential] : [],
          )
          if (error) {
            done(false, error.status, error.message)
            return
          }
          if (!mapSessions.canAccept(sessionId)) {
            done(false, 503, 'Map session capacity reached')
            return
          }
          if (!central) { done(true); return }
          const allowed = await viewerAccess!.allows(sessionId, supplied)
          if (req.socket.destroyed) return
          if (stopping || !allowed || !viewerAccess!.admit(sessionId, supplied)) {
            done(false, 401, 'Valid Viewer ticket required')
            return
          }
          done(true)
        }
        void authorize().catch(() => { if (!req.socket.destroyed) done(false, 503, 'Runtime unavailable') })
      },
      handleProtocols: protocols => protocols.has('cesium-mcp') ? 'cesium-mcp' : false,
    })

    // A failed bind is reported on the HTTP server; fallback can dispose just this listener.
    wss.on('error', () => {})
    _setupWss(wss, readCatalog, viewerAccess)
    httpServer.once('close', () => {
      if (viewerListener === httpServer) viewerListener = undefined
      httpServers.delete(httpServer)
      stopHeartbeat()
      wss.close()
    })
    const closeHttp = httpServer.close.bind(httpServer)
    httpServer.close = (callback) => {
      const timeout = setTimeout(() => {
        for (const ws of wss.clients) ws.terminate()
        httpServer.closeAllConnections()
      }, 1000)
      timeout.unref()
      for (const ws of wss.clients) ws.close(1001, 'Runtime shutting down')
      return closeHttp(error => {
        clearTimeout(timeout)
        if (!ownsApp || stopping) { callback?.(error); return }
        void stop().then(() => callback?.(error), stopError => callback?.(stopError))
      })
    }
    httpServer.on('error', () => {
      if (!httpServer.listening && ownsApp) void stop().catch(logShutdownError)
    })
    return Object.assign(httpServer, { serveMcp: (req: IncomingMessage, res: ServerResponse) => serveMcp(req, res, options.maxMcpBodyBytes) })
  }

  function closeViewerListener(server: ReturnType<typeof createServer>): Promise<void> {
    return new Promise(resolve => server.close(() => resolve()))
  }

  async function startBrowserServer() {
    // Phase 1: check if target port is available
    const httpServer = createHttpServer()

    if (await _tryListen(httpServer, WS_PORT)) {
      console.error(`[cesium-mcp-runtime] HTTP + WebSocket server on http://localhost:${WS_PORT}`)
      console.error('[cesium-mcp-runtime] POST /api/command — 推送地图命令')
      console.error('[cesium-mcp-runtime] POST /api/relay   — 命令中继（request-response）')
      console.error('[cesium-mcp-runtime] GET  /api/status  — 连接状态')
      return
    }

    // Phase 2: port in use — check if it's another cesium-mcp-runtime
    await closeViewerListener(httpServer)
    if(native)throw Error('Native Cesium listener bind failed')
    if (await _probeExistingInstance(WS_PORT)) {
      _relayPort = WS_PORT
      _runtimeHttpPort = WS_PORT
      console.error(`[cesium-mcp-runtime] Port ${WS_PORT} occupied by existing cesium-mcp-runtime — relay mode enabled`)
      console.error(`[cesium-mcp-runtime] Commands will be forwarded to http://127.0.0.1:${WS_PORT}`)
      return
    }

    // Phase 3: port occupied by other service — try incremental ports
    for (let offset = 1; offset <= MAX_PORT_RETRIES; offset++) {
      const tryPort = WS_PORT + offset
      const altServer = createHttpServer()
      if (await _tryListen(altServer, tryPort)) {
        console.error(`[cesium-mcp-runtime] Port ${WS_PORT} occupied by another service, using port ${tryPort}`)
        console.error(`[cesium-mcp-runtime] HTTP + WebSocket server on http://localhost:${tryPort}`)
        return
      }
      await closeViewerListener(altServer)
    }

    console.error(`[cesium-mcp-runtime] Could not find available port (tried ${WS_PORT}-${WS_PORT + MAX_PORT_RETRIES}), WebSocket server disabled`)
  }

  function _setupWss(wss: WebSocketServer, readCatalog: CesiumCatalogReader, viewerAccess?: ManagedViewerAccess) {
    wss.on('connection', (ws: WebSocket, req: IncomingMessage) => {
      const connectionUrl = new URL(req.url ?? '/', 'http://localhost')
      const sessionId = connectionUrl.searchParams.get('session') ?? 'default'
      if (isControlSessionId(sessionId)) {
        if (!viewerAccess) { ws.close(1008,'Managed access unavailable'); return }
        ws.once('close', viewerAccess.watch(sessionId, requestCredential(req,true),
          () => ws.close(1008,'Viewer authorization ended')))
        if (ws.readyState !== WebSocket.OPEN) return
      }
      const isRuntimeViewer = connectionUrl.searchParams.get('client') === 'runtime-viewer-v1'
      const reportsReadiness = isRuntimeViewer && connectionUrl.searchParams.get('readiness') === '1'
      const notifyReadiness = () => {
        if (!reportsReadiness || ws.readyState !== WebSocket.OPEN || !browserGateway.owns(sessionId, ws)) return
        ws.send(JSON.stringify({
          jsonrpc: '2.0', method: 'session.readiness', params: { phase: browserGateway.phase(sessionId) },
        }))
      }
      try {
        mapSessions.setConnected(sessionId, true)
      } catch (error) {
        if (error instanceof MapSessionCapacityError) {
          ws.close(1013, 'map session capacity reached')
          return
        }
        throw error
      }
      console.error(`[ws] 浏览器连接: session=${sessionId}`)
      browserGateway.connect(sessionId, ws)
      const eventRateLimiter = new FixedWindowRateLimiter({
        maxEvents: browserEventRateLimit,
        windowMs: browserEventRateWindowMs,
      })

      let readingCatalog = false
      ws.on('message', (raw: RawData) => {
        if (stopping || !browserGateway.owns(sessionId, ws)) return
        const parsed = parseBrowserMessage(raw.toString())
        if (parsed.kind === 'response') {
          const settled = browserGateway.settle(ws, parsed.message)
          if (
            !settled
            && parsed.message.id?.startsWith('push_')
            && (parsed.message.error || isBridgeFailure(parsed.message.result))
          ) {
            logRuntimeEvent('command.push_failed', {
              sessionId,
              requestId: parsed.message.id,
              error: parsed.message.error
                ? JSON.stringify(parsed.message.error)
                : JSON.stringify(parsed.message.result),
            })
          }
          return
        }

        if (parsed.kind === 'catalog') {
          const respond = (reply: object) => {
            // Recheck after the async read: replacing/revoking the socket invalidates delivery.
            if (ws.readyState === WebSocket.OPEN && browserGateway.owns(sessionId, ws)) {
              ws.send(JSON.stringify({ jsonrpc: '2.0', id: parsed.requestId, ...reply }))
            }
          }
          if (viewerAccess && !isControlSessionId(sessionId)) {
            respond({ error: { code: -32003, message: 'Managed Viewer required' } }); return
          }
          if (readingCatalog || !eventRateLimiter.allow()) {
            respond({ error: { code: -32029, message: 'Too many catalog requests' } }); return
          }
          readingCatalog = true
          void readCatalog().then(catalog => respond({ result: { catalog } }), () => {
            respond({ error: { code: viewerAccess ? -32003 : -32000, message: 'Default layers unavailable' } })
          }).finally(() => { readingCatalog = false })
          return
        }

        if (parsed.kind === 'event') {
          if (!eventRateLimiter.allow()) {
            runtimeMetrics.recordBrowserEvent('rateLimited')
            logRuntimeEvent('browser_event.rate_limited', {
              sessionId,
              eventId: parsed.event.eventId,
              requestId: parsed.requestId,
            })
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({
                jsonrpc: '2.0',
                id: parsed.requestId,
                error: {
                  code: -32029,
                  message: `Browser event rate exceeds ${browserEventRateLimit} per ${browserEventRateWindowMs}ms`,
                },
              }))
            }
            return
          }
          const duplicate = mapSessions.hasAppliedEvent(sessionId, parsed.event.eventId)
          if (!duplicate) {
            try {
              mapSessions.applyBrowserEvent(sessionId, parsed.event)
            } catch (error) {
              runtimeMetrics.recordBrowserEvent('rejected')
              logRuntimeEvent('browser_event.rejected', {
                sessionId,
                eventId: parsed.event.eventId,
                requestId: parsed.requestId,
              })
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({
                  jsonrpc: '2.0',
                  id: parsed.requestId,
                  error: {
                    code: -32602,
                    message: error instanceof Error ? error.message : String(error),
                  },
                }))
              }
              return
            }
          }
          // A duplicate may be retrying an operation whose first write failed.
          // Confirm persistence before replying on the socket that sent it.
          const eventId = parsed.event.eventId
          const reply = (body: object) => {
            if (ws.readyState === WebSocket.OPEN && browserGateway.owns(sessionId, ws)) {
              ws.send(JSON.stringify({ jsonrpc: '2.0', id: parsed.requestId, ...body }))
            }
          }
          void track(flushScene().then(() => {
            runtimeMetrics.recordBrowserEvent('accepted')
            const result: BrowserEventAck = { accepted: true, eventId, duplicate }
            reply({ result })
          }, error => {
            runtimeMetrics.recordBrowserEvent('rejected')
            logRuntimeEvent('browser_event.persistence_failed', {
              sessionId, eventId,
              error: error instanceof Error ? String(errorCauseOf(error) ?? error.message) : String(error),
            })
            reply({ error: { code: -32000, message: 'Scene persistence could not be confirmed. Retry the same event.' } })
          }))
          return
        }

        runtimeMetrics.recordBrowserEvent('rejected')
        if (parsed.requestId && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({
            jsonrpc: '2.0',
            id: parsed.requestId,
            error: {
              code: -32602,
              message: parsed.error,
            },
          }))
        } else {
          console.error(`[ws] 浏览器消息无效: session=${sessionId}, error=${parsed.error}`)
        }
      })

      ws.on('error', error => {
        logRuntimeEvent('browser_socket.error', {
          sessionId,
          error: error.message,
        })
      })

      ws.on('close', () => {
        console.error(`[ws] 浏览器断开: session=${sessionId}`)
        if (browserGateway.disconnect(sessionId, ws)) {
          mapSessions.setConnected(sessionId, false)
        }
      })

      queueMicrotask(() => {
        if (!browserGateway.owns(sessionId, ws)) return
        notifyReadiness()
        void restoreMapSessionInBrowser(sessionId, isRuntimeViewer).then(() => {
          browserGateway.restored(sessionId, ws)
          notifyReadiness()
        }, error => {
          const cause = error instanceof Error ? error : new Error(String(error))
          browserGateway.restoreFailed(sessionId, ws, cause)
          notifyReadiness()
          logRuntimeEvent('map_session.restore_failed', { sessionId, error: cause.message })
        })
      })
    })
  }

  // ==================== MCP Server ====================

  registry.registerSharedBrowserForwarders(sendToBrowser)
  registerRuntimeSessionToolDefinitions(runtimeSessionToolDependencies, registry)
  registerRuntimeWorkToolDefinitions({
    ...(workService ? { workService } : {}),
    resolveSpaceId: resolveWorkSpaceId,
    ...(native&&{scopeSession:(external:string)=>scopedSessionId('cesium',resolveWorkSpaceId(),external)}),
    resolveSessionId: resolveMapSessionId,
    refreshSession: refreshMapSessionFromBrowser,
  }, registry)
  const disposeSpecialTools = registerRuntimeSpecialToolDefinitions(runtimeSpecialToolDependencies, registry, env)

  /** Build one isolated MCP server for an HTTP request or stdio connection. */
  function buildMcpServer(options: BuildMcpServerOptions = {}): McpServer {
    return buildRuntimeMcpServer({ conformance: env.CESIUM_MCP_CONFORMANCE === '1', ...options }, {
      createServer: () => createRuntimeMcpServer(RUNTIME_VERSION),
      registerResources: server => registerRuntimeResources(server, runtimeResourceDependencies),
      sessionTools: runtimeSessionToolDependencies,
      registry,
    })
  }

  // ==================== Streamable HTTP Transport ====================

  /**
   * Create a fresh McpServer instance with all enabled tools replayed.
   * Used for stateless HTTP transport mode — each request gets its own server.
   */
  function _createHttpMcpServer(
    filterToolsets?: Set<string>,
    boundSession = false,
  ): McpServer {
    return buildMcpServer({
      toolsets: filterToolsets ?? _configuredToolsets,
      boundSession,
    })
  }

  function createCesiumMcpHttpHandler(): McpHttpHandler {
    const handler = createMcpHandler(({ requestInfo }) => {
      const requestUrl = requestInfo
        ? new URL(requestInfo.url)
        : new URL('http://localhost/mcp')
      const requestContext = controlContext.getStore() ?? (requestInfo
        ? resolveMapRequestContext(
            requestInfo.url,
            requestInfo.headers.get(CESIUM_SESSION_HEADER) ?? undefined,
          ).context
        : undefined)
      const requestedToolsets = requestUrl.searchParams.get('toolsets')?.trim()
      const filterToolsets = requestedToolsets
        ? requestedToolsets === 'all'
          ? new Set(Object.keys(TOOLSETS))
          : new Set(
              requestedToolsets
                .split(',')
                .map(name => name.trim())
                .filter(name => name in TOOLSETS),
            )
        : undefined
      return _createHttpMcpServer(filterToolsets, requestContext?.bound ?? false)
    }, {
      legacy: 'stateless',
      onerror: error => {
        console.error(`[cesium-mcp-runtime] MCP HTTP error: ${error.message}`)
      },
    })

    return {
      ...handler,
      fetch: async (request, options) => {
        await start()
        const resolved = resolveMapRequestContext(
          request.url,
          request.headers.get(CESIUM_SESSION_HEADER) ?? undefined,
        )
        if (resolved.error) {
          return new Response(JSON.stringify({ error: resolved.error }), {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        const trusted = controlContext.getStore()
        if(native&&!trusted?.identity)return Response.json({error:'Native plugin identity required'},{status:401})
        const context = trusted ?? resolved.context
        if (!trusted && isControlSessionId(context?.sessionId)) return Response.json({ error: 'Reserved session' }, { status: 403 })
        // Do not forward a long-lived user credential to SDK handlers/resources.
        if (trusted) {
          const headers = new Headers(request.headers)
          headers.delete('authorization')
          request = new Request(request, { headers })
        }
        const run = () => handler.fetch(request, options)
        return context ? _httpSessionStore.run(context, run) : run()
      },
    }
  }

  const _mcpHttpHandler = createCesiumMcpHttpHandler()

  const _nodeMcpHandler = toNodeHandler(_mcpHttpHandler, {
    onerror: error => {
      console.error(`[cesium-mcp-runtime] MCP Node adapter error: ${error.message}`)
    },
  })

  /**
   * Handle MCP Streamable HTTP requests for both the 2025-era and 2026-07-28.
   */
  function writeMcpRequestError(
    res: ServerResponse,
    status: number,
    code: number,
    message: string,
  ): void {
    res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({
      jsonrpc: '2.0',
      id: null,
      error: { code, message },
    }))
  }

  async function _handleMcpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    policy = networkPolicy,
    maxBodyBytes = maxMcpHttpBodyBytes,
    viewerAccess?: ManagedViewerAccess,
  ) {
    const isCentral = isControlKey(requestCredential(req))
    if (!authorizeHttp(req, res, isCentral ? { ...policy, token: undefined } : policy)) return
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS')
    res.setHeader(
      'Access-Control-Allow-Headers',
      req.headers['access-control-request-headers']
        ?? `Content-Type, Authorization, MCP-Protocol-Version, Mcp-Method, Mcp-Name, Mcp-Session-Id, ${CESIUM_SESSION_HEADER}`,
    )
    res.setHeader(
      'Access-Control-Expose-Headers',
      'MCP-Protocol-Version, Mcp-Method, Mcp-Name, Mcp-Session-Id',
    )

    if (req.method === 'OPTIONS') {
      res.writeHead(204)
      res.end()
      return
    }

    // Only serve /mcp endpoint
    const parsedUrl = new URL(req.url ?? '/', 'http://localhost')
    if (parsedUrl.pathname !== '/mcp') {
      res.writeHead(404)
      res.end('Not Found — MCP endpoint is /mcp')
      return
    }

    let scope: ManagedRequestContext | undefined
    if(native){
      try{scope=bindNativeRequest(req,policy,viewerAccess)}catch(error){writeMcpRequestError(res,error instanceof ControlError?error.status:401,-32000,'Native plugin identity required');return}
    }else if (isCentral) {
      try { scope = await bindControlRequest(req, policy, _relayPort > 0, viewerAccess) }
      catch (error) {
        writeMcpRequestError(res, error instanceof ControlError ? error.status : 503, -32000,
          error instanceof ControlError ? error.message : 'Control authorization unavailable')
        return
      }
    }
    let parsedBody: unknown
    if (req.method === 'POST') {
      try {
        parsedBody = await readJsonRequestBody(req, maxBodyBytes)
      } catch (error) {
        if (error instanceof AssetHttpError && error.status === 413) {
          writeMcpRequestError(res, 413, -32000, error.message)
        } else {
          writeMcpRequestError(res, 400, -32700, 'Parse error')
        }
        return
      }
    }

    if (env.CESIUM_MCP_CONFORMANCE === '1' && req.method === 'POST') {
      const request = parsedBody as {
        id?: string | number | null
        method?: string
        params?: { name?: string }
      } | undefined
      if (request?.method === 'tools/call' && request.params?.name === 'test_missing_capability') {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: request.id ?? null,
          error: {
            code: -32021,
            message: 'Missing required client capabilities: sampling',
            data: { requiredCapabilities: { sampling: {} } },
          },
        }))
        return
      }
    }

    const dispatch = () => _nodeMcpHandler(req, res, parsedBody)
    await (scope ? controlContext.run(scope, dispatch) : dispatch())
  }

  // Both the Viewer port and the dedicated MCP port use the same trusted
  // ingress, tool registry and ticket issuer for this Runtime only.
  const viewerAccess = native?new ManagedViewerAccess(async()=>false,{ticketTtlMs:30*60_000}):networkPolicy.control ? new ManagedViewerAccess((keyId, spaceId) =>
    introspectControlKey(networkPolicy.control, 'cesium', keyId, spaceId)) : undefined
  const readCatalog = createCesiumCatalogReader(networkPolicy.control, networkPolicy.defaultLayerTreeFile,native?env.CESIUM_DEFAULT_LAYERS_JSON:undefined)
  const httpServers = new Set<ReturnType<typeof createServer>>()
  let viewerListener: ReturnType<typeof createServer> | undefined
  const pendingOperations = new Set<Promise<unknown>>()
  let inFlightRequests = 0
  let stopHeartbeat = () => {}
  let stopping = false
  let startup: Promise<void> | undefined

  function start(): Promise<void> {
    if (stopping) return Promise.reject(new Error('Runtime is shutting down'))
    startup ??= runtimeSessionServices.hydrate().then(() => runtimeLifecycle.start())
    return startup
  }

  function track<T>(operation: Promise<T>): Promise<T> {
    const pending = operation.finally(() => { pendingOperations.delete(pending) })
    pendingOperations.add(pending)
    return pending
  }

  function accept(res: ServerResponse, handler: () => Promise<void>): void {
    void track(start().then(() => {
      if (stopping) throw new Error('Runtime is shutting down')
      return handler()
    }).catch(error => {
      if (!res.headersSent) res.writeHead(503).end('Runtime unavailable')
      else if (!res.writableEnded) res.destroy()
      if (!stopping) logRuntimeEvent('runtime.request_failed', { error: error instanceof Error ? error.message : String(error) })
    }))
  }

  function serveMcp(req: IncomingMessage, res: ServerResponse, maxBodyBytes?: number): void {
    ++inFlightRequests
    res.once('close', () => { --inFlightRequests })
    accept(res, () => _handleMcpRequest(req, res, networkPolicy, maxBodyBytes, viewerAccess))
  }

  function createMcpListener() {
    const server = createServer((req, res) => serveMcp(req, res))
    httpServers.add(server)
    server.once('close', () => { httpServers.delete(server) })
    return server
  }

  function stop(): Promise<void> {
    stopping = true
    return runtimeLifecycle.stop()
  }

  async function closeRuntimeResources(): Promise<void> {
    stopHeartbeat()
    await Promise.all([...httpServers].map(server => new Promise<void>(resolve => {
      server.close(() => resolve())
      server.closeAllConnections()
    })))
    viewerAccess?.close()
    await Promise.allSettled([...pendingOperations, ...(startup ? [startup] : [])])
    try {
      await runtimeSessionServices.flushAndClose()
      if (stateDirectory) ownedStateDirectories.delete(stateDirectory)
    } finally {
      await disposeSpecialTools()
    }
  }

  function logShutdownError(error: unknown): void {
    logRuntimeEvent('runtime.shutdown_failed', { error: error instanceof Error ? error.message : String(error) })
  }

  function fail(error: unknown): void {
    logRuntimeEvent('runtime.failed', { error: error instanceof Error ? error.message : String(error) })
    void stop().catch(logShutdownError).finally(() => options.onFailure?.(error))
  }

  if (stateDirectory) ownedStateDirectories.add(stateDirectory)
  return {
    start,
    stop,
    createHttpServer,
    createMcpListener,
    createCesiumMcpHttpHandler,
    buildMcpServer,
    startBrowserServer,
    viewerPort: WS_PORT,
    host: networkPolicy.host,
    get relayPort() { return _relayPort },
    configuredToolsets: _configuredToolsets,
    allToolsets,
    get toolCount() { return _toolDefs.size },
    redisNamespace: runtimeSessionServices.redisRuntimeConfig?.keyPrefix,
    stateDirectory: runtimeSessionServices.configuredStateDirectory,
  }
}
