import { isControlSessionId } from '@mcp-suite/map-connection/server'
import { McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'
import { WebSocket } from 'ws'

import { MAX_EXPORT_ENTITY_IDS } from './entity-geojson.js'
import type { MapAssetStore } from './asset-store.js'
import type { ExportMapArtifactInput } from './map-artifact.js'
import { MapSessionVersionConflictError, SceneCheckpointNotFoundError } from './map-session.js'
import type { MapSessionManager } from './map-session.js'
import { applySceneBatch, SceneBatchInputError, sceneBatchInputFields } from './scene-batch.js'
import {
  assetResourceLink,
  assetResourceUri,
  compactAssetMetadata,
  compactAssetSummary,
  compactRecentMapEvent,
  compactSelection,
  createSessionMapArtifact,
  selectionResourceLink,
} from './runtime-map-session-support.js'
import type { RuntimeToolRegistry } from './runtime-tool-registry.js'

const artifactInputFields = {
  type: z.enum(['view', 'scene', 'selection', 'selected-features', 'entities']),
  format: z.enum(['png', 'json', 'geojson']).optional(),
  entityIds: z.array(z.string().min(1).max(256)).min(1).max(MAX_EXPORT_ENTITY_IDS).optional()
    .describe('Explicit current-session IDs in output order. Required for type=entities only.'),
  layerIds: z.array(z.string().min(1).max(256)).max(200).optional(),
  predicate: z.enum(['intersects', 'contains', 'centroid-in']).optional(),
  limit: z.number().int().min(1).max(1000).optional(),
}
export const exportMapArtifactInputSchema = z.object(artifactInputFields).refine(
  value => value.type === 'entities'
    ? !!value.entityIds && (value.format === undefined || value.format === 'geojson') && !value.layerIds && !value.predicate && value.limit === undefined
    : value.entityIds === undefined,
  { message: 'For type=entities use GeoJSON with entityIds instead of area-selection filters; other export types do not take entityIds' },
)

export interface RuntimeSessionToolDependencies {
  defaultSessionId: string
  browserClients: Map<string, WebSocket>
  mapSessions: MapSessionManager
  assetStore: MapAssetStore
  flushScene: () => Promise<void>
  resolveMapSessionId: (sessionId?: string) => string
  refreshMapSessionFromBrowser: (sessionId: string) => Promise<string[]>
  isBrowserSessionConnected: (sessionId: string) => Promise<boolean>
  sendToBrowser: (action: string, params: Record<string, unknown>) => Promise<unknown>
  stableAssetLayerId: (assetId: string) => string
  asRecord: (value: unknown) => Record<string, unknown> | undefined
  readBridgeData: (value: unknown) => unknown
}

export function registerSessionListTool(
  server: McpServer,
  boundSession: boolean,
  dependencies: RuntimeSessionToolDependencies,
  localeKey: RuntimeToolRegistry['localeKey'],
): void {
  server.registerTool(
    'listSessions',
    {
      description: localeKey === 'zh-CN'
        ? '列出当前所有已连接的浏览器 session（ID 和连接状态），用于多浏览器路由'
        : 'List all connected browser sessions (ID and connection state) for multi-browser routing',
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
        title: 'List Sessions',
      },
    },
    async () => {
      const sessions = boundSession
        ? (() => {
            const id = dependencies.resolveMapSessionId()
            const ws = dependencies.browserClients.get(id)
            return [{
              sessionId: id,
              connected: ws?.readyState === WebSocket.OPEN,
              isDefault: id === dependencies.defaultSessionId,
            }]
          })()
        : Array.from(dependencies.browserClients.entries()).filter(([id]) => !isControlSessionId(id)).map(([id, ws]) => ({
            sessionId: id,
            connected: ws.readyState === WebSocket.OPEN,
            isDefault: id === dependencies.defaultSessionId,
          }))
      return {
        content: [{
          type: 'text' as const,
          text: JSON.stringify(sessions, null, 2),
        }],
      }
    },
  )
}

