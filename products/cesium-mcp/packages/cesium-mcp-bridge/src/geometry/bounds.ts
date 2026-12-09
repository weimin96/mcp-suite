/**
 * 包围盒计算与跨 180° 经线（antimeridian）处理。
 *
 * 跨经线是这套内核里最容易写错的一处：一条从 170°E 走到 170°W 的折线，
 * 朴素的 min/max 会得出"横跨整个地球"的包围盒，随后的相交判定、面积计算、
 * 视野适配全部跟着错。这里的做法是先把经度**解绕**（unwrap）到连续坐标轴上
 * 做几何计算，只在对外输出 `GeoBounds` 时再折回 [-180, 180)，并用
 * `west > east` 表示"这个盒子跨经线"。
 */
import {
  GEOMETRY_EPSILON,
  type GeoBounds,
  type GeoPosition,
  type GeoRing,
  type GeometryLike,
} from './types'

// ========== 经度归一化 ==========

/** 把任意经度折回 [-180, 180)。 */
export function wrapLongitude(longitude: number): number {
  let value = ((longitude + 180) % 360 + 360) % 360 - 180
  if (value === 180) value = -180
  return value
}

/**
 * 解绕一个环：让相邻顶点的经度差不出现 ±180 以上的跳变。
 *
 * 输入 `[170, -170]` 会被解绕成 `[170, 190]`，这样后续的距离、面积、
 * 点在环内判定都在一张连续的平面上进行，不会把短边误判成长边。
 */
export function unwrapRing(ring: GeoRing): GeoRing {
  if (ring.length === 0) return []
  const first = ring[0]!
  const out: GeoRing = [[first[0], first[1]]]
  let offset = 0
  for (let i = 1; i < ring.length; i += 1) {
    const point = ring[i]!
    let longitude = point[0] + offset
    const delta = longitude - out[i - 1]![0]
    if (delta > 180) {
      offset -= 360
      longitude -= 360
    } else if (delta < -180) {
      offset += 360
      longitude += 360
    }
    out.push([longitude, point[1]])
  }
  return out
}

/** 把一个点平移到与参考经度最接近的一支，保证与解绕后的环处在同一张平面上。 */
export function alignPointToFrame(
  point: GeoPosition,
  referenceLongitude: number,
): GeoPosition {
  let longitude = point[0]
  while (longitude - referenceLongitude > 180) longitude -= 360
  while (longitude - referenceLongitude < -180) longitude += 360
  return [longitude, point[1]]
}

/**
 * 把两个环搬到同一张连续平面上。
 *
 * 只解绕各自的经度是不够的：A 环解绕后落在 170..190，B 环解绕后落在
 * -10..10，两者只是"相差一个整数圈"，直接做相交判定会漏判。这里以 A 的
 * 起始经度为基准把 B 整体平移过去。
 */
export function toCommonFrame(first: GeoRing, second: GeoRing): [GeoRing, GeoRing] {
  const a = unwrapRing(first)
  const b = unwrapRing(second)
  if (a.length === 0 || b.length === 0) return [a, b]
  const shift = alignPointToFrame(b[0]!, a[0]![0])[0] - b[0]![0]
  const shifted: GeoRing = shift === 0
    ? b
    : b.map(([longitude, latitude]): GeoPosition => [longitude + shift, latitude])
  return [a, shifted]
}

// ========== 环与几何的包围盒 ==========

export interface RingBoundsResult {
  bounds: GeoBounds
  /** 该环是否跨越 180° 经线（此时 `bounds.west > bounds.east`）。 */
  crossesAntimeridian: boolean
}

/** 计算一个环的包围盒（跨经线安全）。 */
export function ringBounds(ring: GeoRing): RingBoundsResult | null {
  const normalized = normalizeRing(ring)
  if (normalized.length === 0) return null
  const unwrapped = unwrapRing(normalized)

  let minLon = Infinity
  let maxLon = -Infinity
  let minLat = Infinity
  let maxLat = -Infinity
  for (const [longitude, latitude] of unwrapped) {
    if (longitude < minLon) minLon = longitude
    if (longitude > maxLon) maxLon = longitude
    if (latitude < minLat) minLat = latitude
    if (latitude > maxLat) maxLat = latitude
  }

  const crossesAntimeridian = minLon < -180 || maxLon > 180
  return {
    bounds: {
      west: crossesAntimeridian ? wrapLongitude(minLon) : minLon,
      east: crossesAntimeridian ? wrapLongitude(maxLon) : maxLon,
      south: minLat,
      north: maxLat,
    },
    crossesAntimeridian,
  }
}

