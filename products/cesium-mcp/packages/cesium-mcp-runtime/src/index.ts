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
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { WebSocketServer, WebSocket, type RawData } from 'ws'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import {
  cesiumRuntimeAlwaysToolNames,
} from './tool-manifest.js'
import { isBridgeFailure } from './tool-result.js'
import { resolveBrowserTarget } from './browser-session-router.js'
import { BrowserCommandGateway, BrowserCommandNotDispatchedError } from './browser-command-gateway.js'
import { createCesiumCatalogReader, type CesiumCatalogReader } from './default-layer-catalog.js'
import { bindControlRequest, controlContext, type ManagedRequestContext } from './map-control.js'
import { createRuntimeHeartbeat, introspectControlKey } from '@mcp-suite/control-client'
import { ManagedViewerAccess } from '@mcp-suite/map-connection/viewer-access'
import { ControlError, isAdapterAuthorized, isControlKey, isControlSessionId } from '@mcp-suite/map-connection/server'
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
  MapSessionVersionConflictError,
  SceneCheckpointNotFoundError,
  SceneCheckpointLimitError,
} from './map-session.js'
import type { MapViewState, SessionLayerState } from './map-session.js'
import {
  AssetInputError,
  AssetLimitError,
  DEFAULT_MAX_ASSET_UPLOAD_BYTES,
} from './asset-store.js'
import type { GeoJsonFeatureCollection, MapAssetStore } from './asset-store.js'
import { MapPreviewLimitError } from './asset-geojson-preview.js'
import { buildMapSessionRestorePayload } from './map-session-recovery.js'
import { DrawingInputError, parseViewerDrawing, parseViewerDrawingEdit } from './drawing-geometry.js'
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
  allToolsetsMode as _allMode,
  configuredState as _configuredState,
  configuredToolsets as _configuredToolsets,
  localeKey as _localeKey,
  registerSharedBrowserForwarders as _registerSharedBrowserForwarders,
  registerTool as _registerTool,
  toolDefs as _toolDefs,
  toolJsonSchemas as _toolJsonSchemas,
  toolMeta,
  toolToToolset as TOOL_TO_TOOLSET,
} from './runtime-tool-registry.js'
import {
  createSessionMapArtifact,
} from './runtime-map-session-support.js'
import {
  exportMapArtifactInputSchema,
  registerRuntimeSessionToolDefinitions,
} from './runtime-session-tools.js'
import { GeometryEntityNotFoundError } from './entity-geojson.js'
import type { RuntimeSessionToolDependencies } from './runtime-session-tools.js'
import {
  registerRuntimeSpecialToolDefinitions,
} from './runtime-special-tools.js'
import type { RuntimeSpecialToolDependencies } from './runtime-special-tools.js'
import { buildRuntimeMcpServer } from './runtime-mcp-builder.js'
import type { BuildMcpServerOptions } from './runtime-mcp-builder.js'
export type { BuildMcpServerOptions } from './runtime-mcp-builder.js'
import {
  createRuntimeMcpServer,
  registerRuntimeResources,
  resolveCesiumMcpAppViewerOrigin,
} from './runtime-mcp-resources.js'
import type { RuntimeResourceDependencies } from './runtime-mcp-resources.js'

// ==================== WebSocket Bridge ====================

const WS_PORT = parseInt(process.env.CESIUM_WS_PORT ?? '9100')
const MAX_PORT_RETRIES = 10
let networkPolicy = createNetworkPolicy({})
let reservedRuntimeHttpServer: ReturnType<typeof createServer> | undefined

function relayHeaders(): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    ...(networkPolicy.token ? { Authorization: `Bearer ${networkPolicy.token}` } : {}),
  }
}

/** 按 sessionId 管理已连接的浏览器 */
const DEFAULT_SESSION_ID = process.env.DEFAULT_SESSION_ID ?? 'default'
if (isControlSessionId(DEFAULT_SESSION_ID)) throw new Error('DEFAULT_SESSION_ID uses the reserved control namespace')

/** 浏览器主动事件的去重窗口。 */
const runtimeMetrics = new RuntimeMetrics()

const configuredBrowserEventRateLimit = Number(process.env.CESIUM_BROWSER_EVENT_RATE_LIMIT)
const browserEventRateLimit = Number.isInteger(configuredBrowserEventRateLimit)
  && configuredBrowserEventRateLimit > 0
  ? configuredBrowserEventRateLimit
  : DEFAULT_BROWSER_EVENT_RATE_LIMIT
const configuredBrowserEventRateWindowMs = Number(process.env.CESIUM_BROWSER_EVENT_RATE_WINDOW_MS)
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
)
const maxHttpJsonBodyBytes = positiveIntegerEnv(
  'CESIUM_HTTP_JSON_MAX_BYTES',
  32 * 1024 * 1024,
)
const maxMcpHttpBodyBytes = positiveIntegerEnv(
  'CESIUM_MCP_HTTP_MAX_BYTES',
  32 * 1024 * 1024,
)
const maxPendingBrowserRequests = positiveIntegerEnv(
  'CESIUM_MAX_PENDING_BROWSER_REQUESTS',
  1024,
)
const maxCommandBatchSize = positiveIntegerEnv(
  'CESIUM_MAX_COMMAND_BATCH',
  100,
)
const browserGateway = new BrowserCommandGateway({
  defaultSessionId: DEFAULT_SESSION_ID,
  maxPendingRequests: maxPendingBrowserRequests,
})
const browserClients = browserGateway.clients

const showMapConnectTimeoutMs = positiveIntegerEnv(
  'CESIUM_SHOW_MAP_CONNECT_TIMEOUT_MS',
  8_000,
)
const configuredCleanupIntervalMs = Number(process.env.CESIUM_SESSION_CLEANUP_INTERVAL_MS)
const sessionCleanupIntervalMs = Number.isFinite(configuredCleanupIntervalMs) && configuredCleanupIntervalMs >= 1000
  ? configuredCleanupIntervalMs
  : 60_000
