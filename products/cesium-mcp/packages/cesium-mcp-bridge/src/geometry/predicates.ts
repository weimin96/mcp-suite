/**
 * 拓扑判定内核：点在环内、线段相交、线穿面、面叠面，以及它们的组合。
 *
 * 这一层要修正的正是"只判断顶点是否落在选区内"这种做法的一个已知漏判：
 * **一条线穿过选区的两个边、但没有任何顶点落在选区内**，前者会漏掉，后者
 * 必须命中。因此这里的线×面、面×面判定都由两部分组成 —— 顶点包含判定
 * **加上** 边与边的相交判定，两者取或。
 *
 * 所有函数都是纯函数，且刻意不处理渲染、不依赖 Cesium。
 */
import {
  alignPointToFrame,
  forEachPosition,
  normalizeRing,
  toCommonFrame,
  unwrapRing,
} from './bounds'
import {
  GEOMETRY_EPSILON,
  type GeoPosition,
  type GeoRing,
  type GeometryLike,
  type SpatialPredicate,
} from './types'

/** 边的表示：`[起点, 终点]`。 */
export type Edge = [GeoPosition, GeoPosition]

// ========== 基础谓词 ==========

/**
 * 有向面积符号（叉积）。
 *
 * `> 0` 表示 o→p1→p2 逆时针，`< 0` 表示顺时针，`0` 表示共线。
 */
export function cross(o: GeoPosition, p1: GeoPosition, p2: GeoPosition): number {
  return (p1[0] - o[0]) * (p2[1] - o[1]) - (p1[1] - o[1]) * (p2[0] - o[0])
}

function isZero(value: number): boolean {
  return Math.abs(value) <= GEOMETRY_EPSILON
}

/**
 * 点是否落在线段上（含端点、含退化线段）。
 *
 * 先要求三点共线，再用包围盒把点限制在线段的跨度内。退化线段（起止同点）
 * 此时退化为"点与端点重合"判定，这是刻意的 —— 用户手绘时连点两下很常见。
 */
export function pointOnSegment(
  point: GeoPosition,
  start: GeoPosition,
  end: GeoPosition,
): boolean {
  if (!isZero(cross(start, end, point))) return false
  return (
    point[0] >= Math.min(start[0], end[0]) - GEOMETRY_EPSILON
    && point[0] <= Math.max(start[0], end[0]) + GEOMETRY_EPSILON
    && point[1] >= Math.min(start[1], end[1]) - GEOMETRY_EPSILON
    && point[1] <= Math.max(start[1], end[1]) + GEOMETRY_EPSILON
  )
}

/**
 * 两线段是否相交（含共线重叠、端点相接、退化线段）。
 *
 * 先用四次叉积判"真交叉"，再用共线分支覆盖"端点落在对方线段上"的情形。
 */
export function segmentsIntersect(
  a1: GeoPosition,
  a2: GeoPosition,
  b1: GeoPosition,
  b2: GeoPosition,
): boolean {
  const d1 = cross(b1, b2, a1)
  const d2 = cross(b1, b2, a2)
  const d3 = cross(a1, a2, b1)
  const d4 = cross(a1, a2, b2)

  if (
    ((d1 > GEOMETRY_EPSILON && d2 < -GEOMETRY_EPSILON)
      || (d1 < -GEOMETRY_EPSILON && d2 > GEOMETRY_EPSILON))
    && ((d3 > GEOMETRY_EPSILON && d4 < -GEOMETRY_EPSILON)
      || (d3 < -GEOMETRY_EPSILON && d4 > GEOMETRY_EPSILON))
  ) {
    return true
  }

  if (isZero(d1) && pointOnSegment(a1, b1, b2)) return true
  if (isZero(d2) && pointOnSegment(a2, b1, b2)) return true
  if (isZero(d3) && pointOnSegment(b1, a1, a2)) return true
  if (isZero(d4) && pointOnSegment(b2, a1, a2)) return true
  return false
}

/**
 * 两线段是否**真交叉**：两条线段的内点互相穿过。
 *
 * 端点相接、共线重叠都返回 false。用于"要素是否完全落在选区内"这类判定 ——
 * 只有真正穿出边界才算越界，顶点擦着边界不算。
 */