/** 归一化一个环：丢弃非法点、去掉显式重复的闭合点。 */
export function normalizeRing(ring: GeoRing | undefined | null): GeoRing {
  if (!Array.isArray(ring)) return []
  const valid = ring.filter(
    (point): point is GeoPosition =>
      Array.isArray(point)
      && point.length >= 2
      && Number.isFinite(point[0])
      && Number.isFinite(point[1]),
  )
  if (valid.length >= 2) {
    const first = valid[0]!
    const last = valid[valid.length - 1]!
    if (first[0] === last[0] && first[1] === last[1]) valid.pop()
  }
  return valid
}

/** 遍历一个几何的所有坐标点。用于包围盒与距离计算。 */
export function forEachPosition(
  geometry: GeometryLike | null | undefined,
  visit: (position: GeoPosition) => void,
): void {
  if (!geometry) return
  const type = geometry.type
  const coordinates = geometry.coordinates
  switch (type) {
    case 'Point':
      if (isPosition(coordinates)) visit(coordinates)
      return
    case 'MultiPoint':
      if (isPositionArray(coordinates)) coordinates.forEach(visit)
      return
    case 'LineString':
      if (isPositionArray(coordinates)) coordinates.forEach(visit)
      return
    case 'MultiLineString':
      if (isArrayOfPositionArray(coordinates)) {
        for (const line of coordinates) line.forEach(visit)
      }
      return
    case 'Polygon':
      if (isArrayOfPositionArray(coordinates)) {
        for (const ring of coordinates) ring.forEach(visit)
      }
      return
    case 'MultiPolygon':
      if (Array.isArray(coordinates)) {
        for (const polygon of coordinates) {
          if (!isArrayOfPositionArray(polygon)) continue
          for (const ring of polygon) ring.forEach(visit)
        }
      }
      return
    case 'GeometryCollection':
      if (Array.isArray(geometry.geometries)) {
        for (const child of geometry.geometries) {
          forEachPosition(child as GeometryLike, visit)
        }
      }
      return
    default:
      return
  }
}

/**
 * 几何的包围盒（跨经线安全）。
 *
 * 有向几何（线、面）与无序点集要分开处理：线、面要**按顶点顺序**解绕
 * （`unwrapRing`），这尊重了实际走向，一个合法覆盖 200° 经度的大多边形
 * 仍会被如实报告；点集没有顺序可依，只能按"最小经度跨度"取景。
 * 两者混用会把大几何错误地"缩"成小盒子。
 */
export function geometryBounds(
  geometry: GeometryLike | null | undefined,
): GeoBounds | null {
  const ordered: GeoRing[] = []
  const loose: GeoPosition[] = []
  collectBoundsParts(geometry, ordered, loose)

  let result: GeoBounds | null = null
  for (const part of ordered) {
    const info = ringBounds(part)
    if (!info) continue
    result = result ? mergeBounds(result, info.bounds) : info.bounds
  }
  if (loose.length > 0) {
    const info = spanBounds(loose)
    if (info) result = result ? mergeBounds(result, info) : info
  }
  return result
}

export function featureCollectionBounds(
  collection: { features?: unknown } | null | undefined,
): GeoBounds | null {
  if (!collection || !Array.isArray(collection.features)) return null
  let result: GeoBounds | null = null
  for (const feature of collection.features) {
    const geometry = (feature as { geometry?: GeometryLike } | null)?.geometry
    const bounds = geometryBounds(geometry)
    if (!bounds) continue
    result = result ? mergeBounds(result, bounds) : bounds
  }
  return result
}

/**
 * 两个包围盒的并集。
 *
 * 经度按 360° 圆求**最小覆盖弧**，而不是简单取首尾：合并 `{0..0}` 与
 * `{4..4}` 这类普通小盒子时，朴素区间拼接会得出 `west=4, east=0` 的反向
 * 盒子；而 `{170..-170}` 与 `{10..20}` 这类分处两侧的并集，用"首尾区间"
 * 拼出的盒子甚至包不住原来的数据。
 */
export function mergeBounds(a: GeoBounds, b: GeoBounds): GeoBounds {
  const south = Math.min(a.south, b.south)
  const north = Math.max(a.north, b.north)
  const arc = minimumCoveringArc([...lonIntervals(a), ...lonIntervals(b)])
  return { west: arc.west, east: arc.east, south, north }
}

