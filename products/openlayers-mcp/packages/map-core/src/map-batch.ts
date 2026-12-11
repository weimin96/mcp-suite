import type { MapBatchInput, MapBatchResult, MapSessionSnapshot } from '@openlayers-mcp/contracts'
import { applyFeaturePatch } from './feature-patch.js'
import { applyLayerMetadataPatch } from './layer-patch.js'
import { diagnoseTopology } from './p6-topology.js'
import { selectFeaturesByPolygon } from './spatial-analysis.js'

const MAX_SELECTION = 100

function assertTopology(geometry: unknown) {
  const issue = diagnoseTopology(geometry).issues[0]
  if (issue) throw new Error(`Topology ${issue.code} at ${issue.path}: ${issue.message}`)
}

/** Evaluate each step against the result of the preceding steps, with no I/O. */
export function planMapBatch(base: MapSessionSnapshot, steps: MapBatchInput['steps']) {
  let layers = base.layers
  type Binding = { layerId: string } & ({ kind: 'layer' } | { kind: 'selection'; ids: (string | number)[] })
  const bindings = new Map<string, Binding>()
  const bind = (alias: string, binding: Binding) => {
    if (bindings.has(alias)) throw new Error('Duplicate alias: ' + alias)
    bindings.set(alias, binding)
  }
  const resolveLayer = (reference: { id: string } | { alias: string }) => {
    if ('id' in reference) return reference.id
    const binding = bindings.get(reference.alias)
    if (binding?.kind !== 'layer') throw new Error('Unknown layer alias: ' + reference.alias)
    return binding.layerId
  }

  const localLayer = (layerId: string) => {
    const layer = layers.find(row => row.id === layerId)
    if (!layer || layer.type === 'raster' || layer.type === 'remote-vector')
      throw new Error('Spatial selection requires a local vector layer: ' + layerId)
    return layer
  }

  const summaries = steps.map((step, index): MapBatchResult['steps'][number] => {
    const { op } = step
    try {
      switch (op) {
        case 'create_layer': {
          if (layers.some(layer => layer.id === step.id)) throw new Error('Layer ID already exists: ' + step.id)
          if (step.as) bind(step.as, { kind: 'layer', layerId: step.id })
          layers = [...layers, { id: step.id, name: step.name, type: 'geojson', visible: true, style: {},
            data: { type: 'FeatureCollection', features: [] } }]
          return { op, layerId: step.id }
        }
        case 'update_layer': {
          const layerId = resolveLayer(step.layer)
          layers = applyLayerMetadataPatch(layers, { ...step.changes, layerId })
          return { op, layerId }
        }
        case 'insert_feature': {
          const layerId = resolveLayer(step.layer)
          if (step.feature.geometry !== null) assertTopology(step.feature.geometry)
          layers = applyFeaturePatch(layers, { op: 'insert', layerId, feature: step.feature })
          return { op, layerId, featureId: step.feature.id }
        }
        case 'select_features': {
          const layerId = resolveLayer(step.layer)
          const source = localLayer(layerId)
          const operand = step.intersects
          let polygon: unknown = operand
          if ('featureId' in operand) {
            const areaLayer = localLayer(resolveLayer(operand.layer))
            const feature = areaLayer.data.features.find(row => row.id === operand.featureId)
            if (!feature) throw new Error('Area feature not found with the supplied typed ID')
            polygon = feature.geometry
          }
          const { total, featureIds } = selectFeaturesByPolygon(() => source.data, layerId, polygon, 0, MAX_SELECTION)
          if (total > MAX_SELECTION) throw new Error('Spatial selection matches over 100 features; narrow the polygon')
          bind(step.as, { kind: 'selection', layerId, ids: featureIds })
          return { op, layerId, matched: total }
        }
        case 'patch_attributes': {
          const selection = bindings.get(step.selection)
          if (selection?.kind !== 'selection') throw new Error('Unknown selection alias: ' + step.selection)
          const { layerId, ids } = selection
          if (!ids.length) throw new Error('Attribute patch requires a non-empty selection')
          layers = applyFeaturePatch(layers, { op: 'attributes', layerId,
            targets: ids.map(featureId => ({ featureId })), set: step.set, unset: step.unset })
          return { op, layerId, targeted: ids.length }
        }
        case 'assert_topology':
          assertTopology(step.geometry)
          return { op }
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'Invalid map batch step'
      throw new Error(`Step ${index + 1} (${op}): ${reason}`)
    }
  })
  const result: MapBatchResult = { stepCount: summaries.length, steps: summaries }
  return { snapshot: { ...base, layers }, result }
}