export function segmentsProperlyIntersect(
  a1: GeoPosition,
  a2: GeoPosition,
  b1: GeoPosition,
  b2: GeoPosition,
): boolean {
  const d1 = cross(b1, b2, a1)
  const d2 = cross(b1, b2, a2)
  const d3 = cross(a1, a2, b1)
  const d4 = cross(a1, a2, b2)
  return (
    ((d1 > GEOMETRY_EPSILON && d2 < -GEOMETRY_EPSILON)
      || (d1 < -GEOMETRY_EPSILON && d2 > GEOMETRY_EPSILON))
    && ((d3 > GEOMETRY_EPSILON && d4 < -GEOMETRY_EPSILON)
      || (d3 < -GEOMETRY_EPSILON && d4 > GEOMETRY_EPSILON))
  )
}

// ========== 顶点列表的边 ==========

/**
 * 顶点列表的边集合。
 *
 * `closed` 为 true 时补上首尾闭合边（多边形、环用）；为 false 时是普通折线。
 */
export function edgesOf(vertices: GeoPosition[], closed: boolean): Edge[] {
  const edges: Edge[] = []
  if (vertices.length === 0) return edges
  if (vertices.length === 1) {
    return closed ? [[vertices[0]!, vertices[0]!]] : edges
  }
  for (let i = 0; i < vertices.length - 1; i += 1) {
    edges.push([vertices[i]!, vertices[i + 1]!])
  }
  if (closed) edges.push([vertices[vertices.length - 1]!, vertices[0]!])
  return edges
}

export function ringEdges(ring: GeoRing): Edge[] {
  return edgesOf(normalizeRing(ring), true)
}

// ========== 点在环内 ==========

/**
 * 点是否落在环内（射线法）。**落在环边上视为在内**。
 *
 * 边界算在内是刻意的：用户框选的边正好压住一个点要素时，用户的意图显然是
 * "选中它"，判成未命中会让人莫名其妙。
 */
export function pointInRing(point: GeoPosition, ring: GeoRing): boolean {
  const normalized = normalizeRing(ring)
  if (normalized.length < 3) return false
  const unwrapped = unwrapRing(normalized)
  const aligned = alignPointToFrame(point, unwrapped[0]![0])
  return pointInRingUnwrapped(aligned, unwrapped, true)
}

/** 点是否**严格**落在环内部（落在环边上返回 false）。用于挖洞判定。 */
export function pointInRingInterior(point: GeoPosition, ring: GeoRing): boolean {
  const normalized = normalizeRing(ring)
  if (normalized.length < 3) return false
  const unwrapped = unwrapRing(normalized)
  const aligned = alignPointToFrame(point, unwrapped[0]![0])
  return pointInRingUnwrapped(aligned, unwrapped, false)
}

/**
 * 点是否落在多边形内。第一个环是外环，其余是洞。
 *
 * 边界口径与外环保持一致 —— **落在任何环的边上都算在内**：洞的边界同样是
 * 多边形的边界，一个正好压在多边形内边界上的要素被选中，符合直觉。只有
 * **严格落在洞内部**的点才被排除。
 */
export function pointInPolygon(point: GeoPosition, rings: GeoRing[]): boolean {
  if (!Array.isArray(rings) || rings.length === 0) return false
  if (!pointInRing(point, rings[0]!)) return false
  for (let i = 1; i < rings.length; i += 1) {
    if (pointInRingInterior(point, rings[i]!)) return false
  }
  return true
}

/**
 * 射线法的主体。调用方必须保证 `point` 与 `ring` 已在同一张连续经度平面上
 * （即先过 `unwrapRing` / `alignPointToFrame`）。
 */
function pointInRingUnwrapped(
  point: GeoPosition,
  ring: GeoRing,
  boundaryCountsAsInside: boolean,
): boolean {
  let inside = false
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    const current = ring[i]!
    const previous = ring[j]!
    if (pointOnSegment(point, previous, current)) return boundaryCountsAsInside
    const straddles = (current[1] > point[1]) !== (previous[1] > point[1])
    if (!straddles) continue
    const intersectLongitude = ((previous[0] - current[0]) * (point[1] - current[1]))
      / (previous[1] - current[1])
      + current[0]
    if (point[0] < intersectLongitude) inside = !inside
  }
  return inside
}