export function registerRuntimeSessionToolDefinitions(
  dependencies: RuntimeSessionToolDependencies,
  { localeKey, registerTool }: Pick<RuntimeToolRegistry, 'localeKey' | 'registerTool'>,
): void {
  registerTool(
    'getMapContext',
    localeKey === 'zh-CN'
      ? '读取当前 thread 持久化的地图/GIS 上下文，包括框选 selection、备注、图层、视角、SHP/GeoJSON 资产、导出 artifact、交互状态和最近事件。该工具不是 Viewer 连接探针；面板关闭时 connected=false 属于正常按需状态，需要地图交互时调用 showMap。'
      : 'Read persisted thread-scoped map/GIS context, including area selection, notes, layers, camera view, SHP/GeoJSON assets, exported artifacts, interaction state, and recent events. This is not a Viewer connection probe; connected=false is normal while the on-demand panel is closed. Call showMap before browser interaction.',
    {},
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false, title: 'Get Map Context' },
    async params => {
      const sessionId = dependencies.resolveMapSessionId((params as { sessionId?: string }).sessionId)
      const syncWarnings = await dependencies.refreshMapSessionFromBrowser(sessionId)
      const state = dependencies.mapSessions.getOrCreate(sessionId)
      const viewerConnected = await dependencies.isBrowserSessionConnected(sessionId)
      const context = {
        ...state,
        appliedEventIds: undefined,
        // Checkpoint payloads can contain hundreds of thousands of geometry
        // vertices/command parameters; the model only needs version metadata.
        checkpoints: dependencies.mapSessions.listSceneCheckpoints(sessionId),
        entities: (state.entities ?? []).map(intent => ({
          entityId: intent.entityId,
          layerId: intent.layerId,
          type: intent.action,
        })),
        connected: viewerConnected,
        viewer: {
          connected: viewerConnected,
          lifecycle: 'on-demand',
          openTool: 'showMap',
        },
        selection: state.selection ? compactSelection(state.selection) : undefined,
        assets: state.assets.map(asset => compactAssetSummary(asset)),
        notes: state.notes.slice(-20),
        recentEvents: state.recentEvents.slice(-20).map(compactRecentMapEvent),
        ...(syncWarnings.length ? { syncWarnings } : {}),
      }
      return {
        content: [
          { type: 'text' as const, text: JSON.stringify(context) },
          ...(state.selection ? [selectionResourceLink(state.selection)] : []),
        ],
      }
    },
  )

  registerTool(
    'executeSceneBatch',
    localeKey === 'zh-CN'
      ? '按场景修订号批量保存视角、图层显隐与资产图层顺序。使用 getMapContext 获取修订号和图层。操作只更新 Runtime 场景，Viewer 通过现有恢复流程读取。'
      : 'Save a revision-checked batch of camera, layer visibility, and asset layer ordering changes. Use getMapContext for the revision and layers. Updates the Runtime scene for subsequent Viewer restoration.',
    sceneBatchInputFields,
    { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false, title: 'Execute Scene Batch' },
    async params => {
      const sessionId = dependencies.resolveMapSessionId((params as { sessionId?: string }).sessionId)
      let committed: ReturnType<typeof dependencies.mapSessions.commitSceneBatch<ReturnType<typeof applySceneBatch>>>
      try {
        committed = dependencies.mapSessions.commitSceneBatch(sessionId, params.expectedRevision, draft =>
          applySceneBatch(draft, params, assetId => !!dependencies.assetStore.get(sessionId, assetId)))
      } catch (error) {
        const code = error instanceof MapSessionVersionConflictError ? 'revision_conflict'
          : error instanceof SceneCheckpointNotFoundError ? 'session_not_found'
          : error instanceof SceneBatchInputError ? 'invalid_operation'
          : undefined
        if (!code || !(error instanceof Error)) throw error
        const path = error instanceof SceneBatchInputError ? error.path : undefined
        return {
          isError: true,
          content: [{ type: 'text' as const, text: JSON.stringify({
            success: false, code, error: error.message, ...(path ? { path } : {}),
          }) }],
        }
      }
      try {
        await dependencies.flushScene()
      } catch (error) {
        return {
          isError: true,
          content: [{ type: 'text' as const, text: JSON.stringify({
            success: false, code: 'persistence_unconfirmed', revision: committed.revision,
            error: error instanceof Error ? error.message : String(error),
          }) }],
        }
      }
      const result = {
        success: true, revision: committed.revision, storage: committed.storage,
        viewer: 'not_dispatched', operations: committed.result,
      }
      return { structuredContent: result, content: [{ type: 'text' as const, text: JSON.stringify(result) }] }
    },
    { strictInput: true },
  )

  registerTool(
    'getSelection',
    localeKey === 'zh-CN'
      ? '读取当前地图/GIS 会话中用户最近一次确认的矩形、多边形或框选空间范围 selection'
      : 'Read the most recently confirmed map/GIS rectangle, polygon, or drawn area selection in the current thread',
    {},
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false, title: 'Get Selection' },
    async params => {
      const sessionId = dependencies.resolveMapSessionId((params as { sessionId?: string }).sessionId)
      const state = dependencies.mapSessions.getOrCreate(sessionId)
      const selection = state.selection
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify({
              sessionId,
              revision: state.revision,
              selection: selection ? compactSelection(selection) : null,
            }),
          },
          ...(selection ? [selectionResourceLink(selection)] : []),
        ],
      }
    },
  )

  registerTool(
    'getMapAssetResource',
    localeKey === 'zh-CN'
      ? '获取当前 thread 已上传 SHP/GeoJSON asset 的紧凑元数据和 typed ResourceLink；用于把完整几何服务端传给其他 MCP 工具，避免把 GeoJSON 放进模型上下文'
      : 'Get compact metadata and a typed ResourceLink for an uploaded SHP/GeoJSON asset in the current thread so full geometry can be handed to another MCP tool without model-side copying',
    {
      assetId: z.string().min(1).max(256),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false, title: 'Get Map Asset Resource' },
    async params => {
      const input = params as { assetId: string; sessionId?: string }
      const sessionId = dependencies.resolveMapSessionId(input.sessionId)
      const asset = dependencies.assetStore.get(sessionId, input.assetId)
      if (!asset) {
        return {
          content: [{
            type: 'text' as const,
            text: JSON.stringify({ success: false, error: 'Asset not found' }),
          }],
          isError: true,
        }
      }
      if (!dependencies.assetStore.getGeoJsonBytes(sessionId, input.assetId)) {
        return {
          content: [{
            type: 'text' as const,
            text: JSON.stringify({
              success: false,
              error: 'Asset does not contain GeoJSON geometry',
            }),
          }],
          isError: true,
        }
      }
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify({
              assetId: asset.assetId,
              name: asset.name,
              format: asset.format,
              metadata: compactAssetMetadata(asset.metadata, { includeFields: true }),
              resourceUri: assetResourceUri(asset.assetId),
            }),
          },
          assetResourceLink(asset, dependencies.assetStore),
        ],
      }
    },
  )

  registerTool(
    'selectCurrentArea',
    localeKey === 'zh-CN'
      ? '使用当前地图框选/多边形范围执行 GIS 空间选择（intersects/contains/centroid-in），无需模型重复传递 selection 几何'
      : 'Run GIS spatial selection (intersects/contains/centroid-in) against the current drawn map area without copying selection geometry into the tool call',
    {
      layerIds: z.array(z.string().min(1).max(256)).max(200).optional(),
      predicate: z.enum(['intersects', 'contains', 'centroid-in']).default('intersects'),
      limit: z.number().int().min(1).max(1000).optional(),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false, title: 'Select Current Area' },
    async params => {
      const input = params as {
        layerIds?: string[]
        predicate: 'intersects' | 'contains' | 'centroid-in'
        limit?: number
        sessionId?: string
      }
      const sessionId = dependencies.resolveMapSessionId(input.sessionId)
      const state = dependencies.mapSessions.getOrCreate(sessionId)
      if (!state.selection) {
        return {
          content: [{ type: 'text' as const, text: JSON.stringify({ success: false, error: 'No active map selection in this session' }) }],
          isError: true,
        }
      }
      const selection = state.selection.kind === 'bbox'
        ? {
            kind: 'bbox' as const,
            bbox: state.selection.bbox,
            ...(state.selection.bufferMeters !== undefined ? { bufferMeters: state.selection.bufferMeters } : {}),
          }
        : {
            kind: 'polygon' as const,
            polygon: state.selection.polygon,
            ...(state.selection.bufferMeters !== undefined ? { bufferMeters: state.selection.bufferMeters } : {}),
          }
      try {
        const result = await dependencies.sendToBrowser('selectByArea', {
          sessionId,
          selection,
          predicate: input.predicate,
          ...(input.layerIds ? { layerIds: input.layerIds } : {}),
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
        })
        return { content: [{ type: 'text' as const, text: JSON.stringify(result ?? { success: true }) }] }
      } catch (error) {
        return {
          content: [{ type: 'text' as const, text: JSON.stringify({ success: false, error: error instanceof Error ? error.message : String(error) }) }],
          isError: true,
        }
      }
    },
  )

  registerTool(
    'loadAssetLayer',
    localeKey === 'zh-CN'
      ? '把当前 thread 已上传的 SHP/Shapefile 或 GeoJSON asset 加载为 Cesium 地图图层'
      : 'Load an uploaded SHP/Shapefile or GeoJSON asset from the current thread as a Cesium map layer',
    {
      assetId: z.string().min(1).max(256),
      name: z.string().max(200).optional(),
    },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false, title: 'Load Asset Layer' },
    async params => {
      const input = params as { assetId: string; name?: string; sessionId?: string }
      const sessionId = dependencies.resolveMapSessionId(input.sessionId)
      const asset = dependencies.assetStore.get(sessionId, input.assetId)
      if (!asset) {
        return {
          content: [{ type: 'text' as const, text: JSON.stringify({ success: false, error: 'Asset not found' }) }],
          isError: true,
        }
      }
      try {
        const layerId = dependencies.stableAssetLayerId(asset.assetId)
        const result = await dependencies.sendToBrowser('session.loadAssetLayer', {
          sessionId,
          assetId: asset.assetId,
          assetPath: `/api/assets/${encodeURIComponent(asset.assetId)}/data.geojson?session=${encodeURIComponent(sessionId)}`,
          layerId,
          name: input.name ?? asset.name.replace(/\.zip$/i, ''),
        })
        const loadedLayer = dependencies.asRecord(dependencies.readBridgeData(result))
        if (loadedLayer && typeof loadedLayer.id === 'string') {
          dependencies.mapSessions.upsertLayer(sessionId, {
            id: loadedLayer.id,
            ...(typeof loadedLayer.name === 'string' ? { name: loadedLayer.name } : {}),
            ...(typeof loadedLayer.type === 'string' ? { type: loadedLayer.type } : {}),
            ...(typeof loadedLayer.visible === 'boolean' ? { visible: loadedLayer.visible } : {}),
            ...(typeof loadedLayer.color === 'string' ? { color: loadedLayer.color } : {}),
            dataRefId: asset.assetId,
          })
        } else {
          dependencies.mapSessions.upsertLayer(sessionId, {
            id: layerId,
            name: input.name ?? asset.name.replace(/\.zip$/i, ''),
            visible: true,
            dataRefId: asset.assetId,
          })
        }
        return { content: [{ type: 'text' as const, text: JSON.stringify(result ?? { success: true }) }] }
      } catch (error) {
        return {
          content: [{ type: 'text' as const, text: JSON.stringify({ success: false, error: error instanceof Error ? error.message : String(error) }) }],
          isError: true,
        }
      }
    },
  )

  registerTool(
    'exportMapArtifact',
    localeKey === 'zh-CN'
      ? '导出地图 artifact：当前视图 PNG、场景 JSON、选区或选中要素 GeoJSON，或按 entityIds 导出本会话已保存的点线面（无需打开地图）；返回 assetId/downloadUrl 而不是大尺寸 base64'
      : 'Export a map artifact: view PNG, scene JSON, selection GeoJSON, selected-feature GeoJSON, or persisted point/line/polygon geometry by entityIds (no open Viewer needed); return assetId/downloadUrl instead of large base64 payloads',
    artifactInputFields,
    { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false, title: 'Export Map Artifact' },
    async params => {
      const input = params as ExportMapArtifactInput & { sessionId?: string }
      const sessionId = dependencies.resolveMapSessionId(input.sessionId)
      try {
        const parsed = exportMapArtifactInputSchema.parse({
          type: input.type,
          ...(input.entityIds ? { entityIds: input.entityIds } : {}),
          ...(input.format ? { format: input.format } : {}),
          ...(input.layerIds ? { layerIds: input.layerIds } : {}),
          ...(input.predicate ? { predicate: input.predicate } : {}),
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
        })
        const result = await createSessionMapArtifact(sessionId, parsed, dependencies)
        return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] }
      } catch (error) {
        return {
          content: [{ type: 'text' as const, text: JSON.stringify({ success: false, error: error instanceof Error ? error.message : String(error) }) }],
          isError: true,
        }
      }
    },
  )

  registerTool(
    'requestMapInteraction',
    localeKey === 'zh-CN'
      ? '请求 Viewer 让用户在地图上绘制/框选矩形或多边形范围；非阻塞返回 interactionId，后续通过 getMapContext/getSelection 读取结果'
      : 'Ask the Viewer user to draw/select a rectangle or polygon map area; returns a non-blocking interactionId and later exposes the result via getMapContext/getSelection',
    {
      type: z.literal('select-area').default('select-area'),
      mode: z.enum(['bbox', 'polygon']),
      prompt: z.string().max(500).optional(),
    },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false, title: 'Request Map Interaction' },
    async params => {
      const input = params as {
        type: 'select-area'
        mode: 'bbox' | 'polygon'
        prompt?: string
        sessionId?: string
      }
      const sessionId = dependencies.resolveMapSessionId(input.sessionId)
      const state = dependencies.mapSessions.requestInteraction(sessionId, {
        type: input.type,
        mode: input.mode,
        ...(input.prompt ? { prompt: input.prompt } : {}),
      })
      const interaction = state.interaction!
      try {
        await dependencies.flushScene()
        dependencies.readBridgeData(await dependencies.sendToBrowser('session.requestInteraction', {
          sessionId,
          interactionId: interaction.interactionId,
          type: interaction.type,
          mode: interaction.mode,
          ...(interaction.prompt ? { prompt: interaction.prompt } : {}),
        }))
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        dependencies.mapSessions.failInteraction(sessionId, interaction.interactionId, message)
        await dependencies.flushScene()
        return {
          content: [{ type: 'text' as const, text: JSON.stringify({ success: false, interactionId: interaction.interactionId, error: message }) }],
          isError: true,
        }
      }
      return {
        content: [{ type: 'text' as const, text: JSON.stringify({ success: true, interactionId: interaction.interactionId, status: 'pending' }) }],
      }
    },
  )
}
