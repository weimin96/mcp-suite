/**
 * 选区求值引擎：把"用户圈出的范围"翻译成"命中了哪些要素"。
 *
 * 这一层只做数据变换，不碰渲染也不碰 Cesium。输入是 GeoJSON 形态的要素与
 * 一个选区形状，输出是命中要素的稳定引用（`layerId` + `featureIndex`），
 * 调用方据此去高亮、去回传、去取属性。
 */
import {
  boundsToRing,
  featureCollectionBounds,
  geometryBounds,
  mergeBounds,
  normalizeRing,
  ringBounds,
  unwrapRing,
} from './bounds'
import { geometryToRingMeters, sphericalRingAreaMeters2, areaMetric, EARTH_RADIUS_METERS } from './measure'
import { matchesPredicate } from './predicates'
import type {
  AreaSelection,
  FeatureLike,
  GeoBounds,
  GeoRing,
  GeometryLike,
  SelectedFeatureRef,
  SelectionResult,
  SpatialPredicate,
} from './types'

/** 单条消息回传/高亮的要素上限。与参考实现同口径，避免框选海量数据撑爆上下文。 */
export const MAX_SELECTED_FEATURES = 200

/** 一个可参与空间查询的要素来源。 */
export interface FeatureSource {
  layerId: string
  features: FeatureLike[]
}

export interface SelectFeaturesOptions {
  selection: AreaSelection
  /** 判定口径，默认 `intersects`。 */
  predicate?: SpatialPredicate
  /** 命中的返回上限，默认 `MAX_SELECTED_FEATURES`。 */
  limit?: number
}

/**
 * 把选区形状转成一个外环。
 *
 * 跨经线的包围盒会向东越过 180°（`west=170, east=-170` → `[170..190]`），
 * 这样随后的几何判定是在短边上做，而不是绕地球一圈。
 */
export function buildSelectionRing(selection: AreaSelection): GeoRing | null {
  if (selection.kind === 'polygon') {
    const ring = normalizeRing(selection.polygon)
    if (ring.length < 3) return null
    return unwrapRing(ring)
  }
  if (selection.kind === 'bbox') {
    if (!selection.bbox) return null
    return unwrapRing(boundsToRing(selection.bbox))
  }
  return null
}

/**
 * 把环向外扩张指定距离（米）。
 *
 * 实现是"从环的经度中心往外推"，对凸环是精确的，对凹环会略微高估拐角处的
 * 距离。缓冲查询本身是"找附近的"这种粗筛语义，这个误差接受；需要精确缓冲
 * 时应引入真正的等距曲线算法。
 */
export function expandRingByMeters(ring: GeoRing, meters: number): GeoRing {
  const normalized = normalizeRing(ring)
  if (!(meters > 0) || normalized.length < 3) return normalized

  const unwrapped = unwrapRing(normalized)
  const centroidLongitude = unwrapped.reduce((total, [lon]) => total + lon, 0) / unwrapped.length
  const centroidLatitude = unwrapped.reduce((total, [, lat]) => total + lat, 0) / unwrapped.length

  const degreesToRadians = Math.PI / 180
  const metersPerDegreeLatitude = EARTH_RADIUS_METERS * degreesToRadians
  const metersPerDegreeLongitude = metersPerDegreeLatitude * Math.cos(centroidLatitude * degreesToRadians)
  if (metersPerDegreeLongitude === 0) return unwrapped

  return unwrapped.map(([longitude, latitude]) => {
    const deltaX = (longitude - centroidLongitude) * metersPerDegreeLongitude
    const deltaY = (latitude - centroidLatitude) * metersPerDegreeLatitude
    const distance = Math.hypot(deltaX, deltaY)
    if (distance === 0) return [longitude, latitude] as [number, number]
    const scale = (distance + meters) / distance
    return [
      centroidLongitude + (deltaX * scale) / metersPerDegreeLongitude,
      centroidLatitude + (deltaY * scale) / metersPerDegreeLatitude,
    ] as [number, number]
  })
}

/** 要素的稳定标识：优先 GeoJSON id，其次常见属性键，最后退化到序号。 */
export function featureKey(feature: FeatureLike | null | undefined, index: number): string {
  if (feature?.id !== undefined && feature.id !== null) return String(feature.id)
  const properties = feature?.properties ?? undefined
  const candidate = properties?.['id'] ?? properties?.['uid'] ?? properties?.['code']
  if (candidate !== undefined && candidate !== null) return String(candidate)
  return `index:${index}`
}

