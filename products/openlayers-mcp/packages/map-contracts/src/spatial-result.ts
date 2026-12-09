import { z } from 'zod'
import { spatialAnalysisSchemas } from './spatial-analysis.js'

// Reuse the exact read-only operation contracts. In particular, a feature ID of
// number 7 is NOT the same operand as the string "7". Never accept a supplied
// geometry as the result of an analysis; calculate it from this session.
const analysis = z.discriminatedUnion('tool', [
  z.strictObject({tool:z.literal('buffer_feature'), params:spatialAnalysisSchemas.buffer_feature}),
  z.strictObject({tool:z.literal('clip_feature'), params:spatialAnalysisSchemas.clip_feature}),
  z.strictObject({tool:z.literal('overlay_features'), params:spatialAnalysisSchemas.overlay_features}),
])
export const spatialResultSchemas = {
  save_analysis_layer: z.strictObject({
    outputLayerId: z.string().trim().min(1).max(128).describe('Stable ID of a NEW, never overwritten, vector layer'),
    name: z.string().trim().min(1).max(200),
    expectedRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    analysis,
  }),
} as const
export const spatialResultWrites = {save_analysis_layer:true} as const
export const spatialResultDescriptions = {
  save_analysis_layer: 'SQLite sessions only. Compute a buffer, polygon clip or overlay from committed features and create a named GeoJSON layer. Use the current revision from get_runtime_status and a fresh outputLayerId. Does not overwrite inputs or existing layers. An empty area creates nothing. The result can be exported and undone; provenance is stored in properties._olAnalysis.',
} as const
export type SpatialResultInput = z.infer<typeof spatialResultSchemas.save_analysis_layer>
