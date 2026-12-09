import { z } from 'zod'
import { featureWorkflowSchemas } from './feature-workflow.js'

// Reuse the exact literal-key filter, projected field names and WGS84 bounds
// accepted by live feature queries; these read a committed map revision instead.
const live = featureWorkflowSchemas.query_features.shape
const common = {
  layerId: live.layerId, bbox: live.bbox, filter: live.filter,
  expectedRevision: z.number().int().nonnegative().optional(),
}
export const savedFeatureSchemas = {
  query_saved_features: z.strictObject({
    ...common, fields: live.fields, offset: live.offset, limit: live.limit,
    includeGeometry: z.boolean().default(false),
  }),
  aggregate_saved_features: z.strictObject({...common, field: z.string().max(1024)}),
}
export type SavedQueryInput = z.output<typeof savedFeatureSchemas.query_saved_features>
export type SavedAggregateInput = z.output<typeof savedFeatureSchemas.aggregate_saved_features>
export const savedFeatureWrites = {query_saved_features:false, aggregate_saved_features:false} as const
export const savedFeatureDescriptions = {
  query_saved_features: 'Query one committed SQLite vector layer without a Viewer. bbox is inclusive WGS84 envelope overlap, not exact geometry intersection; a viewport crossing the dateline needs two queries. Page by numeric IDs then UTF-8 binary string IDs. On later pages pass nextOffset as offset and the returned revision as expectedRevision. Optional includeGeometry and fields; fields:[] returns no properties. Pages are limited to 200 rows and 1 MiB.',
  aggregate_saved_features: 'Count and summarize a literal numeric attribute of matching features in one committed SQLite vector layer without a Viewer. Optional attribute filter and inclusive WGS84 envelope bbox. Missing, null and other nonnumeric values are counted separately; with no numeric values min/max/sum/mean are null. expectedRevision pins the result to a committed map revision.',
} as const
