import { z } from 'zod'
import { insertFeatureSchema } from './feature-patch.js'
import { layerMetadataChangesSchema } from './layer-patch.js'
import { spatialAnalysisSchemas } from './spatial-analysis.js'

export const MAP_BATCH_TOOL = 'execute_map_batch'
export const mapOperationIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/

const alias = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/)
const layerId = z.string().min(1).max(128)
const layer = z.union([z.strictObject({ id: layerId }), z.strictObject({ alias })])
const geometry = z.object({ type: z.string() }).passthrough()
const area = z.union([
  spatialAnalysisSchemas.select_by_polygon.shape.polygon,
  z.strictObject({ layer, featureId: insertFeatureSchema.shape.id }),
])

export const mapBatchStepSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('create_layer'), id: layerId, name: z.string().trim().min(1).max(200), as: alias.optional() }),
  z.strictObject({ op: z.literal('update_layer'), layer, changes: layerMetadataChangesSchema }),
  z.strictObject({ op: z.literal('insert_feature'), layer, feature: insertFeatureSchema }),
  z.strictObject({ op: z.literal('select_features'), layer, intersects: area, as: alias }),
  z.strictObject({
    op: z.literal('patch_attributes'), selection: alias,
    set: z.record(z.string(), z.unknown()).optional(),
    unset: z.array(z.string().max(1024)).min(1).max(64).optional(),
  }),
  z.strictObject({ op: z.literal('assert_topology'), geometry }),
])

export const mapBatchSchema = z.strictObject({
  operationId: z.string().regex(mapOperationIdPattern),
  expectedMapRevision: z.number().int().nonnegative(),
  steps: z.array(mapBatchStepSchema).min(1).max(32),
}).refine(input => input.steps.some(step =>
  step.op === 'create_layer' || step.op === 'update_layer' || step.op === 'insert_feature' || step.op === 'patch_attributes'),
{ message: 'A map batch requires at least one mutation' })

export type MapBatchInput = z.infer<typeof mapBatchSchema>
export interface MapBatchResult {
  stepCount: number
  steps: Array<{ op: MapBatchInput['steps'][number]['op']; layerId?: string; featureId?: string | number; matched?: number; targeted?: number }>
}
