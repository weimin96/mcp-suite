import { AssetInputError, AssetLimitError, type GeoJsonFeatureCollection } from './asset-store.js'
import type { SceneEntityIntent } from './map-session.js'

export const MAX_EXPORT_ENTITY_IDS = 100
export const MAX_EXPORT_ENTITY_VERTICES = 50000

export class GeometryEntityNotFoundError extends Error {}

type Position = [number, number] | [number, number, number]
function position(input: unknown): Position {
  if (!Array.isArray(input) || (input.length !== 2 && input.length !== 3)
      || !input.every(Number.isFinite) || Math.abs(input[0]) > 180 || Math.abs(input[1]) > 90
      || (input.length === 3 && (input[2] < -12000 || input[2] > 50000000))) {
    throw new AssetInputError('Cannot export an invalid WGS84 coordinate')
  }
  return input.length === 3 ? [input[0], input[1], input[2]] : [input[0], input[1]]
}

// Emit a closed, counter-clockwise exterior ring. Computing area relative to
// the first vertex avoids cancellation for small footprints; unwrap longitudes
// for the orientation check only (output always uses the original coordinates).
function exteriorRing(points: Position[]): Position[] {
  const first = points[0]!, last = points[points.length - 1]!
  if (first[0] === last[0] && first[1] === last[1]) {
    if (first.length !== last.length || first[2] !== last[2])
      throw new AssetInputError('Polygon closure has conflicting heights')
    points.pop()
  }
  if (points.length < 3) throw new AssetInputError('Polygon requires three distinct vertices')
  let prevX = 0, prevY = 0, sum = 0, previousLongitude = first[0]
  for (let i = 1; i <= points.length; i++) {
    const next = points[i % points.length]!
    let delta = next[0] - previousLongitude
    if (delta > 180) delta -= 360
    if (delta < -180) delta += 360
    const x = prevX + delta, y = next[1] - first[1]
    sum += prevX * y - x * prevY
    prevX = x; prevY = y; previousLongitude = next[0]
  }
  if (sum === 0) throw new AssetInputError('Cannot export a zero-area polygon')
  return sum > 0 ? [...points, first] : [first, ...points.slice(1).reverse(), first]
}

/** Only Runtime-confirmed geometry intents from the caller's session. Never
 * serialize asset URLs, model files, internal fields or unrelated entities. */
export function entityGeoJson(entities: SceneEntityIntent[], ids: string[] | undefined): GeoJsonFeatureCollection {
  if (!Array.isArray(ids) || !ids.length || ids.length > MAX_EXPORT_ENTITY_IDS
      || ids.some(id => typeof id !== 'string' || id.length === 0 || id.length > 256)
      || new Set(ids).size !== ids.length) {
    throw new AssetInputError('Specify 1–100 unique entityIds')
  }
  const wanted = new Set(ids)
  const byId = new Map(entities.filter(e => wanted.has(e.entityId)).map(e => [e.entityId, e]))
  let remaining = MAX_EXPORT_ENTITY_VERTICES
  const features = ids.map(id => {
    const item = byId.get(id)
    if (!item) throw new GeometryEntityNotFoundError('One or more entities were not found in this session')
    const { action, createParams: create, updateParams: update } = item
    const properties: Record<string, unknown> = {}
    if (typeof create.label === 'string' && create.label) properties.label = typeof update?.label === 'string' ? update.label : create.label
    let geometry: Record<string, unknown>
    if (action === 'addMarker') {
      const moved = update?.position as Record<string, unknown> | undefined
      const coord = moved ? [moved.longitude, moved.latitude, ...(moved.height === undefined ? [] : [moved.height])] : [create.longitude, create.latitude]
      geometry = { type: 'Point', coordinates: position(coord) }
      remaining--
    } else if (action === 'addPolyline' || action === 'addPolygon') {
      const coords = create.coordinates
      const line = action === 'addPolyline'
      if (!Array.isArray(coords) || coords.length < (line ? 2 : 3) || coords.length > 10000)
        throw new AssetInputError('Invalid entity vertex list')
      if (coords.length > remaining) throw new AssetLimitError('Entity GeoJSON export exceeds the 50000-vertex limit')
      const points = coords.map(position)
      if (line && !points.some(p => p[0] !== points[0]![0] || p[1] !== points[0]![1] || (p[2] ?? 0) !== (points[0]![2] ?? 0)))
        throw new AssetInputError('Line requires two distinct vertices')
      const output = line ? points : exteriorRing(points)
      remaining -= output.length
      geometry = { type: line ? 'LineString' : 'Polygon', coordinates: line ? output : [output] }
    } else {
      throw new AssetInputError('Only MCP-created points, polylines and polygons can be exported as GeoJSON')
    }
    if (remaining < 0) throw new AssetLimitError('Entity GeoJSON export exceeds the 50000-vertex limit')
    return { type: 'Feature' as const, id, properties, geometry }
  })
  return { type: 'FeatureCollection', features }
}
