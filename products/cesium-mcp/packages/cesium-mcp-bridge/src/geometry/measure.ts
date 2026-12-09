/**
 * 空间度量：球面面积、测地线长度、点到几何的最近距离。
 *
 * 全部是纯函数，不依赖 Cesium —— 这一层存在的意义就是让"量算了多少"这件事
 * 能被单测直接钉住。此前这段数学散落在 `commands/interaction.ts` 的
 * `computeSphericalArea` 里、且必须依赖 `Cesium.Cartographic` 才能跑，
 * 无法脱离浏览器验证。
 */
import { normalizeRing, unwrapRing } from './bounds'
import { ringsIntersect } from './predicates'
import type { GeoPosition, GeoRing, GeometryLike, SpatialMetric } from './types'

// ========== 球面基础 ==========

/** IUGG 平均地球半径（米）。 */
export const EARTH_RADIUS_METERS = 6371008.8

const DEGREES_TO_RADIANS = Math.PI / 180

/** 两点间的大圆距离（米）。 */
export function haversineMeters(a: GeoPosition, b: GeoPosition): number {
  const lat1 = a[1] * DEGREES_TO_RADIANS
  const lat2 = b[1] * DEGREES_TO_RADIANS
  const deltaLat = lat2 - lat1
  const deltaLon = (b[0] - a[0]) * DEGREES_TO_RADIANS
  const sinLat = Math.sin(deltaLat / 2)
  const sinLon = Math.sin(deltaLon / 2)
  const h = sinLat * sinLat + Math.cos(lat1) * Math.cos(lat2) * sinLon * sinLon
  return 2 * EARTH_RADIUS_METERS * Math.asin(Math.min(1, Math.sqrt(h)))
}

// ========== 面积 ==========

/**
 * 球面多边形面积（平方米）。
 *
 * 用格林公式在球面上积分经度得到面积，等价于对多边形做球面超量求和。
 *
 * **适用范围**：对边沿经线/纬线走的矩形是**解析精确**的（可推得结果就是
 * `R²·Δλ·(sin φ北 − sin φ南)`）；对一般斜边多边形是近似 —— 它把每条边当作
 * 平行圈上的弧来积分，而两点之间实际走的是大圆。做区域统计时这个误差在
 * 千分位以内，若要严格的大圆多边形面积需要另换算法。
 *
 * 输入会先解绕，因此跨 180° 经线的多边形不会算出"整个地球"。
 * 环的绕向无关（结果取绝对值）。
 */
export function sphericalRingAreaMeters2(ring: GeoRing): number {
  const normalized = normalizeRing(ring)
  if (normalized.length < 3) return 0
  const unwrapped = unwrapRing(normalized)

  let sum = 0
  for (let i = 0; i < unwrapped.length; i += 1) {
    const current = unwrapped[i]!
    const next = unwrapped[(i + 1) % unwrapped.length]!
    const lonA = current[0] * DEGREES_TO_RADIANS
    const lonB = next[0] * DEGREES_TO_RADIANS
    const latA = current[1] * DEGREES_TO_RADIANS
    const latB = next[1] * DEGREES_TO_RADIANS
    sum += (lonB - lonA) * (2 + Math.sin(latA) + Math.sin(latB))
  }
  return Math.abs((sum * EARTH_RADIUS_METERS * EARTH_RADIUS_METERS) / 2)
}

/** 周长（米）。环按隐式闭合处理，最后一段回到起点。 */
export function ringPerimeterMeters(ring: GeoRing): number {
  const normalized = normalizeRing(ring)
  if (normalized.length < 2) return 0
  const unwrapped = unwrapRing(normalized)
  let total = 0
  for (let i = 0; i < unwrapped.length; i += 1) {
    total += haversineMeters(unwrapped[i]!, unwrapped[(i + 1) % unwrapped.length]!)
  }
  return total
}

/** 折线长度（米）。不闭合。 */
export function lineLengthMeters(coordinates: GeoPosition[]): number {
  if (!Array.isArray(coordinates) || coordinates.length < 2) return 0
  const unwrapped = unwrapRing(coordinates)
  let total = 0
  for (let i = 0; i < unwrapped.length - 1; i += 1) {
    total += haversineMeters(unwrapped[i]!, unwrapped[i + 1]!)
  }
  return total
}

/**
 * 几何的面积（平方米）。
 *
 * - `Polygon` / `MultiPolygon`：外环面积减去内环（洞）面积，逐面累加。
 * - 其他类型按 0 处理 —— 线和点的"面积"没有意义，调用方应改用长度。
 */
