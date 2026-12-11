import { AssetInputError, AssetLimitError, DEFAULT_MAX_ASSET_FEATURES, type GeoJsonFeatureCollection } from './asset-store.js'

export const MAX_GEOJSON_UPLOAD_BYTES = 10 * 1024 * 1024

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function positions(value: unknown, depth: number, minimum: number): boolean {
  if (!Array.isArray(value)) return false
  if (depth === 0) return value.length >= 2 && value.every(Number.isFinite)
  if (value.length < minimum) return false
  return value.every(part => positions(part, depth - 1, depth === 1 ? 2 : minimum))
}

function isGeometry(value: unknown, depth = 0): boolean {
  const geometry = asObject(value)
  if (!geometry || depth > 32) return false
  const coords = geometry.coordinates
  const line = (part: unknown) => positions(part, 1, 2)
  const polygon = (part: unknown) => Array.isArray(part) && part.length > 0 && part.every(ring => {
    if (!positions(ring, 1, 4) || !Array.isArray(ring)) return false
    const first = ring[0] as number[]
    const last = ring[ring.length - 1] as number[]
    return first.length === last.length && first.every((coord, index) => coord === last[index])
  })
  switch (geometry.type) {
    case 'Point': return positions(coords, 0, 2)
    case 'MultiPoint': return positions(coords, 1, 0)
    case 'LineString': return line(coords)
    case 'MultiLineString': return Array.isArray(coords) && coords.every(line)
    case 'Polygon': return polygon(coords)
    case 'MultiPolygon': return Array.isArray(coords) && coords.every(polygon)
    case 'GeometryCollection':
      return Array.isArray(geometry.geometries) && geometry.geometries.every(child => isGeometry(child, depth + 1))
    default: return false
  }
}

export function parseGeoJsonUpload(bytes: Uint8Array): GeoJsonFeatureCollection {
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    throw new AssetInputError('GeoJSON 文件必须是有效的 UTF-8 JSON')
  }

  const input = asObject(parsed)
  if (!input) throw new AssetInputError('文件内容不是 GeoJSON')
  const crs = asObject(input.crs)
  const crsProperties = asObject(crs?.properties)
  if (input.crs != null
    && !(crs?.type === 'name' && ['EPSG:4326', 'urn:ogc:def:crs:EPSG::4326', 'urn:ogc:def:crs:OGC:1.3:CRS84'].includes(String(crsProperties?.name)))
    && !(crs?.type === 'EPSG' && crsProperties?.code === 4326)) {
    throw new AssetInputError('GeoJSON 坐标系必须为 WGS 84（EPSG:4326）')
  }

  let features: unknown[]
  if (input.type === 'FeatureCollection' && Array.isArray(input.features)) {
    features = input.features
  } else if (input.type === 'Feature') {
    features = [input]
  } else if (isGeometry(input)) {
    features = [{ type: 'Feature', geometry: input, properties: null }]
  } else {
    throw new AssetInputError('文件内容不是有效的 GeoJSON')
  }
  if (features.length > DEFAULT_MAX_ASSET_FEATURES) {
    throw new AssetLimitError(`GeoJSON 要素数量超过 ${DEFAULT_MAX_ASSET_FEATURES}`)
  }
  for (const [index, value] of features.entries()) {
    const feature = asObject(value)
    if (feature?.type !== 'Feature'
      || (feature.geometry !== null && !isGeometry(feature.geometry))
      || (feature.properties !== null && !asObject(feature.properties))
      || (feature.id !== undefined && typeof feature.id !== 'string' && !Number.isFinite(feature.id))) {
      throw new AssetInputError(`GeoJSON 第 ${index + 1} 个要素无效`)
    }
  }
  const collection = {
    ...(input.type === 'FeatureCollection' ? input : {}),
    type: 'FeatureCollection',
    features,
  } as GeoJsonFeatureCollection
  // RFC 7946 uses WGS 84, including files with legacy CRS metadata.
  delete collection.crs
  return collection
}
