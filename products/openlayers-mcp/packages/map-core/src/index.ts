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
    if (record.geometry !== null && (
      typeof record.geometry !== 'object' || Array.isArray(record.geometry)
      || typeof (record.geometry as Record<string, unknown>).type !== 'string'
    )) {
      throw new TypeError(`Feature geometry at index ${index} is invalid`)
    }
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

