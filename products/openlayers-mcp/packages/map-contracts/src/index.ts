export * from './default-layer-tree.js'
import { z } from 'zod'
import { featureWorkflowSchemas, featureWorkflowWrites } from './feature-workflow.js'
import { businessLayerToolSchemas, businessLayerToolWrites, type FieldStyle } from './business-layer.js'
import { spatialAnalysisSchemas, spatialAnalysisWrites } from './spatial-analysis.js'

import { savedFeatureSchemas, savedFeatureWrites } from './saved-features.js'
import { spatialResultSchemas, spatialResultWrites } from './spatial-result.js'
import { editingSchemas, editingWrites } from './p6-editing.js'
export * from './saved-features.js'
export * from './spatial-result.js'
export * from './p6-editing.js'
export * from './feature-workflow.js'
export * from './business-layer.js'
export * from './remote-vector.js'
export * from './spatial-analysis.js'
export * from './layer-patch.js'
export * from './feature-patch.js'
export * from './work.js'

export const coordinateSchema = z.tuple([
  z.number().min(-180).max(180),
  z.number().min(-90).max(90),
])

export const lineCoordinatesSchema = z.array(coordinateSchema).min(2).max(100_000)
const polygonRingSchema = z.array(coordinateSchema).min(4).max(100_000).refine(ring => {
  const first = ring[0]
  const last = ring.at(-1)
  return Boolean(first && last && first[0] === last[0] && first[1] === last[1])
}, { message: 'Polygon rings must be closed' })
export const polygonCoordinatesSchema = z.array(polygonRingSchema).min(1).max(10_000)

const featureAddress = {
  layerId: z.string().min(1).max(128),
  featureId: z.union([z.string(), z.number().finite()]),
}

export const mapToolSchemas = {
  ...featureWorkflowSchemas,
  ...businessLayerToolSchemas,
  ...spatialAnalysisSchemas,
  ...savedFeatureSchemas,
  ...spatialResultSchemas,
  ...editingSchemas,
  get_feature_geometry: z.object(featureAddress),
  replace_feature_geometry: z.object({
    ...featureAddress, expectedRevision: z.string().uuid(), allowDimensionLoss: z.boolean().optional(),
    geometry: z.union([z.object({ type: z.string() }).passthrough(), z.null()]),
  }),
  get_map_state: z.object({}),
  set_view: z.object({
    longitude: z.number().min(-180).max(180),
    latitude: z.number().min(-90).max(90),
    zoom: z.number().min(0).max(28).optional(),
    durationMs: z.number().int().min(0).max(10_000).optional(),
  }),
  add_marker: z.object({
    longitude: z.number().min(-180).max(180),
    latitude: z.number().min(-90).max(90),
    id: z.string().min(1).max(128).optional(),
    name: z.string().max(200).optional(),
    color: z.string().max(64).optional(),
  }),
  add_polyline: z.object({
    coordinates: lineCoordinatesSchema,
    id: z.string().min(1).max(128).optional(),
    name: z.string().max(200).optional(),
    color: z.string().max(64).optional(),
    width: z.number().min(0.5).max(32).optional(),
  }),
  add_polygon: z.object({
    coordinates: polygonCoordinatesSchema,
    id: z.string().min(1).max(128).optional(),
    name: z.string().max(200).optional(),
    color: z.string().max(64).optional(),
    fillOpacity: z.number().min(0).max(1).optional(),
  }),
  add_geojson_layer: z.object({
    data: z.unknown(),
    id: z.string().min(1).max(128).optional(),
    name: z.string().max(200).optional(),
    color: z.string().max(64).optional(),
  }),
  list_layers: z.object({}),
  export_layer_geojson: z.object({ id: z.string().min(1).max(128) }),
  set_layer_visibility: z.object({
    id: z.string().min(1).max(128),
    visible: z.boolean(),
  }),
  remove_layer: z.object({ id: z.string().min(1).max(128) }),
  select_by_area: z.object({
    bbox: z.tuple([
      z.number().min(-180).max(180),
      z.number().min(-90).max(90),
      z.number().min(-180).max(180),
      z.number().min(-90).max(90),
    ]).refine(([west, south, east, north]) => west <= east && south <= north, {
      message: 'bbox must be ordered as west <= east and south <= north',
    }),
  }),
  measure: z.object({
    geometry: z.unknown(),
  }),
} as const

