/**
 * Display-only, bounded GeoJSON preview for complex uploaded vector assets.
 *
 * The full-resolution GeoJSON is never mutated: exports, GIS tools and MCP
 * resources keep reading the original. Only the Viewer requests the preview.
 * This module also parses existing stored files one feature at a time so an
 * old 150+ MiB asset does not require JSON.parse of the entire file.
 */
import { createReadStream } from 'node:fs'
import type { GeoJsonFeatureCollection } from './asset-store.js'

export const MAP_PREVIEW_MAX_COORDINATES = 100_000
export const MAP_PREVIEW_MAX_BYTES = 12 * 1024 * 1024
export class MapPreviewLimitError extends Error {}

type Position = number[]
type Geometry = Record<string, unknown> | null
type Feature = GeoJsonFeatureCollection['features'][number]

function countCoordinates(value: unknown): number {
  if (!Array.isArray(value)) return 0
  if (value.length >= 2 && typeof value[0] === 'number' && typeof value[1] === 'number') return 1
  let total = 0
  for (const child of value) total += countCoordinates(child)
  return total
}

export function countGeoJsonCoordinates(data: GeoJsonFeatureCollection): number {
  const countGeometry = (g: Geometry): number => {
    if (!g) return 0
    if (g.type === 'GeometryCollection') {
      return Array.isArray(g.geometries)
        ? g.geometries.reduce<number>((sum, child) => sum + countGeometry(child as Geometry), 0)
        : 0
    }
    return countCoordinates(g.coordinates)
  }
  return data.features.reduce((sum, feature) => sum + countGeometry(feature.geometry), 0)
}

function sqSegmentDistance(p: Position, a: Position, b: Position, latitudeScale: number): number {
  const ax = a[0]! * latitudeScale
  const ay = a[1]!
  const bx = b[0]! * latitudeScale
  const by = b[1]!
  const px = p[0]! * latitudeScale
  const py = p[1]!
  const dx = bx - ax
  const dy = by - ay
  const lengthSq = dx * dx + dy * dy
  const t = lengthSq === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lengthSq))
  return (px - ax - t * dx) ** 2 + (py - ay - t * dy) ** 2
}

/** Iterative RDP avoids stack overflows with large SHP rings. */
function simplifyLine(line: Position[], tolerance: number, latitudeScale: number): Position[] {
  if (line.length <= 4) return line
  const flags = new Uint8Array(line.length)
  flags[0] = flags[line.length - 1] = 1
  const stack: Array<[number, number]> = [[0, line.length - 1]]
  const threshold = tolerance * tolerance
  while (stack.length) {
    const [start, end] = stack.pop()!
    let largest = threshold
    let selected = -1
    for (let index = start + 1; index < end; index++) {
      const distance = sqSegmentDistance(line[index]!, line[start]!, line[end]!, latitudeScale)
      if (distance > largest) {
        largest = distance
        selected = index
      }
    }
    if (selected !== -1) {
      flags[selected] = 1
      stack.push([start, selected], [selected, end])
    }
  }
  const result: Position[] = []
  for (let index = 0; index < line.length; index++) if (flags[index]) result.push(line[index]!)
  return result
}

function simplifyRing(ring: Position[], tolerance: number, latitudeScale: number): Position[] {
  if (ring.length < 5) return ring
  const closed = ring[0]![0] === ring[ring.length - 1]![0]
    && ring[0]![1] === ring[ring.length - 1]![1]
  if (!closed) return ring // do not silently close malformed geometry
  let points = simplifyLine(ring, tolerance, latitudeScale)
  if (points.length < 4) {
    // A near-collinear ring still needs three unique vertices to remain a polygon.
    points = [ring[0]!, ring[Math.floor((ring.length - 1) / 3)]!,
      ring[Math.floor((ring.length - 1) * 2 / 3)]!, ring[ring.length - 1]!]
  }
  // Do not invent malformed zero-area rings: leave the source ring unchanged.
  let area = 0
  for (let i = 1; i < points.length; i++) {
    area += points[i - 1]![0]! * points[i]![1]! - points[i]![0]! * points[i - 1]![1]!
  }
  return Number.isFinite(area) && Math.abs(area) > 1e-15 ? points : ring
}

function simplifyGeometry(geometry: Geometry, tolerance: number, latitudeScale: number): Geometry {
  if (!geometry) return geometry
  const simplifyPolygon = (polygon: Position[][]): Position[][] =>
    polygon.map(ring => simplifyRing(ring, tolerance, latitudeScale))
  switch (geometry.type) {
    case 'LineString':
      return { ...geometry, coordinates: simplifyLine(geometry.coordinates as Position[], tolerance, latitudeScale) }
    case 'MultiLineString':
      return { ...geometry, coordinates: (geometry.coordinates as Position[][]).map(
        line => simplifyLine(line, tolerance, latitudeScale)) }
    case 'Polygon':
      return { ...geometry, coordinates: simplifyPolygon(geometry.coordinates as Position[][]) }
    case 'MultiPolygon':
      return { ...geometry, coordinates: (geometry.coordinates as Position[][][]).map(simplifyPolygon) }
    case 'GeometryCollection':
      return { ...geometry, geometries: (geometry.geometries as Geometry[]).map(
        child => simplifyGeometry(child, tolerance, latitudeScale)) }
    default:
      return geometry
  }
}

