import {registerAnalysisWorkflowTools} from './analysis-workflow-mcp.js'
import { randomUUID } from 'node:crypto'
import { McpServer } from '@modelcontextprotocol/server'
import { RESOURCE_MIME_TYPE, registerAppResource, registerAppTool } from '@modelcontextprotocol/ext-apps/server'
import { z } from 'zod'
import {
  MAP_BATCH_TOOL, mapBatchSchema, businessLayerDescriptions, featureWorkflowDescriptions, mapToolSchemas, mapToolWrites,
  spatialAnalysisDescriptions, savedFeatureDescriptions, spatialResultDescriptions, editingDescriptions, needsSavedSession,
  workToolDescriptions, workToolSchemas, type MapToolName, type WorkToolName,
} from '@openlayers-mcp/contracts'
import { isValidSessionId, parseFeatureCollection } from '@openlayers-mcp/core'
import type { ViewerGrant } from '@mcp-suite/map-connection/viewer-access'
import { scopedSessionId } from '@mcp-suite/map-connection/server'
import { supportsMutationReceipt, type MapCommandBroker } from './command-broker.js'
import { operationIdPattern } from './mutation-operation.js'
import {registerEditReviewTools} from '../../../packages/local-review/src/tools.js'

const TOOL_DESCRIPTIONS: Record<MapToolName, string> = {
  ...featureWorkflowDescriptions,
  ...businessLayerDescriptions,
  ...spatialAnalysisDescriptions,
  ...savedFeatureDescriptions,
  ...spatialResultDescriptions,
  ...editingDescriptions,
  get_feature_geometry: 'Read one feature’s WGS84 GeoJSON geometry and revision by stable layerId and featureId. Preserve the original numeric/string feature ID type.',
  replace_feature_geometry: 'Replace one feature’s WGS84 geometry (1 MiB limit) using the expectedRevision from get_feature_geometry. Preserves identity and properties. Dropping Z/M requires explicit allowDimensionLoss. Stale revisions and invalid geometry fail without writing.',
  get_map_state: 'Read the current map center, zoom, rotation, and visible geographic bounds.',
  set_view: 'Navigate the map to a WGS84 longitude/latitude and optional zoom level.',
  add_marker: 'Add a point marker at WGS84 coordinates.',
  add_polyline: 'Draw a line from WGS84 longitude/latitude coordinate pairs.',
  add_polygon: 'Draw a polygon from closed WGS84 coordinate rings.',
  add_geojson_layer: 'Load a GeoJSON FeatureCollection as a managed vector layer.',
  export_layer_geojson: 'Export one entire local vector layer by stable ID as a WGS84 GeoJSON FeatureCollection, including hidden and off-screen features. Limited to 1 MiB; use the Viewer download for larger local layers. Remote WFS layers do not support complete export.',
  list_layers: 'List managed layers in bottom-to-top order. Remote WFS layers have unknown dataset size (featureCount is null); in SQLite mode the saved catalog reference contains no live viewport count.',
  set_layer_visibility: 'Show or hide a managed map layer.',
  remove_layer: 'Remove a managed map layer by its stable layer ID.',
  select_by_area: 'Find loaded vector features intersecting a WGS84 bounding box.',
  measure: 'Calculate geodesic length or area from a GeoJSON LineString or Polygon.',
}

function resultText(value: unknown): string {
  return JSON.stringify(value, null, 2)
}

