import type { MapLayerSummary } from '@openlayers-mcp/contracts'

export type { GeoJsonFeatureCollection } from '@openlayers-mcp/contracts'

export { isCoordinate, parseFeatureCollection, type GeoJsonLimits } from './geojson.js'

export function randomUuidV4(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  // Non-secure-context intranet HTTP still exposes getRandomValues.
  const bytes=crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex=Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('')
  return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-')
}

export function createStableId(prefix: string, supplied?: string): string {
  const normalized = supplied?.trim()
  if (normalized) return normalized
  return `${prefix}_${randomUuidV4()}`
}

export function isValidSessionId(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)
}

export function summarizeLayer(layer: MapLayerSummary): MapLayerSummary {
  return {
    id: layer.id,
    name: layer.name,
    type: layer.type,
    visible: layer.visible,
    featureCount: layer.featureCount,
    ...(layer.viewport === undefined ? {} : {viewport:{...layer.viewport}}),
    ...(layer.opacity === undefined ? {} : { opacity: layer.opacity }),
    ...(layer.sourceId === undefined ? {} : { sourceId: layer.sourceId }),
    ...(layer.fieldStyle === undefined ? {} : { fieldStyle: layer.fieldStyle }),
  }
}

export { parseSessionSnapshot, parseSessionView, MAX_SESSION_SNAPSHOT_BYTES } from './session-snapshot.js'
export { applyLayerMetadataPatch, parseLayerMetadataPatch, LayerPatchError } from './layer-patch.js'
export { applyFeaturePatch, parseFeaturePatch, FeaturePatchError } from './feature-patch.js'
export {
  checkAttributeValues, parseAttributePatch, patchAttributes, plainAttributes, sameAttributeValue,
  type AttributePatch,
} from './attribute-patch.js'
export { runSpatialAnalysis } from './spatial-analysis.js'
export { prepareSpatialResult } from './spatial-result.js'
export { diagnoseTopology, assertEditableTopology } from './p6-topology.js'

export {executeAnalysisWorkflow,WORKFLOW_ENGINE} from './analysis-workflow.js'

export { planMapBatch } from './map-batch.js'