// ========== 环 × 环 ==========

/**
 * 两个环是否相交（任一相交即命中）。
 *
 * 同时检查"顶点落在对方内部"（覆盖包含关系）与"边与边相交"（覆盖线穿面 ——
 * 这正是只查顶点会漏掉的情形）。
 */
export function ringsIntersect(first: GeoRing, second: GeoRing): boolean {
  const [a, b] = toCommonFrame(normalizeRing(first), normalizeRing(second))
  if (a.length === 0 || b.length === 0) return false

  // 顶点包含判定覆盖"一个环整体落在另一个环内部"以及退化环（1~2 个顶点，
  // 当作点/线段处理）的情形。
  if (a.length >= 3 && a.some(position => pointInRingUnwrapped(position, b, true))) {
    return true
  }
  if (b.length >= 3 && b.some(position => pointInRingUnwrapped(position, a, true))) {
    return true
  }

  // 边相交判定覆盖"两个环互相穿过、但彼此的顶点都不在对方内部"的情形。
  return polylinesIntersect(a, b, true, true)
}

/** 顶点列表是否有重合的边（网格加速前的朴素 O(n·m)，选区规模足够）。 */
export function polylinesIntersect(
  first: GeoPosition[],
  second: GeoPosition[],
  firstClosed: boolean,
  secondClosed: boolean,
): boolean {
  const firstEdges = edgesOf(first, firstClosed)
  const secondEdges = edgesOf(second, secondClosed)
  for (const [a1, a2] of firstEdges) {
    for (const [b1, b2] of secondEdges) {
      if (segmentsIntersect(a1, a2, b1, b2)) return true
    }
  }
  return false
}

/**
 * 多边形（含洞）是否与环相交。
 *
 * 洞要单独处理：当整个环都落在某一个洞里时，虽然外环几何上"包住"了它，
 * 但实体区域其实没被触碰，判为不相交。
 */
export function polygonIntersectsRing(rings: GeoRing[], ring: GeoRing): boolean {
  if (!Array.isArray(rings) || rings.length === 0) return false
  const outer = rings[0]!
  if (!ringsIntersect(outer, ring)) return false
  for (let i = 1; i < rings.length; i += 1) {
    if (ringContainsRing(rings[i]!, ring)) return false
  }
  return true
}

/** `outer` 是否完全包含 `inner`。 */
export function ringContainsRing(outer: GeoRing, inner: GeoRing): boolean {
  const [a, b] = toCommonFrame(normalizeRing(outer), normalizeRing(inner))
  if (a.length < 3 || b.length === 0) return false
  if (!b.every(position => pointInRingUnwrapped(position, a, true))) return false
  for (const [b1, b2] of edgesOf(b, true)) {
    for (const [a1, a2] of edgesOf(a, true)) {
      if (segmentsProperlyIntersect(a1, a2, b1, b2)) return false
    }
  }
  return true
}

// ========== 折线 / 几何 × 环 ==========

/**
 * 折线是否与环相交。
 *
 * 顶点在环内**或**任一线段与环的任一边相交 —— 后者是"线穿过多边形但不含
 * 顶点"这种情形的唯一捕获途径。
 */
export function lineIntersectsRing(line: GeoPosition[], ring: GeoRing): boolean {
  const [l, r] = toCommonFrame(line, normalizeRing(ring))
  if (l.length === 0 || r.length < 3) return false
  if (l.some(position => pointInRingUnwrapped(position, r, true))) return true
  return polylinesIntersect(l, r, false, true)
}

