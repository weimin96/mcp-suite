import { businessSourceIdSchema, fieldStyleSchema, type MapSessionSnapshot } from '@openlayers-mcp/contracts'
import { isCoordinate, parseFeatureCollection } from './geojson.js'

export const MAX_SESSION_SNAPSHOT_BYTES = 32 * 1024 * 1024
const MAX_FEATURES = 100_000
const types = new Set(['marker', 'line', 'polygon', 'drawing', 'geojson', 'raster', 'remote-vector'])

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new TypeError('Invalid map snapshot: ' + message)
}
function record(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}
function exact(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
  check(record(value) && Object.keys(value).every(k => keys.includes(k)), 'unexpected object or field')
}
function between(value: unknown, min: number, max: number): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
}

// Keep the persisted document portable JSON. Never silently turn NaN into null,
// drop fields, accept cyclic/prototyped objects, or recursively process unbounded attributes.
function validateJson(root: unknown): void {
  let lowerBound = 0
  const active = new Set<object>()
  function visit(value: unknown, depth: number): void {
    check(depth <= 64, 'JSON nesting exceeds 64')
    lowerBound += typeof value === 'string' ? value.length + 2 : 1
    check(lowerBound <= MAX_SESSION_SNAPSHOT_BYTES, 'payload exceeds 32 MiB')
    if (value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)) return
    check(Array.isArray(value) || record(value), 'non-JSON value')
    check(!active.has(value), 'cyclic JSON')
    active.add(value)
    if (Array.isArray(value)) {
      for (let i=0; i<value.length; i++) visit(value[i], depth+1)
    } else {
      for (const key of Object.keys(value)) {
        lowerBound += key.length + 3
        visit(value[key], depth+1)
      }
    }
    active.delete(value)
  }
  visit(root, 0)
  check(new TextEncoder().encode(JSON.stringify(root)).byteLength <= MAX_SESSION_SNAPSHOT_BYTES, 'payload exceeds 32 MiB')
}

/** A camera-only document has the same strict WGS84 view contract as a full snapshot. */
export function parseSessionView(value: unknown): MapSessionSnapshot['view'] {
  exact(value, ['center', 'zoom', 'rotation'])
  check(isCoordinate(value.center) && between(value.zoom, 0, 28) && typeof value.rotation === 'number' && Number.isFinite(value.rotation), 'invalid WGS84 view')
  return value as MapSessionSnapshot['view']
}

/** Validate (never trim/coerce) a whole document before applying or committing any part. */
export function parseSessionSnapshot(value: unknown): MapSessionSnapshot {
  exact(value, ['version', 'view', 'layers'])
  check(value.version === 1, 'unsupported version')
  parseSessionView(value.view)
  check(Array.isArray(value.layers) && value.layers.length <= 256, 'expected at most 256 layers')
  validateJson(value)
  const ids = new Set<string>()
  let remaining = MAX_FEATURES
  for (const layer of value.layers) {
    exact(layer, ['id','name','type','visible','style','data','opacity','sourceId'])
    check(typeof layer.id === 'string' && layer.id.length > 0 && layer.id.length <= 128 && !ids.has(layer.id), 'invalid or duplicate layer ID')
    ids.add(layer.id)
    check(typeof layer.name === 'string' && layer.name.length <= 200 && typeof layer.type === 'string' && types.has(layer.type) && typeof layer.visible === 'boolean', 'invalid layer metadata')
    const style = layer.style
    check(layer.opacity === undefined || between(layer.opacity, 0, 1), 'invalid layer opacity')
    if (layer.type === 'raster' || layer.type === 'remote-vector') {
      check(businessSourceIdSchema.safeParse(layer.sourceId).success, 'invalid or missing ' + layer.type + ' source ID')
      exact(layer.data, ['type','features'])
      check(layer.data.type === 'FeatureCollection' && Array.isArray(layer.data.features) && !layer.data.features.length,
        layer.type + ' layers cannot store features or source configuration')
      if (layer.type === 'raster') {
        exact(style, [])
        continue
      }
    } else check(layer.sourceId === undefined, 'unexpected vector source ID')
    exact(style, ['color','width','fillOpacity','fieldStyle'])
    check(style.fieldStyle === undefined || fieldStyleSchema.safeParse(style.fieldStyle).success, 'invalid field style')
    check((style.color === undefined || typeof style.color === 'string' && style.color.length <= 64 && !/url\s*\(|https?:|data:/i.test(style.color)) &&
      (style.width === undefined || between(style.width, 0.5, 32)) &&
      (style.fillOpacity === undefined || between(style.fillOpacity, 0, 1)), 'invalid layer style')
    // A remote vector may retain presentation, never the viewport features.
    if (layer.type === 'remote-vector') continue
    const data = parseFeatureCollection(layer.data, {maxFeatures:remaining, maxSerializedBytes:MAX_SESSION_SNAPSHOT_BYTES})
    remaining -= data.features.length
    const featureIds = new Set<string>()
    for (const f of data.features) {
      check(f.id !== undefined && !featureIds.has(String(f.id)), 'missing or duplicate feature ID')
      featureIds.add(String(f.id))
    }
  }
  return value as unknown as MapSessionSnapshot
}