function toleranceFromBounds(bounds?: [number, number, number, number]): { tolerance: number, latitudeScale: number } {
  if (!bounds) return { tolerance: 0.0001, latitudeScale: 1 }
  const scale = Math.max(0.1, Math.abs(Math.cos(((bounds[1] + bounds[3]) / 2) * Math.PI / 180)))
  const extent = Math.hypot((bounds[2] - bounds[0]) * scale, bounds[3] - bounds[1])
  return { tolerance: Math.max(extent / 8000, 0.000001), latitudeScale: scale }
}

function reducePreview(
  features: Feature[], bounds?: [number, number, number, number],
): Uint8Array {
  const { tolerance, latitudeScale } = toleranceFromBounds(bounds)
  let simplified = features.map(feature => ({
    ...feature,
    geometry: simplifyGeometry(feature.geometry, tolerance, latitudeScale),
  }))
  let reductionTolerance = tolerance
  // Apply further simplification to the already-reduced geometry as needed.
  // Never deliver an unbounded GeoJSON blob to the Cesium Entity renderer.
  for (let step = 0; step < 12; step++) {
    const result: GeoJsonFeatureCollection = { type: 'FeatureCollection', features: simplified }
    const coordCount = countGeoJsonCoordinates(result)
    if (coordCount <= MAP_PREVIEW_MAX_COORDINATES) {
      const bytes = new TextEncoder().encode(JSON.stringify(result))
      if (bytes.length <= MAP_PREVIEW_MAX_BYTES) return bytes
    }
    reductionTolerance *= 2
    simplified = simplified.map(feature => ({
      ...feature,
      geometry: simplifyGeometry(feature.geometry, reductionTolerance, latitudeScale),
    }))
  }
  throw new MapPreviewLimitError(
    '数据几何复杂度超过单图层预览上限，请按区域筛选或拆分图层后重试；原始数据未被修改',
  )
}

/** Undefined means that the full-resolution data already fits the render budget. */
export function createMapPreview(
  data: GeoJsonFeatureCollection,
  sourceBytes: number,
  bounds?: [number, number, number, number],
): Uint8Array | undefined {
  if (sourceBytes <= MAP_PREVIEW_MAX_BYTES && countGeoJsonCoordinates(data) <= MAP_PREVIEW_MAX_COORDINATES) {
    return undefined
  }
  return reducePreview(data.features, bounds)
}

/**
 * Scan the FileAssetStore's JSON.stringify-created FeatureCollection without
 * retaining the entire document. Strings and escapes are handled while finding
 * matching braces; a single feature (not the entire file) is JSON.parsed.
 */
export async function createMapPreviewFromFile(
  filePath: string,
  bounds?: [number, number, number, number],
): Promise<Uint8Array> {
  const features: Feature[] = []
  const { tolerance, latitudeScale } = toleranceFromBounds(bounds)
  let searching = true
  let prefix = ''
  let reading = false
  let depth = 0
  let inString = false
  let escaped = false
  let start = -1
  let parts: string[] = []
  let done = false
  let scannedPrefix = 0

  for await (const chunk of createReadStream(filePath, { encoding: 'utf8', highWaterMark: 256 * 1024 })) {
    let text: string = chunk
    if (searching) {
      text = prefix + text
      const matched = /"features"\s*:\s*\[/.exec(text)
      if (!matched) {
        scannedPrefix += text.length - prefix.length
        if (scannedPrefix > 1024 * 1024) throw new Error('GeoJSON features array was not found')
        prefix = text.slice(-128)
        continue
      }
      text = text.slice(matched.index + matched[0].length)
      searching = false
      prefix = ''
    }
    for (let i = 0; i < text.length; i++) {
      const char = text[i]!
      if (!reading) {
        if (char === ']') { done = true; break }
        if (char !== '{') continue
        reading = true
        depth = 1
        inString = false
        escaped = false
        start = i
        continue
      }
      if (inString) {
        if (escaped) escaped = false
        else if (char === '\\') escaped = true
        else if (char === '"') inString = false
      } else if (char === '"') {
        inString = true
      } else if (char === '{' || char === '[') {
        depth++
      } else if (char === '}' || char === ']') {
        depth--
        if (depth === 0) {
          parts.push(text.slice(start < 0 ? 0 : start, i + 1))
          const feature = JSON.parse(parts.join('')) as Feature
          features.push({ ...feature, geometry: simplifyGeometry(feature.geometry, tolerance, latitudeScale) })
          parts = []
          start = -1
          reading = false
        }
      }
    }
    if (done) break
    if (reading) {
      parts.push(text.slice(start < 0 ? 0 : start))
      start = -1
    }
  }
  if (!done || reading || searching) throw new Error('Incomplete GeoJSON FeatureCollection')
  // Features are already simplified, so reduction below does not retain the
  // original high-resolution multi-million point coordinate arrays.
  return reducePreview(features, bounds)
}