/** 人类可读的要素名称。取不到就没有名称，由调用方自行回退到序号。 */
export function featureLabel(feature: FeatureLike | null | undefined): string | undefined {
  const properties = feature?.properties
  if (!properties) return undefined
  for (const key of ['name', 'title', 'label', '名称', '名字', '标题']) {
    const value = properties[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return undefined
}

/** 按口径判定单个要素是否命中选区。缓冲区扩张由调用方先做好。 */
export function featureMatches(
  geometry: GeometryLike | null | undefined,
  ring: GeoRing,
  predicate: SpatialPredicate,
): boolean {
  return matchesPredicate(geometry, ring, predicate)
}

/**
 * 在多组要素来源里求选区，返回命中引用与汇总。
 *
 * `featureIndex` 与来源数组中的下标一致 —— 这一点很关键，调用方（例如
 * `layer.ts` 的图层）正是按同一个下标去反查对应的渲染对象。
 */
export function selectFeatures(
  sources: FeatureSource[],
  options: SelectFeaturesOptions,
): SelectionResult {
  const predicate = options.predicate ?? 'intersects'
  const limit = options.limit ?? MAX_SELECTED_FEATURES
  const selectionRing = buildSelectionRing(options.selection)

  if (!selectionRing) {
    throw new Error(
      options.selection.kind === 'bbox'
        ? 'bbox is required when selection kind is "bbox"'
        : 'polygon requires at least 3 valid vertices',
    )
  }

  const bufferMeters = options.selection.bufferMeters ?? 0
  const queryRing = bufferMeters > 0
    ? expandRingByMeters(selectionRing, bufferMeters)
    : selectionRing

  const matched: SelectedFeatureRef[] = []
  let matchedCount = 0
  let scannedCount = 0

  for (const source of sources) {
    const features = Array.isArray(source.features) ? source.features : []
    for (let index = 0; index < features.length; index += 1) {
      const feature = features[index]
      const geometry = feature?.geometry
      if (!geometry) continue
      scannedCount += 1
      if (!featureMatches(geometry, queryRing, predicate)) continue

      matchedCount += 1
      if (matched.length >= limit) continue

      const label = featureLabel(feature)
      const ref: SelectedFeatureRef = {
        layerId: source.layerId,
        featureIndex: index,
        id: featureKey(feature, index),
        geometryType: geometry.type ?? 'Unknown',
      }
      if (label !== undefined) ref.label = label
      if (bufferMeters > 0) {
        const distance = geometryToRingMeters(geometry, selectionRing)
        if (Number.isFinite(distance)) {
          ref.distanceMeters = Number(distance.toFixed(1))
        }
      }
      matched.push(ref)
    }
  }

  const boundsInfo = ringBounds(selectionRing)
  const result: SelectionResult = {
    matched,
    truncated: matchedCount > matched.length,
    matchedCount,
    scannedCount,
    scannedLayerCount: sources.length,
    predicate,
    kind: options.selection.kind,
  }
  if (boundsInfo) result.bounds = boundsInfo.bounds

  const areaSquareMeters = sphericalRingAreaMeters2(selectionRing)
  if (areaSquareMeters > 0) result.area = areaMetric(areaSquareMeters)

  const matchedBounds = matchedFeatureBounds(sources, matched)
  if (matchedBounds) result.matchedBounds = matchedBounds

  return result
}

/** 命中要素的并集包围盒，供调用方做视野适配。 */
export function matchedFeatureBounds(
  sources: FeatureSource[],
  matched: SelectedFeatureRef[],
): GeoBounds | null {
  const byLayer = new Map(sources.map(source => [source.layerId, source.features]))
  let result: GeoBounds | null = null
  for (const ref of matched) {
    const geometry = byLayer.get(ref.layerId)?.[ref.featureIndex]?.geometry
    const bounds = geometryBounds(geometry)
    if (!bounds) continue
    result = result ? mergeBounds(result, bounds) : bounds
  }
  return result
}

/**
 * 一个 FeatureCollection 形态的输入的包围盒。
 *
 * 转出给调用方使用，避免各处重复实现"从 features 里求总范围"。
 */
export function collectionBounds(collection: { features?: unknown } | null | undefined): GeoBounds | null {
  return featureCollectionBounds(collection)
}
