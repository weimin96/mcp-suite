import { z } from 'zod'

// Input is a WGS84 GeoJSON geometry, never a Feature, bbox proxy or external URL.
const xy = z.tuple([z.number().min(-180).max(180), z.number().min(-90).max(90)])
const ring = z.array(xy).min(4).max(4_096).refine(v =>
  v[0]?.[0] === v.at(-1)?.[0] && v[0]?.[1] === v.at(-1)?.[1], 'Polygon rings must be closed')
const part = z.array(ring).min(1).max(128)
const polygon = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('Polygon'), coordinates: part }),
  z.strictObject({ type: z.literal('MultiPolygon'), coordinates: z.array(part).min(1).max(128) }),
]).describe('Regional 2D WGS84 Polygon or MultiPolygon, holes allowed, at most 4096 positions. Do not cross or touch the antimeridian or poles.')
const layerId = z.string().min(1).max(128)
const featureId = z.union([z.string().min(1).max(512),z.number().finite()])
const field = z.string().min(1).max(128)
export const spatialAnalysisSchemas = {
  select_by_polygon: z.strictObject({ layerId, polygon, offset: z.number().int().min(0).max(20_000).optional(), limit: z.number().int().min(1).max(200).optional() }),
  selection_statistics: z.strictObject({ layerId, polygon, field: field.optional(), groupBy: field.optional() }),
  buffer_feature: z.strictObject({ layerId, featureId, distance: z.number().positive().max(100_000), unit: z.enum(['meters','kilometers']) }),
  clip_feature: z.strictObject({ layerId, featureId, polygon }),
  overlay_features: z.strictObject({ layerId, featureId, otherLayerId:layerId, otherFeatureId:featureId, operation: z.enum(['intersection','union','difference']) }),
} as const
export type SpatialAnalysisTool = keyof typeof spatialAnalysisSchemas
export const spatialAnalysisWrites = {
  select_by_polygon:false, selection_statistics:false, buffer_feature:false, clip_feature:false, overlay_features:false,
} as const satisfies Record<SpatialAnalysisTool, false>
export const spatialAnalysisDescriptions = {
  select_by_polygon: 'Select features intersecting a WGS84 polygon in one managed vector layer (including boundaries, excluding holes). Read-only, no viewport or visibility filter. Stable source order; offset/limit pages default to 50, maximum 200 IDs.',
  selection_statistics: 'Count all polygon matches and their geometry types; optional field yields count/sum/min/max/mean of finite numbers only, separate missing and nonNumeric counts. Optional groupBy returns up to 100 ordered scalar groups; missing/null are one group.',
  buffer_feature: 'Return a new 2D positive local metric buffer geometry around one typed feature ID, without editing the map. Explicit meters/kilometers, up to 100 km, local spans up to 10 degrees, latitudes within 85 degrees, no antimeridian crossing. GeometryCollection not supported.',
  clip_feature: 'Clip a stored Polygon/MultiPolygon by a WGS84 Polygon/MultiPolygon. Return only the 2D area geometry, or null for no area (including touch only). Does not write a layer.',
  overlay_features: 'Compute area intersection, union or ordered difference (first minus second) of two stored polygonal features in this session. Return 2D WGS84 geometry or null; point/line contacts are not area. No map edits.',
} satisfies Record<SpatialAnalysisTool, string>
export function isSpatialAnalysisTool(name: string): name is SpatialAnalysisTool {
  return Object.prototype.hasOwnProperty.call(spatialAnalysisSchemas, name)
}
