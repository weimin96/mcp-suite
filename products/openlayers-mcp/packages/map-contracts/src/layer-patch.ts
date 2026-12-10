import { z } from 'zod'
import { fieldStyleSchema, type FieldStyle } from './business-layer.js'
import type { MapLayerSummary } from './index.js'

/** A metadata-only edit of one existing layer. Content fields (type, data, sourceId,
 * id) are deliberately absent so a patch can never replace geometry or identity. */
export const layerMetadataPatchSchema = z.strictObject({
  layerId: z.string().min(1).max(128),
  visible: z.boolean().optional(),
  opacity: z.number().min(0).max(1).optional(),
  fieldStyle: fieldStyleSchema.nullable().optional(),
  index: z.number().int().min(0).max(255).optional(),
  name: z.string().trim().min(1).max(200).optional(),
}).refine(patch => patch.visible !== undefined || patch.opacity !== undefined ||
  patch.fieldStyle !== undefined || patch.index !== undefined || patch.name !== undefined,
{ message: 'Layer patch must change at least one metadata field' })
export type LayerMetadataPatch = z.infer<typeof layerMetadataPatchSchema>

/** The authoritative layer summary returned after a patch. It never contains features. */
export interface MapLayerMetadata {
  id: string
  name: string
  type: MapLayerSummary['type']
  visible: boolean
  index: number
  opacity?: number
  sourceId?: string
  fieldStyle?: FieldStyle
}

type LayerDocument = Pick<MapLayerSummary, 'id' | 'name' | 'type' | 'visible' | 'opacity' | 'sourceId'> & {
  style: { fieldStyle?: FieldStyle }
}

export function summarizeLayerMetadata(layers: readonly LayerDocument[]): MapLayerMetadata[] {
  return layers.map((layer, index) => ({
    id: layer.id,
    name: layer.name,
    type: layer.type,
    visible: layer.visible,
    index,
    ...(layer.opacity === undefined ? {} : { opacity: layer.opacity }),
    ...(layer.sourceId === undefined ? {} : { sourceId: layer.sourceId }),
    ...(layer.style.fieldStyle === undefined ? {} : { fieldStyle: layer.style.fieldStyle }),
  }))
}