const runtimeSessionServices = createRuntimeSessionServices({
  onRedisLeaseLost: error => {
    logRuntimeEvent('redis.writer_lease_lost', { error: error.message })
    // An old leader must stop accepting commands immediately. Writes are
    // independently fenced atomically by Redis even during shutdown.
    void runtimeLifecycle.stop().catch(shutdownError => {
      logRuntimeEvent('redis.writer_shutdown_failed', {
        error: shutdownError instanceof Error ? shutdownError.message : String(shutdownError),
      })
    }).finally(() => process.exit(1))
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
  redisStateClient,
  redisRuntimeConfig,
  configuredStateDirectory,
  getViewerSessionCredential,
} = runtimeSessionServices

const runtimeLifecycle = new RuntimeLifecycle(mapSessions, runtimeSessionServices, {
  cleanupIntervalMs: sessionCleanupIntervalMs,
  onCleanup: removed => console.error(`[map-session] cleaned up ${removed} expired session(s)`),
  onCleanupError: error => logRuntimeEvent('map_session.cleanup_failed', {
    error: error instanceof Error ? error.message : String(error),
  }),
  onSignalStopped: (signal, error) => {
    if (error) {
      console.error(
        `[cesium-mcp-runtime] Could not flush persistent state during ${signal}: ${error instanceof Error ? error.message : String(error)}`,
      )
      process.exit(1)
    }
    process.exit(0)
  },
})

let _relayPort = 0 // >0 means relay mode: forward commands to an existing instance
let _runtimeHttpPort = WS_PORT

/** Application-level browser session context for one MCP HTTP request. */
const _httpSessionStore = new AsyncLocalStorage<MapRequestContext>()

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
  const stageForRestore = () => {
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
  }).then(({ result, sessionId: targetSessionId, requestId }) => {
    recordSuccessfulLayerCommand(targetSessionId, requestId, action, cleanParams, result)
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
  asRecord,
  readBridgeData,
}

const runtimeSpecialToolDependencies: RuntimeSpecialToolDependencies = {
  sendToBrowser,
  resolveMapSessionId,
  waitForBrowserSession,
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
  viewerOrigin: () => resolveCesiumMcpAppViewerOrigin(_relayPort || _runtimeHttpPort),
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
): void {
  const envelope = asRecord(result)
  if (envelope?.success === false) return
  if (recordRestorableVisualizationLayer(sessionId, requestId, action, params, result)) return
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
    return
  }
  if (action === 'updateEntity' && typeof params.entityId === 'string') {
    mapSessions.recordSceneEntityUpdated(sessionId, params.entityId,
      Object.fromEntries(Object.entries(params).filter(([key]) => key !== 'entityId' && key !== 'sessionId')))
    return
  }
  if (action === 'removeEntity' && typeof params.entityId === 'string') {
    mapSessions.recordSceneEntityRemoved(sessionId, params.entityId)
    return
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

  if (!type || !payload) return
  mapSessions.applyBrowserEvent(sessionId, {
    eventId: `command_${requestId}`,
    type,
    payload,
  })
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

export function isViewerRequest(method: string | undefined, url: string | undefined): boolean {
  if (method !== 'GET') return false
  const path = new URL(url ?? '/', 'http://localhost').pathname
  return path === '/' || path === '/index.html'
}

class AssetHttpError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

async function readRequestBodyWithLimit(
  req: IncomingMessage,
  maxBytes: number,
): Promise<Uint8Array> {
  const contentLength = Number(req.headers['content-length'] ?? 0)
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new AssetHttpError(413, `Request body exceeds ${maxBytes} bytes`)
  }

  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buffer.length
    if (total > maxBytes) {
      throw new AssetHttpError(413, `Request body exceeds ${maxBytes} bytes`)
    }
    chunks.push(buffer)
  }
  return new Uint8Array(Buffer.concat(chunks))
}

async function readJsonRequestBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<unknown> {
  const bytes = await readRequestBodyWithLimit(req, maxBytes)
  try {
    return JSON.parse(Buffer.from(bytes).toString('utf8'))
  } catch {
    throw new AssetHttpError(400, 'Invalid JSON')
  }
}

async function readFetchBodyWithLimit(
  response: Response,
  maxBytes: number,
  errorMessage = `Proxy response exceeds ${maxBytes} bytes`,
): Promise<Uint8Array> {
  const contentLength = Number(response.headers.get('content-length') ?? 0)
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new AssetHttpError(502, errorMessage)
  }
  if (!response.body) return new Uint8Array()

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel()
      throw new AssetHttpError(502, errorMessage)
    }
    chunks.push(value)
  }
  const output = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    output.set(chunk, offset)
    offset += chunk.byteLength
  }
  return output
}

function validateUploadFileName(fileName: string): string {
  const name = fileName || 'upload.zip'
  const hasControlCharacter = [...name].some(character => {
    const code = character.charCodeAt(0)
    return code < 32 || code === 127
  })
  if (
    name.length > 255
    || name === '.'
    || name === '..'
    || name.includes('/')
    || name.includes('\\')
    || hasControlCharacter
  ) {
    throw new AssetHttpError(400, 'Asset filename must be a safe basename up to 255 characters')
  }
  return name
}