/** 任意几何是否与环相交。 */
export function geometryIntersectsRing(
  geometry: GeometryLike | null | undefined,
  ring: GeoRing,
): boolean {
  if (!geometry) return false
  const normalized = normalizeRing(ring)
  if (normalized.length === 0) return false
  const coordinates = geometry.coordinates

  switch (geometry.type) {
    case 'Point':
      return pointInRing(coordinates as GeoPosition, normalized)
    case 'MultiPoint':
      return asPositionArray(coordinates).some(position => pointInRing(position, normalized))
    case 'LineString':
      return lineIntersectsRing(asPositionArray(coordinates), normalized)
    case 'MultiLineString':
      return asPosition2Array(coordinates)
        .some(line => lineIntersectsRing(line, normalized))
    case 'Polygon':
      return polygonIntersectsRing(asPosition2Array(coordinates), normalized)
    case 'MultiPolygon':
      return asPosition3Array(coordinates)
        .some(polygon => polygonIntersectsRing(polygon, normalized))
    case 'GeometryCollection':
      return asGeometryArray(geometry.geometries)
        .some(child => geometryIntersectsRing(child, normalized))
    default:
      return false
  }
}

/** 几何是否**完全**落在环内（选区包含要素）。 */
export function geometryWithinRing(
  geometry: GeometryLike | null | undefined,
  ring: GeoRing,
): boolean {
  if (!geometry) return false
  const normalized = normalizeRing(ring)
  if (normalized.length < 3) return false

  const positions: GeoPosition[] = []
  forEachPosition(geometry, position => positions.push(position))
  if (positions.length === 0) return false

  // 任何顶点越出选区边界即判否（含边界上，边界算在内）。
  if (!positions.every(position => pointInRing(position, normalized))) return false

  // 顶点全在内部仍可能"进去又出来"（凹选区），所以还要否决真交叉。
  return !geometryProperlyCrossesRing(geometry, normalized)
}

/** 几何是否完全包含环（要素包含选区）。 */
export function geometryContainsRing(
  geometry: GeometryLike | null | undefined,
  ring: GeoRing,
): boolean {
  if (!geometry || geometry.type !== 'Polygon' && geometry.type !== 'MultiPolygon') {
    return false
  }
  const normalized = normalizeRing(ring)
  if (normalized.length < 3) return false
  if (!normalized.every(position => geometryContainsPosition(geometry, position))) {
    return false
  }
  return !geometryProperlyCrossesRing(geometry, normalized)
}

// ========== 质心 ==========

/**
 * 几何的代表点。
 *
 * 只用坐标均值，不做面积加权：这里服务于"要素大致在哪个位置"的粗筛，
 * 而不是几何精算；多边形只取外环顶点，避免洞的顶点把重心带偏。
 */
export function geometryCentroid(
  geometry: GeometryLike | null | undefined,
): GeoPosition | null {
  if (!geometry) return null
  const positions: GeoPosition[] = []
  const coordinates = geometry.coordinates

  switch (geometry.type) {
    case 'Point':
      return asPosition(coordinates) ? (coordinates as GeoPosition) : null
    case 'MultiPoint':
      positions.push(...asPositionArray(coordinates))
      break
    case 'LineString':
      positions.push(...asPositionArray(coordinates))
      break
    case 'MultiLineString':
      for (const line of asPosition2Array(coordinates)) positions.push(...line)
      break
    case 'Polygon': {
      const rings = asPosition2Array(coordinates)
      if (rings.length > 0) positions.push(...rings[0]!)
      break
    }
    case 'MultiPolygon':
      for (const polygon of asPosition3Array(coordinates)) {
        if (polygon.length > 0) positions.push(...polygon[0]!)
      }
      break
    case 'GeometryCollection': {
      const centroids = asGeometryArray(geometry.geometries)
        .map(child => geometryCentroid(child))
        .filter((value): value is GeoPosition => value !== null)
      if (centroids.length === 0) return null
      positions.push(...centroids)
      break
    }
    default:
      return null
  }

  if (positions.length === 0) return null
  const unwrapped = unwrapRing(positions)
  const sumLongitude = unwrapped.reduce((total, [longitude]) => total + longitude, 0)
  const sumLatitude = unwrapped.reduce((total, [, latitude]) => total + latitude, 0)
  return [
    sumLongitude / unwrapped.length,
    sumLatitude / unwrapped.length,
  ]
}

// ========== 统一入口 ==========

