import type { Coordinate, MapLayerSummary } from '@openlayers-mcp/contracts'

export interface GeoJsonFeatureCollection {
  type: 'FeatureCollection'
  features: Array<{
    type: 'Feature'
    id?: string | number
    properties?: Record<string, unknown> | null
    geometry: {
      type: string
      coordinates?: unknown
      geometries?: unknown[]
    } | null
  }>
  [key: string]: unknown
}

export interface GeoJsonLimits {
  maxFeatures: number
  maxSerializedBytes: number
}

const DEFAULT_GEOJSON_LIMITS: GeoJsonLimits = {
  maxFeatures: 100_000,
  maxSerializedBytes: 32 * 1024 * 1024,
}

function checkCrs(o: Record<string, unknown>): void {
  if (o.crs == null) return
  const crs = o.crs as {type?: string; properties?: {name?: string}}
  if (crs.type !== 'name' || !['EPSG:4326','urn:ogc:def:crs:EPSG::4326','urn:ogc:def:crs:OGC:1.3:CRS84','OGC:CRS84'].includes(crs.properties?.name ?? ''))
    throw new TypeError('Expected WGS84 GeoJSON; reproject the source before importing')
}

function validGeometry(value: unknown, depth = 0): boolean {
  if (depth > 32 || !value || typeof value !== 'object' || Array.isArray(value)) return false
  const g = value as Record<string, unknown>
  checkCrs(g)
  const position = (p: unknown): p is number[] => Array.isArray(p) && p.length >= 2
    && p.every(n => typeof n === 'number' && Number.isFinite(n))
    && Math.abs(p[0]) <= 180 && Math.abs(p[1]) <= 90
  const line = (p: unknown) => Array.isArray(p) && p.length >= 2 && p.every(position)
  const ring = (p: unknown) => {
    if (!Array.isArray(p) || p.length < 4 || !p.every(position)) return false
    const a = p[0]!, b = p[p.length - 1]!
    return a.length === b.length && a.every((n: number, i: number) => n === b[i])
  }
  const polygon = (p: unknown) => Array.isArray(p) && p.length > 0 && p.every(ring)
  const c = g.coordinates
  switch (g.type) {
    case 'Point': return position(c)
    case 'MultiPoint': return Array.isArray(c) && c.every(position)
    case 'LineString': return line(c)
    case 'MultiLineString': return Array.isArray(c) && c.every(line)
    case 'Polygon': return polygon(c)
    case 'MultiPolygon': return Array.isArray(c) && c.every(polygon)
    case 'GeometryCollection': return Array.isArray(g.geometries) && g.geometries.every(child => validGeometry(child, depth+1))
    default: return false
  }
}

export function parseFeatureCollection(
  value: unknown,
  limits: GeoJsonLimits = DEFAULT_GEOJSON_LIMITS,
): GeoJsonFeatureCollection {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('GeoJSON must be an object')
  }

  const candidate = value as Record<string, unknown>
  if (candidate.type !== 'FeatureCollection' || !Array.isArray(candidate.features)) {
    throw new TypeError('Expected a GeoJSON FeatureCollection')
  }
  checkCrs(candidate)
  if (candidate.features.length > limits.maxFeatures) {
    throw new RangeError(`GeoJSON feature limit exceeded (${limits.maxFeatures})`)
  }

  const serialized = JSON.stringify(value)
  if (new TextEncoder().encode(serialized).byteLength > limits.maxSerializedBytes) {
    throw new RangeError(`GeoJSON payload exceeds ${limits.maxSerializedBytes} bytes`)
  }

  for (let index = 0; index < candidate.features.length; index += 1) {
    const feature = candidate.features[index]
    if (!feature || typeof feature !== 'object' || Array.isArray(feature)) {
      throw new TypeError(`Feature at index ${index} must be an object`)
    }
    const record = feature as Record<string, unknown>
    if (record.type !== 'Feature' || !('geometry' in record)) {
      throw new TypeError(`Feature at index ${index} is not a valid GeoJSON Feature`)
    }
    checkCrs(record)
    if (record.id !== undefined && typeof record.id !== 'string' && !(typeof record.id === 'number' && Number.isFinite(record.id)))
      throw new TypeError(`Feature ID at index ${index} must be a string or finite number`)
    if (record.properties != null && (typeof record.properties !== 'object' || Array.isArray(record.properties)))
      throw new TypeError(`Feature properties at index ${index} must be an object or null`)
    if (record.geometry !== null && !validGeometry(record.geometry))
      throw new TypeError(`Feature geometry at index ${index} is invalid; expected WGS84 GeoJSON`)
  }

  return value as GeoJsonFeatureCollection
}

export function createStableId(prefix: string, supplied?: string): string {
  const normalized = supplied?.trim()
  if (normalized) return normalized
  return `${prefix}_${crypto.randomUUID()}`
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
  }
}

export function isCoordinate(value: unknown): value is Coordinate {
  return Array.isArray(value)
    && value.length === 2
    && typeof value[0] === 'number'
    && Number.isFinite(value[0])
    && value[0] >= -180
    && value[0] <= 180
    && typeof value[1] === 'number'
    && Number.isFinite(value[1])
    && value[1] >= -90
    && value[1] <= 90
}