export function createMapMcpServer(
  broker: MapCommandBroker,
  sessionId: string,
  viewerOrigin: string,
  grant?: ViewerGrant,
  nativeViewerUrl?:()=>URL,
): McpServer {
  if (!isValidSessionId(sessionId)) throw new TypeError('Invalid map session ID')
  const viewerUrl = new URL('/', viewerOrigin)
  viewerUrl.searchParams.set('sessionId', sessionId)
  const appResourceUri = 'ui://openlayers/map-viewer'
  const server = new McpServer({
    name: 'openlayers-mcp',
    version: '0.1.0',
    title: 'OpenLayers GIS MCP',
    description: 'AI-agent tools for controlling an interactive OpenLayers 2D GIS map.',
  }, {
    instructions: [
      'OpenLayers MCP controls a connected 2D GIS Viewer.',
      'Coordinates and GeoJSON use WGS84 longitude/latitude (EPSG:4326).',
      'Use get_runtime_status for the committed map revision, list_layers for stable layer IDs, and get_map_state for a connected Viewer’s camera and WGS84 bounds.',
      'Use add_marker, add_polyline, add_polygon, and add_geojson_layer to create map content.',
      'Layer IDs returned by creation tools are stable identifiers for subsequent visibility and removal operations.',
      'For an approved WFS source use list_business_sources then add_business_layer by sourceId. Only the connected Viewer fetches its viewport. Use query_viewport_features and get_feature to inspect loaded rows; remote layers cannot be edited, queried offline, spatially analyzed or exported as complete datasets.',
      broker.durable
        ? 'Use query_saved_features for paged committed rows and aggregate_saved_features for numeric summaries; pass a WGS84 bbox to limit either operation to a viewport. This does not stream or change the Viewer snapshot. These, list_layers, whole-layer export, spatial analysis, save_analysis_layer and history work offline on the committed SQLite session. Use execute_map_batch for atomic SQLite layer and feature edits with local spatial selection, even offline. Live feature edits and legacy batch previews/applications require an open, hydrated Viewer. validate_feature_topology only needs the submitted geometry.'
        : 'Interactive map tools require the selected Viewer to be open and connected. validate_feature_topology can check supplied geometry without a Viewer. Committed-data queries, materialized results and undoable batch apply are available only in SQLite mode.',
    ].join(' '),
  })

  registerAppResource(server, 'OpenLayers Map Viewer', appResourceUri, {
    description: 'Interactive OpenLayers 2D GIS map.',
    _meta: {
      ui: {
        csp: { frameDomains: [viewerOrigin] },
        prefersBorder: false,
      },
    },
  }, async () => ({
    contents: (() => {
      const appViewerUrl = nativeViewerUrl?.()??new URL(viewerUrl)
      if (!nativeViewerUrl&&broker.requiresTicket(sessionId)) {
        appViewerUrl.hash = new URLSearchParams({ ticket: broker.issueViewerTicket(sessionId, undefined, grant) }).toString()
      }
      return [{
        uri: appResourceUri,
        mimeType: RESOURCE_MIME_TYPE,
        text: `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>OpenLayers Map</title>
<style>html,body,iframe{width:100%;height:100%;margin:0;border:0;overflow:hidden;background:#f7f8fa}iframe{display:block}</style></head>
<body>${nativeViewerUrl?'<a target="_blank" rel="noopener noreferrer" href="'+appViewerUrl.toString()+'">打开地图</a>':'<iframe title="OpenLayers GIS Map" referrerpolicy="no-referrer" src="'+appViewerUrl.toString()+'"></iframe>'}</body>
</html>`,
        _meta: {
          ui: {
            csp: { frameDomains: [viewerOrigin] },
            prefersBorder: false,
          },
        },
      }]
    })(),
  }))

  registerAppTool(server, 'show_map', {
    title: 'Show map',
    description: 'Open the interactive OpenLayers GIS map for the current session.',
    inputSchema: z.object({}),
    _meta: {
      ui: {
        resourceUri: appResourceUri,
        visibility: ['model', 'app'],
      },
    },
  }, async () => ({
    content: [{ type: 'text', text: `OpenLayers map is ready for session "${sessionId}".` }],
    structuredContent: { sessionId, viewerUrl: (nativeViewerUrl?.()??viewerUrl).toString() },
  }))

  for (const name of Object.keys(mapToolSchemas) as MapToolName[]) {
    if (!broker.durable && needsSavedSession(name)) continue
    const receiptEnabled = broker.durable && supportsMutationReceipt(name)
    const schema = mapToolSchemas[name]
    const inputSchema = receiptEnabled ? schema.safeExtend({
      operationId: z.string().regex(operationIdPattern).optional(),
      expectedMapRevision: z.number().int().nonnegative().optional(),
    }) : schema
    server.registerTool(name, {
      description: TOOL_DESCRIPTIONS[name] + (receiptEnabled
        ? ' For a committed receipt, provide a fresh operationId and expectedMapRevision from get_runtime_status. On a lost response retry the exact request or call get_mutation_receipt.' : ''),
      inputSchema: inputSchema as z.ZodType,
      annotations: {
        readOnlyHint: !mapToolWrites[name],
        destructiveHint: ['remove_layer','replace_feature_geometry','delete_feature','update_feature_properties','apply_batch_attributes'].includes(name),
        idempotentHint: !mapToolWrites[name] || ['set_view','set_layer_visibility','set_layer_opacity','set_layer_field_style','move_layer'].includes(name),
        openWorldHint: name === 'add_business_layer',
      },
    }, async (rawParams) => {
      try {
        const { operationId, expectedMapRevision, ...input } = rawParams as Record<string, unknown>
        if ((operationId === undefined) !== (expectedMapRevision === undefined))
          throw new Error('Supply operationId and expectedMapRevision together')
        const key = typeof operationId === 'string' && typeof expectedMapRevision === 'number'
          ? { operationId, expectedMapRevision } : undefined
        const params = name === 'add_geojson_layer'
          ? { ...input, data: parseFeatureCollection(input.data) }
          : input
        const data = await broker.send(sessionId, name, params, key)
        return {
          content: [{ type: 'text' as const, text: resultText(data) }],
          structuredContent: data && typeof data === 'object' && !Array.isArray(data)
            ? data as Record<string, unknown>
            : { result: data },
        }
      } catch (error) {
        return {
          content: [{
            type: 'text' as const,
            text: error instanceof Error ? error.message : String(error),
          }],
          isError: true,
        }
      }
    })
  }

  if (broker.durable) {
    server.registerTool(MAP_BATCH_TOOL, {
      description: 'Execute up to 32 ordered steps as one SQLite map revision. Create/update layers, insert features, select local features intersecting a WGS84 polygon, patch a named selection, and assert topology. Use get_runtime_status for expectedMapRevision. Retry with the same operationId and inputs. The receipt covers SQLite only.',
      inputSchema: mapBatchSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    }, async input => {
      try {
        const receipt = broker.executeMapBatch(sessionId, input)
        return { content: [{ type: 'text', text: JSON.stringify(receipt) }], structuredContent: receipt }
      } catch (error) {
        return { isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : 'Map batch failed' }] }
      }
    })
    server.registerTool('get_mutation_receipt', {
      description: 'Look up a committed MCP mutation by operationId in this session. Works offline. An unknown receipt may have expired or never committed.',
      inputSchema: z.object({ operationId: z.string().regex(operationIdPattern) }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async ({ operationId }) => {
      try {
        const receipt = broker.mutationReceipt(sessionId, operationId)
        return { content: [{ type: 'text', text: resultText(receipt) }], structuredContent: receipt }
      } catch (error) {
        return { isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : 'Session storage unavailable' }] }
      }
    })
    registerEditReviewTools(server,sessionId,broker)
  }
  if (broker.durable) for (const direction of ['undo','redo'] as const) {
    server.registerTool(direction + '_map_edit', {
      description: `${direction === 'undo' ? 'Undo' : 'Redo'} one committed content edit in this session, even if the Viewer is offline. Use get_runtime_status for expectedRevision. To safely retry, reuse the same operationId and expectedRevision.`,
      inputSchema:z.object({
        expectedRevision:z.number().int().nonnegative().optional(),
        operationId:z.string().min(1).max(128).optional(),
      }),
      annotations:{readOnlyHint:false, destructiveHint:false, idempotentHint:false, openWorldHint:false},
    }, async ({expectedRevision,operationId}) => {
      try {
        const result = broker.moveHistory(sessionId,direction,expectedRevision,operationId)
        return {content:[{type:'text',text:resultText(result)}],structuredContent:{...result}}
      } catch (error) {
        return {isError:true,content:[{type:'text',text:error instanceof Error ? error.message : 'History operation failed'}]}
      }
    })
  }
  server.registerTool('get_runtime_status', {
    description: 'Check whether the target OpenLayers Viewer is connected to the Runtime.',
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async () => {
    const info = {sessionId,connected:broker.isConnected(sessionId),...broker.sessionStatus(sessionId)}
    return {content:[{type:'text',text:resultText(info)}],structuredContent:info}
  })

  registerAnalysisWorkflowTools(server,broker,sessionId)

  const workSpaceId = grant?.spaceId ?? broker.defaultSpaceId
  for (const name of Object.keys(workToolSchemas) as WorkToolName[]) {
    server.registerTool(name, {
      description: workToolDescriptions[name],
      inputSchema: workToolSchemas[name] as z.ZodType,
      annotations: {
        readOnlyHint: name === 'work_list' || name === 'work_get',
        destructiveHint: false,
        idempotentHint: name === 'work_list' || name === 'work_get',
        openWorldHint: false,
      },
    }, async rawParams => {
      try {
        if (!broker.durable) throw new Error('Work persistence requires SQLite session persistence; set OPENLAYERS_STATE_PATH')
        const params = rawParams as Record<string, unknown>
        if (name === 'work_list') {
          const works = broker.workList(workSpaceId)
          return {content: [{type: 'text' as const, text: resultText({works})}], structuredContent: {works}}
        }
        if (name === 'work_get') {
          const detail = broker.workGet(workSpaceId, String(params.workId), params.revision as number | undefined)
          if (!detail) throw new Error('Work or revision not found')
          return {content: [{type: 'text' as const, text: resultText(detail)}], structuredContent: detail}
        }
        if (name === 'work_save') {
          const saved = broker.workSave(workSpaceId, sessionId, {
            ...(params.workId === undefined ? {} : {workId: String(params.workId)}),
            ...(params.title === undefined ? {} : {title: String(params.title)}),
            ...(params.source === undefined ? {} : {source: params.source as 'ai' | 'manual'}),
          })
          return {content: [{type: 'text' as const, text: resultText(saved)}], structuredContent: saved}
        }
        const opened = (() => {
          const externalSessionId = 'work-' + randomUUID()
          // Managed MCP addresses sessions through a space-scoped hash; create
          // the durable session at that internal ID and return the external ID
          // the client must use on subsequent MCP calls.
          const durableSessionId = grant ? scopedSessionId('openlayers', grant.spaceId, externalSessionId) : externalSessionId
          return {...broker.workOpen(workSpaceId, String(params.workId), params.revision as number | undefined, durableSessionId),
            sessionId: externalSessionId}
        })()
        return {content: [{type: 'text' as const, text: resultText(opened)}], structuredContent: opened}
      } catch (error) {
        return {isError: true, content: [{type: 'text' as const, text: error instanceof Error ? error.message : 'Work storage unavailable'}]}
      }
    })
  }
  return server
}