/**
 * 按口径判定一个要素几何是否命中选区。
 *
 * `ring` 应当已经准备好（含缓冲扩张）。
 */
export function matchesPredicate(
  geometry: GeometryLike | null | undefined,
  ring: GeoRing,
  predicate: SpatialPredicate,
): boolean {
  if (!geometry) return false
  if (predicate === 'centroid-in') {
    const centroid = geometryCentroid(geometry)
    return centroid ? pointInRing(centroid, ring) : false
  }
  if (predicate === 'contains') return geometryWithinRing(geometry, ring)
  return geometryIntersectsRing(geometry, ring)
}

// ========== 内部工具 ==========

function geometryContainsPosition(
  geometry: GeometryLike,
  position: GeoPosition,
): boolean {
  switch (geometry.type) {
    case 'Polygon':
      return pointInPolygon(position, asPosition2Array(geometry.coordinates))
    case 'MultiPolygon':
      return asPosition3Array(geometry.coordinates)
        .some(polygon => pointInPolygon(position, polygon))
    case 'GeometryCollection':
      return asGeometryArray(geometry.geometries)
        .some(child => geometryContainsPosition(child, position))
    default:
      return false
  }
}

/** 几何的任一线段与环的任一边是否真交叉。 */
function geometryProperlyCrossesRing(
  geometry: GeometryLike,
  ring: GeoRing,
): boolean {
  // 环与线段必须在**同一张**连续经度平面上比较，否则跨经线时会整体错位。
  const unwrappedRing = unwrapRing(normalizeRing(ring))
  if (unwrappedRing.length < 3) return false
  const reference = unwrappedRing[0]![0]
  const ringEdgesList = edgesOf(unwrappedRing, true)

  let crossed = false
  forEachSegment(geometry, (start, end) => {
    if (crossed) return
    // 整条线段平移同一个偏移量，避免把一条短线段拆成横跨地球的长边。
    const offset = alignPointToFrame(start, reference)[0] - start[0]
    const alignedStart: GeoPosition = [start[0] + offset, start[1]]
    const alignedEnd: GeoPosition = [end[0] + offset, end[1]]
    for (const [ringStart, ringEnd] of ringEdgesList) {
      if (segmentsProperlyIntersect(alignedStart, alignedEnd, ringStart, ringEnd)) {
        crossed = true
        return
      }
    }
  })
  return crossed
}

/** 遍历几何的所有线段（闭合环按隐式闭合补边）。 */
function forEachSegment(
  geometry: GeometryLike,
  visit: (start: GeoPosition, end: GeoPosition) => void,
): void {
  const walk = (vertices: GeoPosition[], closed: boolean) => {
    for (const [start, end] of edgesOf(vertices, closed)) visit(start, end)
  }
  switch (geometry.type) {
    case 'LineString':
      walk(asPositionArray(geometry.coordinates), false)
      return
    case 'MultiLineString':
      asPosition2Array(geometry.coordinates).forEach(line => walk(line, false))
      return
    case 'Polygon':
      asPosition2Array(geometry.coordinates).forEach(ring => walk(ring, true))
      return
    case 'MultiPolygon':
      asPosition3Array(geometry.coordinates)
        .forEach(polygon => polygon.forEach(ring => walk(ring, true)))
      return
    case 'GeometryCollection':
      asGeometryArray(geometry.geometries)
        .forEach(child => forEachSegment(child, visit))
      return
    default:
      return
  }
}

function asPosition(value: unknown): value is GeoPosition {
  return Array.isArray(value)
    && value.length >= 2
    && Number.isFinite(value[0])
    && Number.isFinite(value[1])
}

function asPositionArray(value: unknown): GeoPosition[] {
  return Array.isArray(value) ? value.filter(asPosition) : []
}

function asPosition2Array(value: unknown): GeoPosition[][] {
  return Array.isArray(value) ? value.map(asPositionArray) : []
}

function asPosition3Array(value: unknown): GeoPosition[][][] {
  return Array.isArray(value) ? value.map(asPosition2Array) : []
}

function asGeometryArray(value: unknown): GeometryLike[] {
  return Array.isArray(value) ? (value as GeometryLike[]) : []
}