async function readMultipartAssetFile(req: IncomingMessage): Promise<{
  fileName: string
  mimeType: string
  bytes: Uint8Array
}> {
  const contentType = req.headers['content-type']
  if (!contentType?.toLowerCase().startsWith('multipart/form-data')) {
    throw new AssetHttpError(415, 'Asset upload requires multipart/form-data')
  }

  const body = await readRequestBodyWithLimit(
    req,
    DEFAULT_MAX_ASSET_UPLOAD_BYTES + 1024 * 1024,
  )
  let form: FormData
  try {
    const requestBody = Uint8Array.from(body).buffer as ArrayBuffer
    const request = new Request('http://localhost/upload', {
      method: 'POST',
      headers: { 'Content-Type': contentType },
      body: requestBody,
    })
    form = await request.formData()
  } catch (error) {
    throw new AssetHttpError(
      400,
      `Invalid multipart upload: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  const value = form.get('file')
  if (
    typeof value !== 'object'
    || value === null
    || !('arrayBuffer' in value)
    || typeof value.arrayBuffer !== 'function'
  ) {
    throw new AssetHttpError(400, 'Multipart field "file" is required')
  }
  const file = value as File
  const bytes = new Uint8Array(await file.arrayBuffer())
  if (bytes.byteLength > DEFAULT_MAX_ASSET_UPLOAD_BYTES) {
    throw new AssetHttpError(
      413,
      `Asset upload exceeds ${DEFAULT_MAX_ASSET_UPLOAD_BYTES} bytes`,
    )
  }
  return {
    fileName: validateUploadFileName(file.name),
    mimeType: file.type || 'application/zip',
    bytes,
  }
}

function assetRequestSession(req: IncomingMessage): string {
  const resolved = resolveMapRequestContext(
    `http://localhost${req.url ?? '/'}`,
    typeof req.headers['x-cesium-session-id'] === 'string'
      ? req.headers['x-cesium-session-id']
      : undefined,
  )
  if (resolved.error) throw new AssetHttpError(400, resolved.error)
  if (!resolved.context?.sessionId) {
    throw new AssetHttpError(
      400,
      `Asset requests require ${CESIUM_SESSION_HEADER} or ?session=...`,
    )
  }
  return resolved.context.sessionId
}

function decodeAssetPathSegment(value: string, label: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    throw new AssetHttpError(400, `Invalid ${label} path encoding`)
  }
}

function writeAssetHttpError(res: ServerResponse, error: unknown): void {
  const status = error instanceof AssetHttpError
    ? error.status
    : error instanceof SceneCheckpointLimitError
      ? 409
    : error instanceof MapSessionCapacityError
      ? 503
    : error instanceof SceneCheckpointNotFoundError || error instanceof GeometryEntityNotFoundError
      ? 404
    : error instanceof MapSessionVersionConflictError
      ? 409
    : error instanceof DrawingInputError
      ? 400
    : error instanceof AssetLimitError
      ? 413
      : error instanceof MapPreviewLimitError
        ? 422
      : error instanceof AssetInputError
        ? 400
        : 500
  const message = status >= 500
    ? 'Internal asset storage error'
    : error instanceof Error
      ? error.message
      : String(error)
  if (status >= 500) {
    logRuntimeEvent('asset_http.error', {
      status,
      error: error instanceof Error ? error.message : String(error),
    })
  }
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ error: message }))
}

async function streamAssetResponse(
  res: ServerResponse,
  stream: NodeJS.ReadableStream,
  headers: Record<string, string>,
): Promise<void> {
  res.writeHead(200, headers)
  await pipeline(stream, res)
}

