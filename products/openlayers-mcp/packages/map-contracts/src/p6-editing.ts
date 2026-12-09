import { z } from 'zod'

const featureId = z.union([z.string().max(1024), z.number().finite()])
const field = z.string().max(1024)
const batch = z.strictObject({
  layerId: z.string().min(1).max(128),
  targets: z.array(z.strictObject({ featureId, expectedRevision:z.string().uuid() })).min(1).max(100),
  // z.record strips legitimate reserved GeoJSON field names; validate the JSON
  // object and field limits at the editing boundary before touching the source.
  set: z.unknown().optional().describe('Object of literal top-level attribute names to JSON values; never dotted paths.'),
  unset: z.array(field).max(64).optional(),
})
export const editingSchemas = {
  validate_feature_topology: z.strictObject({geometry:z.union([z.object({type:z.string()}).passthrough(),z.null()])}),
  preview_batch_attributes: batch,
  apply_batch_attributes: batch,
} as const
export type EditingTool = keyof typeof editingSchemas
export const editingWrites = {
  validate_feature_topology:false, preview_batch_attributes:false, apply_batch_attributes:true,
} as const satisfies Record<EditingTool,boolean>
export const editingDescriptions = {
  validate_feature_topology:'Check a candidate WGS84 geometry without modifying it. Reports XY line crossings, duplicate adjacent vertices, invalid polygon shells/holes or rings and issue locations. GeoJSON null is allowed. Up to 4096 positions and 32 diagnostics.',
  preview_batch_attributes:'Preview one top-level attribute patch on 1–100 explicit typed feature IDs in one vector layer. Include expectedRevision from query_features/get_feature for every target. set assigns JSON values (including null); unset removes keys. Returns bounded before/after diffs, counts and truncation flag; no mutation or reservation.',
  apply_batch_attributes:'Atomically apply the same patch from preview_batch_attributes to the same typed IDs and expected revisions. All targets must still exist and match. Set/unset up to 64 distinct fields; unrelated properties and all geometry remain untouched. One successful batch is a single undo step in a durable session.',
} satisfies Record<EditingTool,string>