/**
 * 在 360° 圆上求覆盖一组经度区间的最短弧。
 *
 * 做法是把区间统一到 [0, 360) 后合并，再找出最大的空隙 —— 覆盖弧就是
 * "除最大空隙之外的整圈"，也就是包含全部数据的最短弧。这样得到的盒子既
 * 不会反向，也不会包不住数据。
 */
function minimumCoveringArc(intervals: [number, number][]): { west: number; east: number } {
  // 整圈：任何宽度达到 360° 的输入都直接短路，避免落在归一化的奇点上。
  if (intervals.some(([start, end]) => end - start >= 360 - GEOMETRY_EPSILON)) {
    return { west: -180, east: 180 }
  }

  const split: [number, number][] = []
  for (const [start, end] of intervals) {
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue
    const circleStart = toCircle(start)
    const circleEnd = toCircle(end)
    if (circleEnd >= circleStart) {
      split.push([circleStart, circleEnd])
    } else {
      // 跨过 0° 的区间在圆上拆成两段
      split.push([circleStart, 360])
      split.push([0, circleEnd])
    }
  }
  if (split.length === 0) return { west: -180, east: 180 }

  const merged = mergeIntervals(split)
  if (merged.length === 1 && merged[0]![1] - merged[0]![0] >= 360 - GEOMETRY_EPSILON) {
    return { west: -180, east: 180 }
  }

  let largestGap = -Infinity
  let gapEnd = 0
  for (let i = 0; i < merged.length; i += 1) {
    const current = merged[i]!
    const next = merged[(i + 1) % merged.length]!
    const nextStart = i === merged.length - 1 ? next[0] + 360 : next[0]
    const gap = nextStart - current[1]
    if (gap > largestGap) {
      largestGap = gap
      gapEnd = nextStart
    }
  }

  const arcStart = toCircle(gapEnd)
  const arcEnd = arcStart + (360 - largestGap)
  return { west: wrapLongitude(arcStart), east: wrapLongitude(arcEnd) }
}

/** 把经度映射到 [0, 360)。 */
function toCircle(longitude: number): number {
  return ((longitude % 360) + 360) % 360
}

// ========== 包围盒关系 ==========

/** 把包围盒拆成经度区间。跨经线时为两个不连续区间。 */
export function lonIntervals(bounds: GeoBounds): [number, number][] {
  if (bounds.west <= bounds.east) return [[bounds.west, bounds.east]]
  return [[bounds.west, 180], [-180, bounds.east]]
}

export function mergeIntervals(list: [number, number][]): [number, number][] {
  const sorted = [...list].sort((a, b) => a[0] - b[0])
  const out: [number, number][] = []
  for (const segment of sorted) {
    const last = out[out.length - 1]
    if (last && segment[0] <= last[1] + GEOMETRY_EPSILON) {
      last[1] = Math.max(last[1], segment[1])
    } else {
      out.push([segment[0], segment[1]])
    }
  }
  return out
}

/** 两个包围盒是否相交（经度按区间合并处理，跨经线不会误判）。 */
export function boundsIntersect(a: GeoBounds, b: GeoBounds): boolean {
  if (a.north < b.south || a.south > b.north) return false
  for (const [aWest, aEast] of lonIntervals(a)) {
    for (const [bWest, bEast] of lonIntervals(b)) {
      if (aWest <= bEast && bWest <= aEast) return true
    }
  }
  return false
}

/** `inner` 是否完全落在 `outer` 内。 */
export function boundsContains(outer: GeoBounds, inner: GeoBounds): boolean {
  if (inner.south < outer.south - GEOMETRY_EPSILON) return false
  if (inner.north > outer.north + GEOMETRY_EPSILON) return false
  const outerMerged = mergeIntervals(lonIntervals(outer))
  for (const [innerWest, innerEast] of lonIntervals(inner)) {
    const covered = outerMerged.some(
      ([west, east]) =>
        innerWest >= west - GEOMETRY_EPSILON && innerEast <= east + GEOMETRY_EPSILON,
    )
    if (!covered) return false
  }
  return true
}

/** 包围盒中心点。跨经线时先解绕求经度均值再折回，避免得到 0° 这样的假中心。 */
export function boundsCenter(bounds: GeoBounds): GeoPosition {
  const unwrapped = unwrapRing(boundsToRing(bounds))
  const sumLongitude = unwrapped.reduce((total, [longitude]) => total + longitude, 0)
  const meanLongitude = unwrapped.length > 0 ? sumLongitude / unwrapped.length : bounds.west
  return [wrapLongitude(meanLongitude), (bounds.south + bounds.north) / 2]
}