async function handleAssetHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const parsed = new URL(req.url ?? '/', 'http://localhost')
  // Explicit chat-turn checkpoints. One snapshot per completed Run; tools are
  // deliberately not inferred as chat-turn boundaries. This route also powers
  // the Viewer history picker and manual "save version" action.
  // Chat integrations call this endpoint from a Run-finished callback only;
  // individual Cesium tool executions must never create checkpoints.
  const runCompleteMatch = parsed.pathname.match(/^\/api\/sessions\/([^/]+)\/runs\/completed$/)
  if (runCompleteMatch) {
    try {
      const pathSessionId = decodeAssetPathSegment(runCompleteMatch[1]!, 'session')
      const sessionId = assetRequestSession(req)
      if (pathSessionId !== sessionId) throw new AssetHttpError(400, 'Conflicting run completion sessions')
      if (req.method !== 'POST') throw new AssetHttpError(405, 'Method not allowed')
      const parsedRun = z.object({
        runId: z.string().trim().min(1).max(128),
        messageId: z.string().trim().min(1).max(128).optional(),
        label: z.string().trim().min(1).max(120).optional(),
        status: z.literal('completed'),
      }).strict().safeParse(await readJsonRequestBody(req, 8 * 1024))
      if (!parsedRun.success) throw new AssetHttpError(400, 'Only completed runs with a stable runId can create a scene checkpoint')
      const missing = mapSessions.get(sessionId)?.layers.find(layer => layer.dataRefId && !assetStore.get(sessionId, layer.dataRefId))
      if (missing) throw new AssetHttpError(409, `Cannot checkpoint incomplete scene: ${missing.dataRefId}`)
      // Persist inputs (especially new GeoJSON bytes) before the snapshot;
      // retrying a completed Run returns its original immutable checkpoint.
      await assetStore.flush?.()
      const checkpoint = mapSessions.createSceneCheckpoint(sessionId, parsedRun.data)
      await mapSessions.flushPersistence()
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify({
        checkpoint: mapSessions.listSceneCheckpoints(sessionId).find(item => item.id === checkpoint.id),
        sessionId,
      }))
      return true
    } catch (error) {
      writeAssetHttpError(res, error)
      return true
    }
  }

  const checkpointMatch = parsed.pathname.match(/^\/api\/sessions\/([^/]+)\/checkpoints(?:\/([^/]+))?(?:\/(restore|fork))?$/)
  if (checkpointMatch) {
    try {
      const pathSessionId = decodeAssetPathSegment(checkpointMatch[1]!, 'session')
      const sessionId = assetRequestSession(req)
      if (pathSessionId !== sessionId) throw new AssetHttpError(400, 'Conflicting checkpoint sessions')
      const id = checkpointMatch[2] ? decodeAssetPathSegment(checkpointMatch[2], 'checkpoint') : null
      const operation = checkpointMatch[3]
      const current = mapSessions.get(sessionId)
      if (!current && req.method === 'GET') throw new SceneCheckpointNotFoundError('Map session not found')
      const reply = (status: number, data: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify(data))
      }
      const restoreStateFor = (checkpointId: string | null) => {
        const checkpoint = checkpointId ? mapSessions.getSceneCheckpoint(sessionId, checkpointId) : null
        if (checkpointId && !checkpoint) throw new SceneCheckpointNotFoundError('Scene checkpoint not found')
        const state = mapSessions.get(sessionId)
        if (!state) throw new SceneCheckpointNotFoundError('Map session not found')
        const snapshot = checkpoint ? {
          ...state, ...checkpoint.state, revision: checkpoint.sourceRevision,
        } : state
        const missing = snapshot.layers.find(layer => layer.dataRefId && !assetStore.get(sessionId, layer.dataRefId))
        if (missing) throw new AssetHttpError(409, `Scene version asset is unavailable: ${missing.dataRefId}`)
        return buildMapSessionRestorePayload(snapshot, assetStore) ?? {
          revision: snapshot.revision, layers: [], notes: [],
        }
      }
      if (req.method === 'GET') {
        if (!id) {
          reply(200, {
            revision: current!.revision,
            sceneFingerprint: mapSessions.sceneFingerprint(sessionId),
            activeParentCheckpointId: current!.activeParentCheckpointId ?? null,
            checkpoints: mapSessions.listSceneCheckpoints(sessionId),
          })
          return true
        }
        if (operation === 'restore') {
          reply(200, restoreStateFor(id))
          return true
        }
        if (operation) throw new AssetHttpError(405, 'Method not allowed')
        const checkpoint = mapSessions.getSceneCheckpoint(sessionId, id)
        if (!checkpoint) throw new SceneCheckpointNotFoundError('Scene checkpoint not found')
        reply(200, checkpoint)
        return true
      }
      if (req.method !== 'POST') throw new AssetHttpError(405, 'Method not allowed')
      if (operation === 'fork' && id) {
        const payload = z.object({
          expectedRevision: z.number().int().nonnegative(),
          expectedSceneFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
        }).strict()
          .safeParse(await readJsonRequestBody(req, 8 * 1024))
        if (!payload.success) throw new AssetHttpError(400, 'Fork requires expectedRevision and expectedSceneFingerprint')
        restoreStateFor(id) // Fail closed if a version has missing assets.
        const checkpoint = mapSessions.forkSceneCheckpoint(
          sessionId, id, payload.data.expectedRevision, payload.data.expectedSceneFingerprint,
        )
        await assetStore.flush?.()
        await mapSessions.flushPersistence()
        let restored = false
        if (browserGateway.phase(sessionId) === 'ready') {
          try { await restoreMapSessionInBrowser(sessionId, true); restored = true }
          catch (error) {
            logRuntimeEvent('scene_checkpoint.viewer_restore_failed', {
              sessionId, checkpointId: checkpoint.id,
              error: error instanceof Error ? error.message : String(error),
            })
          }
        }
        reply(201, { checkpoint, restored, revision: mapSessions.get(sessionId)?.revision })
        return true
      }
      if (id || operation) throw new AssetHttpError(405, 'Method not allowed')
      const liveScene = mapSessions.get(sessionId)
      if (liveScene) {
        const missingLayer = liveScene.layers.find(layer =>
          layer.dataRefId && !assetStore.get(sessionId, layer.dataRefId))
        if (missingLayer) throw new AssetHttpError(409,
          `Cannot save incomplete scene; layer asset missing: ${missingLayer.dataRefId}`)
      }
      const payload = z.object({
        runId: z.string().trim().min(1).max(128).optional(),
        messageId: z.string().trim().min(1).max(128).optional(),
        label: z.string().trim().min(1).max(120).optional(),
        expectedRevision: z.number().int().nonnegative().optional(),
      }).strict().safeParse(await readJsonRequestBody(req, 8 * 1024))
      if (!payload.success) throw new AssetHttpError(400, 'Invalid checkpoint metadata')
      const checkpoint = mapSessions.createSceneCheckpoint(sessionId, payload.data)
      await assetStore.flush?.()
      await mapSessions.flushPersistence()
      reply(201, {
        ...mapSessions.listSceneCheckpoints(sessionId).find(item => item.id === checkpoint.id),
        revision: mapSessions.get(sessionId)?.revision,
      })
      return true
    } catch (error) {
      writeAssetHttpError(res, error)
      return true
    }
  }

  const checkpointCurrentMatch = parsed.pathname.match(/^\/api\/sessions\/([^/]+)\/scene-current$/)
  if (checkpointCurrentMatch) {
    try {
      const pathSessionId = decodeAssetPathSegment(checkpointCurrentMatch[1]!, 'session')
      const sessionId = assetRequestSession(req)
      if (pathSessionId !== sessionId) throw new AssetHttpError(400, 'Conflicting scene sessions')
      if (req.method !== 'GET') throw new AssetHttpError(405, 'Method not allowed')
      const state = mapSessions.get(sessionId)
      if (!state) throw new SceneCheckpointNotFoundError('Map session not found')
      const payload = buildMapSessionRestorePayload(state, assetStore) ?? {
        revision: state.revision, layers: [], notes: [],
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(payload))
      return true
    } catch (error) {
      writeAssetHttpError(res, error)
      return true
    }
  }

  const drawingEditMatch = parsed.pathname.match(/^\/api\/sessions\/([^/]+)\/drawings\/([^/]+)$/)
  if (drawingEditMatch) {
    try {
      const pathSessionId = decodeAssetPathSegment(drawingEditMatch[1]!, 'session')
      const requestSessionId = assetRequestSession(req)
      if (pathSessionId !== requestSessionId) throw new AssetHttpError(400, 'Conflicting drawing sessions')
      const layerId = decodeAssetPathSegment(drawingEditMatch[2]!, 'layer')
      const session = mapSessions.get(requestSessionId)
      const layer = layerId.startsWith('drawing_')
        ? session?.layers.find(item => item.id === layerId)
        : undefined
      const oldAssetId = layer?.dataRefId
      const original = oldAssetId ? assetStore.getGeoJson(requestSessionId, oldAssetId) : undefined
      if (!layer || !oldAssetId || original?.features?.length !== 1
        || original.features[0]?.properties?.source !== 'viewer-drawing') {
        throw new AssetHttpError(404, 'Drawing not found')
      }
      const sourceGeometry = original.features[0]?.geometry
      if (!sourceGeometry) throw new AssetHttpError(404, 'Drawing has no geometry')
      if (req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({
          layerId, name: layer.name, color: layer.color,
          assetId: oldAssetId, geometry: sourceGeometry,
          style: layer.loadOptions?.style,
          visible: layer.visible !== false,
        }))
        return true
      }
      if (req.method !== 'PUT') throw new AssetHttpError(405, 'Method not allowed')
      const update = parseViewerDrawingEdit(await readJsonRequestBody(req, Math.min(maxHttpJsonBodyBytes, 256 * 1024)))
      // A drawing may not be silently converted to another type by an edit.
      if (update.geometry.type !== sourceGeometry.type) throw new DrawingInputError('Drawing geometry type cannot be changed')
      const successPayload = (assetId: string) => ({
        layerId, name: layer.name, assetId,
        assetPath: `/api/assets/${encodeURIComponent(assetId)}/data.geojson?session=${encodeURIComponent(requestSessionId)}`,
        style: layer.loadOptions?.style,
      })
      if (oldAssetId !== update.expectedAssetId) {
        if (layer.lastGeometryEdit?.requestId === update.requestId
          && layer.lastGeometryEdit.fromAssetId === update.expectedAssetId
          && JSON.stringify(sourceGeometry) === JSON.stringify(update.geometry)) {
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify(successPayload(oldAssetId)))
          return true
        }
        throw new MapSessionVersionConflictError('Drawing was modified by another operation; reload before saving')
      }
      // Full geometry payload is immutable; never modify an existing asset in-place.
      const geoJson: GeoJsonFeatureCollection = {
        type: 'FeatureCollection',
        features: [{ ...original.features[0]!, geometry: update.geometry }],
      }
      const nextAsset = assetStore.createGeoJsonArtifact({
        sessionId: requestSessionId, fileName: `${layerId}.geojson`, geoJson,
      })
      try {
        mapSessions.replaceDrawingLayerAsset(requestSessionId, layerId, oldAssetId, {
          assetId: nextAsset.assetId,
          name: nextAsset.name,
          format: nextAsset.format,
          mimeType: nextAsset.mimeType,
          size: nextAsset.size,
          metadata: nextAsset.metadata,
        }, update.requestId)
      } catch (error) {
        // A persistence exception may follow mutation; do not delete a now-live asset.
        if (mapSessions.get(requestSessionId)?.layers.find(item => item.id === layerId)?.dataRefId !== nextAsset.assetId) {
          try { assetStore.delete(requestSessionId, nextAsset.assetId) }
          catch (cleanupError) { logRuntimeEvent('drawing.asset_rollback_failed', {
            sessionId: requestSessionId, assetId: nextAsset.assetId,
            error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
          }) }
        }
        throw error
      }
      // Durability ordering: first persist the new immutable asset, then
      // the new session reference. An early process crash must not leave the
      // persisted old session pointing to an already-deleted old asset.
      await assetStore.flush?.()
      await mapSessions.flushPersistence()
      if (mapSessions.get(requestSessionId)?.layers.find(item => item.id === layerId)?.dataRefId !== nextAsset.assetId) {
        throw new MapSessionVersionConflictError('Drawing was superseded by another operation during save')
      }
      // Garbage collect superseded assets only after the new layer is durable.
      const currentState = mapSessions.get(requestSessionId)
      if (!currentState?.layers.some(item => item.dataRefId === oldAssetId)
        && !currentState?.notes.some(note => note.assetId === oldAssetId)
        && !mapSessions.isSceneCheckpointAssetReferenced(requestSessionId, oldAssetId)) {
        try { assetStore.delete(requestSessionId, oldAssetId) }
        catch (cleanupError) { logRuntimeEvent('drawing.asset_cleanup_failed', {
          sessionId: requestSessionId, assetId: oldAssetId,
          error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
        }) }
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(successPayload(nextAsset.assetId)))
      return true
    } catch (error) {
      writeAssetHttpError(res, error)
      return true
    }
  }

  const drawingMatch = parsed.pathname.match(/^\/api\/sessions\/([^/]+)\/drawings$/)
  if (drawingMatch) {
    try {
      const pathSessionId = decodeAssetPathSegment(drawingMatch[1]!, 'session')
      const requestSessionId = assetRequestSession(req)
      if (pathSessionId !== requestSessionId) {
        throw new AssetHttpError(400, `Conflicting drawing sessions: path=${pathSessionId} but request=${requestSessionId}`)
      }
      if (req.method !== 'POST') throw new AssetHttpError(405, 'Method not allowed')
      const drawing = parseViewerDrawing(await readJsonRequestBody(req, Math.min(maxHttpJsonBodyBytes, 256 * 1024)))
      const layerId = `drawing_${drawing.requestId ?? randomUUID()}`
      const existing = mapSessions.get(requestSessionId)?.layers.find(layer => layer.id === layerId)
      if (existing) {
        const oldGeoJson = existing.dataRefId
          ? assetStore.getGeoJson(requestSessionId, existing.dataRefId)
          : undefined
        const oldGeometry = oldGeoJson?.features[0]?.geometry
        if (!existing.dataRefId || !oldGeoJson || !oldGeometry
          || JSON.stringify(oldGeometry) !== JSON.stringify(drawing.geometry)
          || existing.name !== drawing.name || existing.color !== drawing.color) {
          throw new AssetHttpError(409, 'Drawing request ID already exists with different content')
        }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({
          layerId, name: drawing.name, assetId: existing.dataRefId,
          assetPath: `/api/assets/${encodeURIComponent(existing.dataRefId)}/data.geojson?session=${encodeURIComponent(requestSessionId)}`,
          style: existing.loadOptions?.style ?? drawing.style,
        }))
        return true
      }
      const asset = assetStore.createGeoJsonArtifact({
        sessionId: requestSessionId,
        fileName: `${layerId}.geojson`,
        geoJson: drawing.geoJson,
      })
      try {
        mapSessions.registerVisualizationLayer(requestSessionId, `drawing_created_${layerId}`, {
          assetId: asset.assetId,
          name: asset.name,
          format: asset.format,
          mimeType: asset.mimeType,
          size: asset.size,
          metadata: asset.metadata,
        }, {
          id: layerId,
          name: drawing.name,
          type: drawing.geometry.type,
          visible: true,
          color: drawing.color,
          dataRefId: asset.assetId,
          loadOptions: { style: drawing.style },
        })
      } catch (error) {
        try {
          assetStore.delete(requestSessionId, asset.assetId)
        } catch (rollbackError) {
          logRuntimeEvent('drawing.asset_rollback_failed', {
            sessionId: requestSessionId,
            assetId: asset.assetId,
            error: rollbackError instanceof Error ? rollbackError.message : String(rollbackError),
          })
        }
        throw error
      }
      res.writeHead(201, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify({
        layerId,
        name: drawing.name,
        assetId: asset.assetId,
        assetPath: `/api/assets/${encodeURIComponent(asset.assetId)}/data.geojson?session=${encodeURIComponent(requestSessionId)}`,
        style: drawing.style,
      }))
      return true
    } catch (error) {
      writeAssetHttpError(res, error)
      return true
    }
  }

  const uploadMatch = parsed.pathname.match(/^\/api\/sessions\/([^/]+)\/assets$/)
  if (uploadMatch) {
    try {
      const pathSessionId = decodeAssetPathSegment(uploadMatch[1]!, 'session')
      const requestSessionId = assetRequestSession(req)
      if (pathSessionId !== requestSessionId) {
        throw new AssetHttpError(
          400,
          `Conflicting asset sessions: path=${pathSessionId} but request=${requestSessionId}`,
        )
      }

      if (req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(assetStore.list(requestSessionId)))
        return true
      }
      if (req.method !== 'POST') {
        throw new AssetHttpError(405, 'Method not allowed')
      }

      const file = await readMultipartAssetFile(req)
      const asset = await assetStore.createShapefileZip({
        sessionId: requestSessionId,
        fileName: file.fileName,
        mimeType: file.mimeType,
        bytes: file.bytes,
      })
      const eventId = `asset_uploaded_${asset.assetId}`
      const eventPayload = {
        assetId: asset.assetId,
        name: asset.name,
        format: asset.format,
        mimeType: asset.mimeType,
        size: asset.size,
        metadata: asset.metadata,
      }
      try {
        mapSessions.applyBrowserEvent(requestSessionId, {
          eventId,
          type: 'asset.uploaded',
          payload: eventPayload,
        })
      } catch (error) {
        assetStore.delete(requestSessionId, asset.assetId)
        throw error
      }
      res.writeHead(201, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ...asset, eventId }))
      return true
    } catch (error) {
      writeAssetHttpError(res, error)
      return true
    }
  }

  const exportMatch = parsed.pathname.match(/^\/api\/sessions\/([^/]+)\/exports$/)
  if (exportMatch) {
    try {
      if (req.method !== 'POST') throw new AssetHttpError(405, 'Method not allowed')
      const pathSessionId = decodeAssetPathSegment(exportMatch[1]!, 'session')
      const requestSessionId = assetRequestSession(req)
      if (pathSessionId !== requestSessionId) {
        throw new AssetHttpError(
          400,
          `Conflicting asset sessions: path=${pathSessionId} but request=${requestSessionId}`,
        )
      }

      const body = await readRequestBodyWithLimit(req, 64 * 1024)
      let json: unknown
      try {
        json = JSON.parse(new TextDecoder().decode(body))
      } catch {
        throw new AssetHttpError(400, 'Invalid export JSON body')
      }
      const parsedInput = exportMapArtifactInputSchema.safeParse(json)
      if (!parsedInput.success) {
        throw new AssetHttpError(400, `Invalid export request: ${parsedInput.error.issues
          .map(issue => `${issue.path.join('.') || 'body'} ${issue.message}`)
          .join('; ')}`)
      }
      const result = await createSessionMapArtifact(requestSessionId, parsedInput.data, runtimeSessionToolDependencies)
      res.writeHead(201, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(result))
      return true
    } catch (error) {
      writeAssetHttpError(res, error)
      return true
    }
  }

  const assetMatch = parsed.pathname.match(/^\/api\/assets\/([^/]+)(?:\/(data\.geojson|download))?$/)
  if (!assetMatch) return false

  try {
    const sessionId = assetRequestSession(req)
    const assetId = decodeAssetPathSegment(assetMatch[1]!, 'asset')
    const suffix = assetMatch[2]
    const asset = assetStore.get(sessionId, assetId)
    if (!asset) throw new AssetHttpError(404, 'Asset not found')

    if (req.method === 'DELETE' && !suffix) {
      const referencingLayers = (mapSessions.get(sessionId)?.layers ?? [])
        .filter(layer => layer.dataRefId === assetId)
        .map(layer => layer.id)
      if (mapSessions.isSceneCheckpointAssetReferenced(sessionId, assetId)) {
        throw new AssetHttpError(409, 'Asset is protected by saved scene history')
      }
      if (referencingLayers.length > 0) {
        throw new AssetHttpError(
          409,
          `Asset is still referenced by map layer(s): ${referencingLayers.join(', ')}`,
        )
      }
      assetStore.delete(sessionId, assetId)
      mapSessions.removeAsset(sessionId, assetId)
      res.writeHead(204)
      res.end()
      return true
    }
    if (req.method !== 'GET') throw new AssetHttpError(405, 'Method not allowed')

    if (suffix === 'data.geojson') {
      const preview = parsed.searchParams.get('preview') === '1'
      const result = preview
        ? await assetStore.openMapPreview(sessionId, assetId)
        : { stream: assetStore.openGeoJson(sessionId, assetId), simplified: false }
      if (!result?.stream) throw new AssetHttpError(404, 'Asset not found')
      await streamAssetResponse(res, result.stream, {
        'Content-Type': 'application/geo+json; charset=utf-8',
        'Cache-Control': 'private, no-store',
        ...(preview ? { 'X-Cesium-Preview-Simplified': result.simplified ? 'true' : 'false' } : {}),
      })
      return true
    }
    if (suffix === 'download') {
      const stream = assetStore.openSource(sessionId, assetId)
      if (!stream) throw new AssetHttpError(404, 'Asset not found')
      await streamAssetResponse(res, stream, {
        'Content-Type': asset.mimeType,
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(asset.name)}`,
        'Cache-Control': 'private, no-store',
      })
      return true
    }

    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(asset))
    return true
  } catch (error) {
    if (res.headersSent) {
      if (!res.destroyed) res.destroy(error instanceof Error ? error : new Error(String(error)))
      return true
    }
    writeAssetHttpError(res, error)
    return true
  }
}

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
  if (catalogRequest || requestPath.startsWith('/api/assets/') || requestPath.startsWith('/api/sessions/')) {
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
    if (await handleAssetHttpRequest(req, res)) return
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
      if (allowedTools ? !allowedTools.has(name) : !_configuredState.enabledTools.has(name)) continue
      const jsonSchema = _toolJsonSchemas.get(name) ?? { type: 'object', properties: {} }
      const toolset = TOOL_TO_TOOLSET.get(name)
      const meta = toolMeta(name, toolset)
      tools.push({
        name,
        description: definition.description,
        inputSchema: jsonSchema,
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
    const devViewerOrigin = process.env.CESIUM_VIEWER_DEV_ORIGIN?.trim()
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
    const token = process.env.CESIUM_ION_TOKEN || ''
    const html = getViewerHtml(token, Boolean(policy.token), process.env.CESIUM_TIANDITU_TOKEN ?? '')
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
  const cacheBundle = !process.env.CESIUM_VIEWER_DEV_ORIGIN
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

export interface RuntimeHttpServerOptions {
  maxWebSocketPayloadBytes?: number
  maxJsonBodyBytes?: number
  maxMcpBodyBytes?: number
  maxCommandBatchSize?: number
}

export function createRuntimeHttpServer(
  policy = createNetworkPolicy({}),
  options: RuntimeHttpServerOptions = {},
) {
  if (reservedRuntimeHttpServer) {
    throw new Error(
      'createRuntimeHttpServer is process-singleton: close the existing Runtime server before creating another instance',
    )
  }
  const commandBatchLimit = options.maxCommandBatchSize ?? maxCommandBatchSize
  if (!Number.isSafeInteger(commandBatchLimit) || commandBatchLimit < 1) {
    throw new Error('maxCommandBatchSize must be a positive safe integer')
  }
  const viewerAccess = policy.control ? new ManagedViewerAccess((keyId,spaceId) =>
    introspectControlKey(policy.control, 'cesium', keyId, spaceId)) : undefined
  const readCatalog = createCesiumCatalogReader(policy.control, policy.defaultLayerTreeFile)
  let inFlightRequests = 0
  // Both the Viewer port and the dedicated --transport http port share this
  // ingress; a ticket minted on either must be accepted by the same WS listener.
  const serveMcp = (req: IncomingMessage, res: ServerResponse) => {
    ++inFlightRequests
    res.once('close', () => { --inFlightRequests })
    return _handleMcpRequest(req, res, policy, options.maxMcpBodyBytes, viewerAccess)
  }
  const httpServer = createServer((req, res) => {
    if (new URL(req.url ?? '/', 'http://localhost').pathname === '/mcp') { void serveMcp(req,res); return }
    void handleHttpRequest(
      req,
      res,
      policy,
      options.maxJsonBodyBytes ?? maxHttpJsonBodyBytes,
      commandBatchLimit, viewerAccess, readCatalog,
    )
  })
  let stopHeartbeat = () => {}
  httpServer.once('listening', () => {
    // HTTP MCP is stateless. Viewer bindings and stored map sessions are not MCP transports.
    stopHeartbeat = createRuntimeHeartbeat(policy.control, 'cesium', () => ({
      mcpSessions:0, inFlightRequests, ...viewerCounts(),
    }))
  })
  reservedRuntimeHttpServer = httpServer
  const releaseReservation = () => {
    stopHeartbeat(); viewerAccess?.close()
    if (reservedRuntimeHttpServer === httpServer) reservedRuntimeHttpServer = undefined
  }
  httpServer.once('close', releaseReservation)
  httpServer.on('error', () => {
    if (!httpServer.listening) releaseReservation()
  })
  const wss = new WebSocketServer({
    server: httpServer,
    maxPayload: options.maxWebSocketPayloadBytes ?? maxWebSocketPayloadBytes,
    verifyClient: ({ req }, done) => {
      const connectionUrl = new URL(req.url ?? '/', 'http://localhost')
      const requestedSessionId = connectionUrl.searchParams.get('session')
      if (requestedSessionId !== null && !isValidMapSessionId(requestedSessionId)) {
        done(false, 400, 'Invalid browser session')
        return
      }
      const sessionId = requestedSessionId ?? 'default'
      const central = isControlSessionId(sessionId)
      const supplied = requestCredential(req, true)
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
      void viewerAccess!.allows(sessionId, supplied).then(allowed => {
        if (req.socket.destroyed) return
        if (!allowed || !viewerAccess!.admit(sessionId, supplied)) { done(false,401,'Valid Viewer ticket required'); return }
        done(true)
      }).catch(() => { if (!req.socket.destroyed) done(false,503,'Control unavailable') })
    },
    handleProtocols: protocols => protocols.has('cesium-mcp') ? 'cesium-mcp' : false,
  })

  // Prevent unhandled error crash when httpServer fails to bind
  wss.on('error', () => { /* handled by httpServer error listener in _tryListen */ })

  _setupWss(wss, readCatalog, viewerAccess)
  return Object.assign(httpServer,{serveMcp})
}

async function startServer() {
  // Phase 1: check if target port is available
  const httpServer = createRuntimeHttpServer(networkPolicy)

  if (await _tryListen(httpServer, WS_PORT)) {
    _runtimeHttpPort = WS_PORT
    console.error(`[cesium-mcp-runtime] HTTP + WebSocket server on http://localhost:${WS_PORT}`)
    console.error('[cesium-mcp-runtime] POST /api/command — 推送地图命令')
    console.error('[cesium-mcp-runtime] POST /api/relay   — 命令中继（request-response）')
    console.error('[cesium-mcp-runtime] GET  /api/status  — 连接状态')
    return httpServer.serveMcp
  }

  // Phase 2: port in use — check if it's another cesium-mcp-runtime
  httpServer.close()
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
    const altServer = createRuntimeHttpServer(networkPolicy)
    if (await _tryListen(altServer, tryPort)) {
      _runtimeHttpPort = tryPort
      console.error(`[cesium-mcp-runtime] Port ${WS_PORT} occupied by another service, using port ${tryPort}`)
      console.error(`[cesium-mcp-runtime] HTTP + WebSocket server on http://localhost:${tryPort}`)
      return altServer.serveMcp
    }
    altServer.close()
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
      if (!browserGateway.owns(sessionId, ws)) return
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
        runtimeMetrics.recordBrowserEvent('accepted')
        const result: BrowserEventAck = { accepted: true, eventId: parsed.event.eventId, duplicate }
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({
            jsonrpc: '2.0',
            id: parsed.requestId,
            result,
          }))
        }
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
      void restoreMapSessionInBrowser(sessionId, isRuntimeViewer).then(() => {
        browserGateway.restored(sessionId, ws)
      }, error => {
        const cause = error instanceof Error ? error : new Error(String(error))
        browserGateway.restoreFailed(sessionId, ws, cause)
        logRuntimeEvent('map_session.restore_failed', { sessionId, error: cause.message })
      })
    })
  })
}