export function geometryAreaMeters2(geometry: GeometryLike | null | undefined): number {
  if (!geometry) return 0
  const { type, coordinates } = geometry
  if (type === 'Polygon') return polygonAreaMeters2(coordinates)
  if (type === 'MultiPolygon') {
    if (!Array.isArray(coordinates)) return 0
    return coordinates.reduce(
      (total, polygon) => total + polygonAreaMeters2(polygon),
      0,
    )
  }
  if (type === 'GeometryCollection' && Array.isArray(geometry.geometries)) {
    return geometry.geometries.reduce(
      (total, child) => total + geometryAreaMeters2(child as GeometryLike),
      0,
    )
  }
  return 0
}

/**
 * 几何的长度（米）。
 *
 * - `LineString` / `MultiLineString`：折线长度累加。
 * - `Polygon` / `MultiPolygon`：周长，**只算外环**（洞的周长不计，避免把
 *   "周长"与"边界总长"两个口径混在一起）。
 * - 点类几何按 0 处理。
 */
export function geometryLengthMeters(geometry: GeometryLike | null | undefined): number {
  if (!geometry) return 0
  const { type, coordinates } = geometry
  switch (type) {
    case 'LineString':
      return Array.isArray(coordinates) ? lineLengthMeters(coordinates as GeoPosition[]) : 0
    case 'MultiLineString':
      if (!Array.isArray(coordinates)) return 0
      return coordinates.reduce(
        (total, line) => total + lineLengthMeters(line as GeoPosition[]),
        0,
      )
    case 'Polygon':
      return Array.isArray(coordinates) && coordinates.length > 0
        ? ringPerimeterMeters(coordinates[0] as GeoRing)
        : 0
    case 'MultiPolygon':
      if (!Array.isArray(coordinates)) return 0
      return coordinates.reduce(
        (total, polygon) => total
          + (Array.isArray(polygon) && polygon.length > 0
            ? ringPerimeterMeters(polygon[0] as GeoRing)
            : 0),
        0,
      )
    case 'GeometryCollection':
      if (!Array.isArray(geometry.geometries)) return 0
      return geometry.geometries.reduce(
        (total, child) => total + geometryLengthMeters(child as GeometryLike),
        0,
      )
    default:
      return 0
  }
}

// ========== 点到几何的距离 ==========

/** 点到线段的最近距离（米），已按端点截断。 */
export function pointToSegmentMeters(
  point: GeoPosition,
  start: GeoPosition,
  end: GeoPosition,
): number {
  const localStart = toLocalMeters(start, point)
  const localEnd = toLocalMeters(end, point)
  const dx = localEnd[0] - localStart[0]
  const dy = localEnd[1] - localStart[1]
  const lengthSquared = dx * dx + dy * dy
  // 点在局部平面里的坐标是 (0, 0)。
  const rawT = lengthSquared === 0
    ? 0
    : -(localStart[0] * dx + localStart[1] * dy) / lengthSquared
  const t = Math.min(1, Math.max(0, rawT))
  const closest = fromLocalMeters(
    [localStart[0] + t * dx, localStart[1] + t * dy],
    point,
  )
  return haversineMeters(point, closest)
}

/**
 * 点到环的最近距离（米）。
 *
 * 注意这是**到环边界的距离**，不是"点在环内就返回 0"。环内的点同样有
 * 到边界的距离，这个语义对"离边界多远"的查询才有意义。
 */
export function pointToRingMeters(point: GeoPosition, ring: GeoRing): number {
  const normalized = normalizeRing(ring)
  if (normalized.length === 0) return Number.POSITIVE_INFINITY
  if (normalized.length === 1) return haversineMeters(point, normalized[0]!)
  const unwrapped = unwrapRing(normalized)
  let best = Number.POSITIVE_INFINITY
  for (let i = 0; i < unwrapped.length; i += 1) {
    const distance = pointToSegmentMeters(
      point,
      unwrapped[i]!,
      unwrapped[(i + 1) % unwrapped.length]!,
    )
    if (distance < best) best = distance
  }
  return best
}

/**
 * 环到环的最近距离（米）。两环相交时返回 0。
 *
 * 只在"顶点到对边"这一组上取最小 —— 相交的情形已由 `ringsIntersect` 短路，
 * 剩余情形下的最近点必定落在某个顶点到某条边的垂足上。
 */
