import { featurePatchSchema, type FeaturePatch, type MapSessionSnapshot } from '@openlayers-mcp/contracts'
import { parseAttributePatch, patchAttributes } from './attribute-patch.js'
import { parseFeatureCollection } from './geojson.js'

export class FeaturePatchError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FeaturePatchError'
  }
}

// The Viewer caps one feature document at 1 MiB at its own edit boundary; the
// Runtime applies the same limits so a patch can never persist a larger record.
const FEATURE_BYTES = 1024 * 1024
// A geometry-only validation wrapper is slightly larger than the geometry document.
const GEOMETRY_ENVELOPE_BYTES = 128
// The same total feature budget a full session snapshot enforces.
const MAX_FEATURES = 100_000

// Per-feature Viewer tokens are checked by the Viewer. A Runtime batch instead
// pins the entire layer document with its map revision.
type FeatureChange =
  | Omit<Extract<FeaturePatch, { op: 'properties' }>, 'expectedRevision'>
  | Omit<Extract<FeaturePatch, { op: 'geometry' }>, 'expectedRevision'>
  | Omit<Extract<FeaturePatch, { op: 'delete' }>, 'expectedRevision'>
  | Extract<FeaturePatch, { op: 'insert' }>
  | (Omit<Extract<FeaturePatch, { op: 'attributes' }>, 'targets'> & { targets: { featureId: string | number }[] })

type Layers = MapSessionSnapshot['layers']
type Layer = Layers[number]
type Feature = Layer['data']['features'][number]

const bytes = (text: string) => new TextEncoder().encode(text).byteLength
// Feature identity is typed: a patch may not address feature 7 as "7".
const idKey = (id: string | number) => typeof id + ':' + String(id)

/** Validate (never coerce or drop) the whole patch before it can touch a session. */
export function parseFeaturePatch(value: unknown): FeaturePatch {
  const parsed = featurePatchSchema.safeParse(value)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const path = issue && issue.path.length > 0 ? issue.path.join('.') + ': ' : ''
    throw new FeaturePatchError('Invalid feature patch: ' + path + (issue?.message ?? 'invalid fields'))
  }
  return parsed.data
}

/** Every GeoJSON domain rejection becomes one FeaturePatchError so the Runtime can
 * report the real reason instead of a generic storage failure. */
function parseRow(value: unknown, limit: number): Feature {
  try {
    return parseFeatureCollection(value, { maxFeatures: 1, maxSerializedBytes: limit }).features[0]!
  } catch (error) {
    throw new FeaturePatchError(error instanceof Error ? error.message : 'Invalid feature data')
  }
}

function checkedProperties(value: unknown): Record<string, unknown> | null {
  return parseRow(
    { type: 'FeatureCollection', features: [{ type: 'Feature', geometry: null, properties: value }] },
    FEATURE_BYTES,
  ).properties ?? null
}

function checkedGeometry(value: unknown): Feature['geometry'] {
  const geometry = parseRow(
    { type: 'FeatureCollection', features: [{ type: 'Feature', geometry: value }] },
    FEATURE_BYTES + GEOMETRY_ENVELOPE_BYTES,
  ).geometry ?? null
  // The Viewer measures the geometry document itself, not this validation envelope.
  if (bytes(JSON.stringify(geometry)) > FEATURE_BYTES)
    throw new FeaturePatchError('Geometry exceeds the 1 MiB edit limit')
  return geometry
}

/** Apply one validated patch to the layer document a transaction just observed.
 * Only the target features change; every other layer keeps its exact content.
 * Nothing is written when any part of the patch is rejected.
 *
 * `expectedRevision` is the Viewer's optimistic edit token, not a value the
 * Runtime ever issued: the Viewer checks it before it sends the patch and is the
 * only author of one. The Runtime therefore enforces what it can prove on its own
 * document — layer and typed feature existence, GeoJSON and attribute validity,
 * duplicate identities and size limits — and applies the whole patch or nothing. */
export function applyFeaturePatch(layers: Layers, patch: FeatureChange): Layers {
  const index = layers.findIndex(layer => layer.id === patch.layerId)
  if (index < 0) throw new FeaturePatchError('Layer not found: ' + patch.layerId)
  const layer = layers[index]!
  if (layer.type === 'raster' || layer.type === 'remote-vector')
    throw new FeaturePatchError('Layer has no editable features: ' + layer.id)

  const features: (Feature | undefined)[] = layer.data.features.slice()
  const positions = new Map<string, number>()
  const usedIds = new Set<string>()
  features.forEach((feature, position) => {
    if (!feature) return
    positions.set(idKey(feature.id!), position)
    usedIds.add(String(feature.id))
  })
  const locate = (id: string | number): number => {
    const position = positions.get(idKey(id))
    if (position === undefined) throw new FeaturePatchError('Feature not found: ' + JSON.stringify(id))
    return position
  }

  switch (patch.op) {
    case 'properties': {
      const position = locate(patch.featureId)
      features[position] = { ...features[position]!, properties: checkedProperties(patch.properties) }
      break
    }
    case 'geometry': {
      const position = locate(patch.featureId)
      features[position] = { ...features[position]!, geometry: checkedGeometry(patch.geometry) }
      break
    }
    case 'delete': {
      const position = locate(patch.featureId)
      features[position] = undefined
      positions.delete(idKey(patch.featureId))
      usedIds.delete(String(patch.featureId))
      break
    }
    case 'insert': {
      const id = patch.feature.id
      // The renderer indexes feature IDs by string, so "7" and 7 are the same slot.
      if (usedIds.has(String(id))) throw new FeaturePatchError('Duplicate feature ID: ' + JSON.stringify(id))
      const row = parseRow({
        type: 'FeatureCollection',
        features: [{
          type: 'Feature', id, geometry: patch.feature.geometry,
          ...(patch.feature.properties === undefined ? {} : { properties: patch.feature.properties }),
        }],
      }, FEATURE_BYTES)
      features.push({ type: 'Feature', id, properties: row.properties ?? null, geometry: row.geometry ?? null })
      positions.set(idKey(id), features.length - 1)
      usedIds.add(String(id))
      break
    }
    case 'attributes': {
      let attributes: ReturnType<typeof parseAttributePatch>
      try { attributes = parseAttributePatch(patch.set, patch.unset) } catch (error) {
        throw new FeaturePatchError(error instanceof Error ? error.message : 'Invalid attribute patch')
      }
      const seen = new Set<string>()
      for (const target of patch.targets) {
        const key = idKey(target.featureId)
        if (seen.has(key)) throw new FeaturePatchError('Duplicate target feature ID: ' + JSON.stringify(target.featureId))
        seen.add(key)
        const position = locate(target.featureId)
        const current = features[position]!
        const { properties, modified } = patchAttributes(current.properties ?? null, attributes)
        if (!modified.length) continue
        features[position] = { ...current, properties: checkedProperties(properties) }
      }
      break
    }
  }

  const kept = features.filter((feature): feature is Feature => feature !== undefined)
  const total = layers.reduce((count, row, position) =>
    count + (position === index ? kept.length : row.data.features.length), 0)
  if (total > MAX_FEATURES) throw new FeaturePatchError('Session feature limit exceeded (' + MAX_FEATURES + ')')
  const next = layers.slice()
  next[index] = { ...layer, data: { ...layer.data, features: kept } }
  return next
}