export type MapToolName = keyof typeof mapToolSchemas
export type Coordinate = [longitude: number, latitude: number]
export type Bbox = [west: number, south: number, east: number, north: number]

export interface MapCommand {
  id: string
  sessionId: string
  action: MapToolName
  params: Record<string, unknown>
}

export interface MapCommandResult<T = unknown> {
  success: boolean
  data?: T
  error?: string
}

export interface MapLayerSummary {
  id: string
  name: string
  type: 'marker' | 'line' | 'polygon' | 'geojson' | 'drawing' | 'raster' | 'remote-vector'
  visible: boolean
  /** Null when the complete dataset is not held locally (remote vector references). */
  featureCount: number | null
  /** Ephemeral Viewer cache only, never serialized in a committed document. */
  viewport?: {state:'idle'|'loading'|'ready'|'partial'|'error'|'unavailable';count:number|null;detail?:string}
  opacity?: number
  /** Opaque public catalog identifier, not a request URL or credential. */
  sourceId?: string
  fieldStyle?: FieldStyle
}

export interface MapViewState {
  center: Coordinate
  zoom: number
  rotation: number
  bounds: Bbox
  projection: 'EPSG:3857'
}

export interface MapViewerStatus {
  sessionId: string
  connected: boolean
  engine: 'openlayers'
  protocolVersion: 1
  connectedAt?: string
}

export function isMapToolName(value: string): value is MapToolName {
  return Object.prototype.hasOwnProperty.call(mapToolSchemas, value)
}


export interface GeoJsonFeatureCollection {
  type: 'FeatureCollection'
  features: Array<{
    type: 'Feature'
    id?: string | number
    properties?: Record<string, unknown> | null
    geometry: {
      type: string
      coordinates?: unknown
      geometries?: unknown[]
    } | null
  }>
  [key: string]: unknown
}

/** A committed map document. All coordinates are WGS84; layer order is bottom to top.
 * No engine objects, ephemeral selection, resource URLs, grants or credentials.
 * Imported feature IDs become mandatory at the durable snapshot boundary.
 */
export interface MapSessionSnapshot {
  version: 1
  view: Pick<MapViewState, 'center' | 'zoom' | 'rotation'>
  layers: Array<Pick<MapLayerSummary, 'id' | 'name' | 'type' | 'visible'> & {
    opacity?: number
    sourceId?: string
    style: {color?: string; width?: number; fillOpacity?: number; fieldStyle?: FieldStyle}
    data: GeoJsonFeatureCollection
  }>
}

// Read/write classification is shared by command ACK gating, Viewer commits and MCP annotations.
export const mapToolWrites = {
  ...featureWorkflowWrites,
  ...businessLayerToolWrites,
  ...spatialAnalysisWrites,
  ...savedFeatureWrites,
  ...spatialResultWrites,
  ...editingWrites,
  get_map_state: false, get_feature_geometry: false, list_layers: false, export_layer_geojson: false,
  select_by_area: false, measure: false, set_view: true, add_marker: true, add_polyline: true,
  add_polygon: true, add_geojson_layer: true, set_layer_visibility: true, remove_layer: true,
  replace_feature_geometry: true,
} satisfies Record<MapToolName, boolean>

export const MCP_LAYER_EXPORT_BYTES = 1024 * 1024

/** These tools need a durable session: P5 reads/writes committed data; batch apply needs atomic undo. */
export function needsSavedSession(tool:MapToolName): boolean {
  return tool === 'apply_batch_attributes' || Object.hasOwn(savedFeatureSchemas,tool) || Object.hasOwn(spatialResultSchemas,tool)
}

export * from './analysis-workflow.js'

export * from './map-batch.js'