/**
 * 把包围盒转成环。
 *
 * 跨经线的盒子（`west > east`）会向东越过 180°，例如 `{west: 170, east: -170}`
 * 变成 `[170, ...] → [190, ...]`，这样环本身是"短边"而不是绕地球一圈。
 */
export function boundsToRing(bounds: GeoBounds): GeoRing {
  const { west, south, east, north } = bounds
  const eastLongitude = west <= east ? east : east + 360
  return [
    [west, south],
    [eastLongitude, south],
    [eastLongitude, north],
    [west, north],
  ]
}

// ========== 内部工具 ==========

/** 不跨经线的朴素包围盒（用于已知经度已连续的输入）。 */
function plainBounds(positions: GeoPosition[]): GeoBounds | null {
  if (positions.length === 0) return null
  let minLon = Infinity
  let maxLon = -Infinity
  let minLat = Infinity
  let maxLat = -Infinity
  for (const [longitude, latitude] of positions) {
    if (longitude < minLon) minLon = longitude
    if (longitude > maxLon) maxLon = longitude
    if (latitude < minLat) minLat = latitude
    if (latitude > maxLat) maxLat = latitude
  }
  return { west: minLon, south: minLat, east: maxLon, north: maxLat }
}

/**
 * 把一个几何拆成"有向顶点序列"与"无序点"两部分，供包围盒计算选择正确的取景策略。
 */
function collectBoundsParts(
  geometry: GeometryLike | null | undefined,
  ordered: GeoRing[],
  loose: GeoPosition[],
): void {
  if (!geometry) return
  const coordinates = geometry.coordinates
  switch (geometry.type) {
    case 'Point':
      if (isPosition(coordinates)) loose.push(coordinates)
      return
    case 'MultiPoint':
      if (isPositionArray(coordinates)) loose.push(...coordinates)
      return
    case 'LineString':
      if (isPositionArray(coordinates)) ordered.push(coordinates)
      return
    case 'MultiLineString':
      if (isArrayOfPositionArray(coordinates)) ordered.push(...coordinates)
      return
    case 'Polygon':
      if (isArrayOfPositionArray(coordinates)) ordered.push(...coordinates)
      return
    case 'MultiPolygon':
      if (Array.isArray(coordinates)) {
        for (const polygon of coordinates) {
          if (isArrayOfPositionArray(polygon)) ordered.push(...polygon)
        }
      }
      return
    case 'GeometryCollection':
      if (Array.isArray(geometry.geometries)) {
        for (const child of geometry.geometries) {
          collectBoundsParts(child as GeometryLike, ordered, loose)
        }
      }
      return
    default:
      return
  }
}

/**
 * 无序点集的包围盒：取经度跨度最小的那个取景，并把结果折回 [-180, 180)。
 *
 * 对跨经线的两点线段 `[170, 0] → [-170, 0]`，朴素 min/max 会得到 340° 宽的
 * 盒子；这里得到 20° 宽、`west > east` 的跨经线盒子。
 */
function spanBounds(positions: GeoPosition[]): GeoBounds | null {
  if (positions.length === 0) return null
  let best: GeoPosition[] | null = null
  let bestWidth = Infinity
  for (const anchor of positions) {
    // 以 anchor 为基准，把其余点按"相对 anchor 的最短经度差"平移到连续坐标轴上。
    const shifted: GeoPosition[] = positions.map((position) => {
      const relative = wrapLongitude(position[0] - anchor[0])
      return [anchor[0] + relative, position[1]] as GeoPosition
    })
    let minLon = Infinity
    let maxLon = -Infinity
    for (const [longitude] of shifted) {
      if (longitude < minLon) minLon = longitude
      if (longitude > maxLon) maxLon = longitude
    }
    const width = maxLon - minLon
    if (width < bestWidth) {
      bestWidth = width
      best = shifted
    }
  }
  const raw = plainBounds(best ?? positions)
  if (!raw) return null
  if (raw.west >= -180 && raw.east <= 180) return raw
  return {
    west: wrapLongitude(raw.west),
    east: wrapLongitude(raw.east),
    south: raw.south,
    north: raw.north,
  }
}

function isPosition(value: unknown): value is GeoPosition {
  return Array.isArray(value)
    && value.length >= 2
    && Number.isFinite(value[0])
    && Number.isFinite(value[1])
}

function isPositionArray(value: unknown): value is GeoPosition[] {
  return Array.isArray(value) && value.every(isPosition)
}

function isArrayOfPositionArray(value: unknown): value is GeoPosition[][] {
  return Array.isArray(value) && value.every(isPositionArray)
}