export function ringToRingMeters(first: GeoRing, second: GeoRing): number {
  const a = normalizeRing(first)
  const b = normalizeRing(second)
  if (a.length === 0 || b.length === 0) return Number.POSITIVE_INFINITY
  if (ringsIntersect(a, b)) return 0
  let best = Number.POSITIVE_INFINITY
  for (const point of a) {
    const distance = pointToRingMeters(point, b)
    if (distance < best) best = distance
  }
  for (const point of b) {
    const distance = pointToRingMeters(point, a)
    if (distance < best) best = distance
  }
  return best
}

/** 任意几何到环的最近距离（米）。 */
export function geometryToRingMeters(
  geometry: GeometryLike | null | undefined,
  ring: GeoRing,
): number {
  if (!geometry) return Number.POSITIVE_INFINITY
  let best = Number.POSITIVE_INFINITY
  const visitPosition = (position: GeoPosition) => {
    const distance = pointToRingMeters(position, ring)
    if (distance < best) best = distance
  }

  switch (geometry.type) {
    case 'Point':
      visitPosition(geometry.coordinates as GeoPosition)
      break
    case 'MultiPoint':
    case 'LineString':
      for (const position of (geometry.coordinates ?? []) as GeoPosition[]) {
        visitPosition(position)
      }
      break
    case 'MultiLineString':
    case 'Polygon':
      for (const part of (geometry.coordinates ?? []) as GeoPosition[][]) {
        for (const position of part) visitPosition(position)
      }
      break
    case 'MultiPolygon':
      for (const polygon of (geometry.coordinates ?? []) as GeoPosition[][][]) {
        for (const part of polygon) {
          for (const position of part) visitPosition(position)
        }
      }
      break
    case 'GeometryCollection':
      for (const child of (geometry.geometries ?? []) as GeometryLike[]) {
        const distance = geometryToRingMeters(child, ring)
        if (distance < best) best = distance
      }
      break
    default:
      break
  }
  return best
}

// ========== 对外量纲 ==========

/** 面积换算成带单位的度量。 */
export function areaMetric(squareMeters: number): SpatialMetric {
  if (squareMeters >= 1e6) {
    return { value: Number((squareMeters / 1e6).toFixed(3)), unit: 'km²' }
  }
  return { value: Number(squareMeters.toFixed(1)), unit: 'm²' }
}

/** 长度换算成带单位的度量。 */
export function lengthMetric(meters: number): SpatialMetric {
  if (meters >= 1000) {
    return { value: Number((meters / 1000).toFixed(3)), unit: 'km' }
  }
  return { value: Number(meters.toFixed(1)), unit: 'm' }
}

// ========== 内部工具 ==========

function polygonAreaMeters2(coordinates: unknown): number {
  if (!Array.isArray(coordinates) || coordinates.length === 0) return 0
  const outer = sphericalRingAreaMeters2(coordinates[0] as GeoRing)
  let holes = 0
  for (let i = 1; i < coordinates.length; i += 1) {
    holes += sphericalRingAreaMeters2(coordinates[i] as GeoRing)
  }
  return Math.max(0, outer - holes)
}

/**
 * 以 `origin` 为中心做局部等距投影，单位是米。
 *
 * 这套近似只在"以 origin 为邻域"的尺度上成立（经度方向按 origin 纬度的
 * cos 缩放），用于点对线段的投影足够；跨大洲的度量请直接用 `haversineMeters`。
 */
function toLocalMeters(position: GeoPosition, origin: GeoPosition): [number, number] {
  const cosLatitude = Math.cos(origin[1] * DEGREES_TO_RADIANS)
  const metersPerDegreeLon = EARTH_RADIUS_METERS * DEGREES_TO_RADIANS * cosLatitude
  const metersPerDegreeLat = EARTH_RADIUS_METERS * DEGREES_TO_RADIANS
  return [
    (position[0] - origin[0]) * metersPerDegreeLon,
    (position[1] - origin[1]) * metersPerDegreeLat,
  ]
}

function fromLocalMeters(local: [number, number], origin: GeoPosition): GeoPosition {
  const cosLatitude = Math.cos(origin[1] * DEGREES_TO_RADIANS)
  const metersPerDegreeLon = EARTH_RADIUS_METERS * DEGREES_TO_RADIANS * cosLatitude
  const metersPerDegreeLat = EARTH_RADIUS_METERS * DEGREES_TO_RADIANS
  return [
    origin[0] + (metersPerDegreeLon === 0 ? 0 : local[0] / metersPerDegreeLon),
    origin[1] + local[1] / metersPerDegreeLat,
  ]
}