// ==================== MCP Server ====================

declare const __VERSION__: string
const RUNTIME_VERSION = typeof __VERSION__ === 'string' ? __VERSION__ : '0.0.0-dev'

// ==================== Tools ====================

_registerSharedBrowserForwarders(sendToBrowser)
registerRuntimeSessionToolDefinitions(runtimeSessionToolDependencies)
registerRuntimeSpecialToolDefinitions(runtimeSpecialToolDependencies)

/** Build one isolated MCP server for an HTTP request or stdio connection. */
export function buildMcpServer(options: BuildMcpServerOptions = {}): McpServer {
  return buildRuntimeMcpServer(options, {
    createServer: () => createRuntimeMcpServer(RUNTIME_VERSION),
    registerResources: server => registerRuntimeResources(server, runtimeResourceDependencies),
    sessionTools: runtimeSessionToolDependencies,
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

export function createCesiumMcpHttpHandler(): McpHttpHandler {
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
  if (isCentral) {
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

  if (process.env.CESIUM_MCP_CONFORMANCE === '1' && req.method === 'POST') {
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

// ==================== Smithery Sandbox ====================

/**
 * Smithery 扫描时使用的无副作用服务器实例。
 * 返回带有相同工具/资源元数据的独立 McpServer，
 * 不启动 WebSocket，不连接 transport。
 */
export function createSandboxServer() {
  return buildMcpServer({
    toolsets: Object.keys(TOOLSETS),
  })
}

// ==================== 启动 ====================

export async function main(argv: string[] = []) {
  networkPolicy = createNetworkPolicy(process.env)
  if (redisStateClient) {
    await runtimeSessionServices.hydrate()
    console.error(
      '[cesium-mcp-runtime] Redis state: connected, namespace='
      + (redisRuntimeConfig?.keyPrefix ?? 'cesium:mcp'),
    )
  }
  // Parse CLI arguments
  const transportArg = _parseArg(argv, '--transport') ?? process.env.MCP_TRANSPORT ?? 'stdio'
  const mcpPortArg = parseInt(_parseArg(argv, '--port') ?? process.env.MCP_HTTP_PORT ?? '0')

  runtimeLifecycle.start()
  if (configuredStateDirectory && !redisStateClient) {
    console.error(`[cesium-mcp-runtime] Persistent state: ${configuredStateDirectory}`)
  }
  const serveMcp = await startServer()

  if (transportArg === 'http') {
    // Streamable HTTP transport mode
    const port = mcpPortArg || WS_PORT + 100 // default: WS_PORT + 100 (e.g. 9200)
    const mcpHttpServer = createServer(serveMcp ?? _handleMcpRequest)
    mcpHttpServer.listen(port, networkPolicy.host, () => {
      const allToolCount = _toolDefs.size
      const defaultToolCount = _configuredState.enabledTools.size + cesiumRuntimeAlwaysToolNames.length
      console.error(`[cesium-mcp-runtime] MCP Server running (Streamable HTTP), ${defaultToolCount} default tools exposed / ${allToolCount + cesiumRuntimeAlwaysToolNames.length} total available`)
      console.error(`[cesium-mcp-runtime] MCP endpoint: http://localhost:${port}/mcp`)
      console.error(`[cesium-mcp-runtime] Default toolsets: ${[..._configuredToolsets].join(', ')}`)
      console.error('[cesium-mcp-runtime] Use ?toolsets=all or CESIUM_TOOLSETS=all to expose every tool')
      if (_relayPort > 0) {
        console.error(`[cesium-mcp-runtime] Relay mode active → commands forwarded to port ${_relayPort}`)
      }
    })
    return
  }

  // The v2 entry negotiates one protocol era and builds one isolated server.
  serveStdio(() => buildMcpServer({
    toolsets: _configuredToolsets,
    dynamicDiscovery: !_allMode,
  }))
  const metaCount = _allMode ? 0 : 2
  console.error(`[cesium-mcp-runtime] MCP Server running (stdio), ${_configuredState.enabledTools.size + metaCount} tools registered (toolsets: ${[..._configuredToolsets].join(', ')})`)
  if (_relayPort > 0) {
    console.error(`[cesium-mcp-runtime] Relay mode active → commands forwarded to port ${_relayPort}`)
  }
}

/** Parse a CLI argument value: --key value or --key=value */
function _parseArg(argv: string[], key: string): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === key && i + 1 < argv.length) return argv[i + 1]
    if (argv[i]?.startsWith(key + '=')) return argv[i]!.slice(key.length + 1)
  }
  return undefined
}
