import { z } from 'zod'

const layerId = z.string().min(1).max(128)
const featureId = z.union([z.string(), z.number().finite()])
const address = { layerId, featureId }
const guarded = { ...address, expectedRevision: z.string().uuid() }
const scalar = z.union([z.string().max(4096), z.number().finite(), z.boolean(), z.null()])
// z.record() strips some reserved keys. Preserve legitimate GeoJSON attribute names
// including "constructor" and "__proto__"; domain validation runs before writing.
const properties = z.unknown()
const filter = z.discriminatedUnion('op', [
  z.object({ field: z.string().max(1024), op: z.literal('exists') }),
  z.object({ field: z.string().max(1024), op: z.literal('eq'), value: scalar }),
  z.object({ field: z.string().max(1024), op: z.literal('contains'), value: z.string().min(1).max(4096) }),
  z.object({ field: z.string().max(1024), op: z.enum(['lt','lte','gt','gte']), value: z.number().finite() }),
])
const bbox = z.tuple([z.number().min(-180).max(180),z.number().min(-90).max(90),z.number().min(-180).max(180),z.number().min(-90).max(90)])
  .refine(([w,s,e,n]) => w<=e && s<=n,'bbox must be ordered')
export const featureWorkflowSchemas = {
  get_feature: z.object(address),
  query_features: z.object({layerId, bbox: bbox.optional(), filter: filter.optional(), fields: z.array(z.string().max(1024)).max(64).optional(),
    offset: z.number().int().min(0).max(100_000).default(0), limit: z.number().int().min(1).max(200).default(50)}),
  insert_feature: z.object({layerId, feature:z.object({type:z.literal('Feature'), id:featureId.optional(), geometry:z.unknown(), properties:properties.optional()}).strict()}),
  update_feature_properties:z.object({...guarded,properties}),
  delete_feature:z.object(guarded),
  export_selected_geojson:z.object({layerId,featureIds:z.array(featureId).min(1).max(1000)}),
} as const
export type FeatureWorkflowTool = keyof typeof featureWorkflowSchemas
export const featureWorkflowWrites = {get_feature:false,query_features:false,insert_feature:true,update_feature_properties:true,delete_feature:true,export_selected_geojson:false} satisfies Record<FeatureWorkflowTool,boolean>
export const featureWorkflowDescriptions = {
  get_feature:'Read a WGS84 GeoJSON feature by layerId and typed featureId. Local features include the current edit revision. On a WFS layer only currently loaded features can be read: the result is viewport-scoped, read-only, and has no edit revision.',
  query_features:'Page one local vector layer in stable numeric-then-string feature ID order (50 by default, maximum 200). Optional exact geometry intersection bbox (W,S,E,N) and one literal attribute filter; use fields:[] for IDs/types only. Returns rows without geometry, total and nextOffset. For a read-only WFS layer, use query_viewport_features instead.',
  insert_feature:'Insert one WGS84 GeoJSON Feature in an existing vector layer. Optional ID retains its original type; duplicates, including string/numeric aliases, are rejected.',
  update_feature_properties:'Replace the entire properties object (or null), preserving geometry and ID. Supply expectedRevision from get_feature/query_features. Omitted properties are removed.',
  delete_feature:'Delete a single feature only if the typed ID and expectedRevision still match.',
  export_selected_geojson:'Export only the explicitly selected typed feature IDs from one layer as a WGS84 FeatureCollection (1–1000 distinct IDs; at most 1 MiB). Missing IDs fail, never fall back to exporting every feature.',
} satisfies Record<FeatureWorkflowTool,string>
