import * as Cesium from 'cesium'
import {
  featureLabel,
  selectFeatures,
  type AreaSelection,
  type FeatureLike,
  type FeatureSource,
  type GeoPosition,
  type GeometryLike,
  type SelectionResult,
  type SpatialPredicate,
} from '../geometry'
import type { SelectByAreaParams, SelectByAreaSelectionInput } from '../types'
import type { LayerManager } from './layer'

export interface ExportedFeatureCollection {
  type: 'FeatureCollection'
  features: Array<{
    type: 'Feature'
    id?: string | number
    properties: Record<string, unknown>
    geometry: GeometryLike | null
  }>
  cesiumMcp: {
    matchedCount: number
    exportedCount: number
    truncated: boolean
    predicate: SpatialPredicate
    kind: 'bbox' | 'polygon'
  }
}

/**
 * 选区查询在浏览器侧的接线层。
 *
 * 几何内核（`src/geometry`）只认 GeoJSON 形态的 `[经度, 纬度]`，这里是唯一
 * 做"Entity → GeoJSON"还原的地方。**还原方向是刻意选择的**：与其另存一份
 * 上传时的原始 GeoJSON，不如直接从场景里的实体读几何 —— 这样无论图层是用
 * `data` 还是 `url` 加的，也无论后续被专题着色怎么改写，选区看到的始终是
 * "屏幕上真实存在的那份几何"。
 *
 * 代价是读数会经过一次 Cesium 的弧度/笛卡尔换算，顶点坐标与原始输入可能存在
 * 1e-9 度量级的浮点差异，对地理精度没有影响。
 */
export function selectByArea(
  layerManager: LayerManager,
  params: SelectByAreaParams,
): SelectionResult {
  const sources = collectFeatureSources(layerManager, params.layerIds)

  const options = {
    selection: toAreaSelection(params.selection),
    predicate: (params.predicate ?? 'intersects') as SpatialPredicate,
  }

  const result = params.limit === undefined
    ? selectFeatures(sources, options)
    : selectFeatures(sources, { ...options, limit: params.limit })

  return result
}

/**
 * Export the features matched by the same topology engine used by selectByArea.
 * This is an internal bridge primitive for Runtime artifact generation rather
 * than another public MCP tool.
 */
export function exportSelectedFeaturesGeoJson(
  layerManager: LayerManager,
  params: SelectByAreaParams,
): ExportedFeatureCollection {
  const sources = collectFeatureSources(layerManager, params.layerIds)
  const selection = toAreaSelection(params.selection)
  const predicate = (params.predicate ?? 'intersects') as SpatialPredicate
  const result = selectFeatures(sources, {
    selection,
    predicate,
    limit: params.limit ?? 1000,
  })
  const byLayer = new Map(sources.map(source => [source.layerId, source.features]))

  const features = result.matched.flatMap(ref => {
    const feature = byLayer.get(ref.layerId)?.[ref.featureIndex]
    if (!feature?.geometry) return []
    const properties = {
      ...(feature.properties ?? {}),
      _cesiumMcpLayerId: ref.layerId,
      _cesiumMcpFeatureIndex: ref.featureIndex,
    }
    return [{
      type: 'Feature' as const,
      ...(feature.id !== undefined && feature.id !== null ? { id: feature.id } : {}),
      properties,
      geometry: closeGeoJsonPolygonRings(feature.geometry),
    }]
  })

  return {
    type: 'FeatureCollection',
    features,
    cesiumMcp: {
      matchedCount: result.matchedCount,
      exportedCount: features.length,
      truncated: result.truncated,
      predicate: result.predicate,
      kind: result.kind,
    },
  }
}

/** 把工具参数里的选区转成内核的 `AreaSelection`。 */
export function toAreaSelection(input: SelectByAreaSelectionInput): AreaSelection {
  const bufferMeters = input.bufferMeters
  const withBuffer = bufferMeters !== undefined && bufferMeters > 0
    ? { bufferMeters }
    : {}

  if (input.kind === 'bbox') {
    const bbox = input.bbox
    if (!bbox) throw new Error('selection.bbox is required when selection.kind is "bbox"')
    const [west, south, east, north] = bbox
    return { kind: 'bbox', bbox: { west, south, east, north }, ...withBuffer }
  }

  if (input.kind === 'polygon') {
    const polygon = input.polygon
    if (!polygon) throw new Error('selection.polygon is required when selection.kind is "polygon"')
    return { kind: 'polygon', polygon: polygon as GeoPosition[], ...withBuffer }
  }

  throw new Error(`Unsupported selection kind: ${String(input.kind)}`)
}

/**
 * 收集参与判定的要素来源。
 *
 * 顺序很关键：`styleEntities` 是 `addGeoJsonLayer` 在追加描边折线**之前**留下的
 * 原始要素快照，用它既能排除描边产生的重复要素，又能保证下标与
 * `dataSource.entities.values` 一致 —— 于是回传的 `featureIndex` 可以直接拿去做
 * `highlight({ layerId, featureIndex })`。
 */
function collectFeatureSources(
  layerManager: LayerManager,
  layerIds?: string[],
): FeatureSource[] {
  const wanted = layerIds && layerIds.length > 0 ? new Set(layerIds) : null
  const sources: FeatureSource[] = []

  for (const layer of layerManager.layers) {
    if (wanted && !wanted.has(layer.id)) continue
    const refs = layerManager.getCesiumRefs(layer.id)
    if (!refs) continue

    const entities = refs.styleEntities
      ?? refs.dataSource?.entities.values
      ?? (refs.entity ? [refs.entity] : undefined)
    if (!entities || entities.length === 0) continue

    const features: FeatureLike[] = []
    for (const entity of entities) features.push(toFeatureLike(entity))

    sources.push({ layerId: layer.id, features })
  }

  return sources
}

/** 把一个 Cesium 实体还原成 GeoJSON 形态的要素。取不到几何时 `geometry` 为 null。 */
function toFeatureLike(entity: Cesium.Entity): FeatureLike {
  const properties = readProperties(entity)
  const id = businessId(entity.id)
  if (id !== undefined) properties['id'] = properties['id'] ?? id

  const feature: FeatureLike = { properties, geometry: entityGeometry(entity) }
  if (id !== undefined) feature.id = id

  // Cesium 已经按 title/name 之类的键推导过 entity.name，把它当作最后一道兜底，
  // 让内核的 featureLabel 不必再重复一遍这套优先级。
  if (featureLabel(feature) === undefined && typeof entity.name === 'string' && entity.name.trim() !== '') {
    properties['name'] = entity.name.trim()
  }

  return feature
}

/** 读取实体的业务属性。GeoJsonDataSource 会把 GeoJSON properties 包成 PropertyBag。 */
function readProperties(entity: Cesium.Entity): Record<string, unknown> {
  const bag = entity.properties as unknown as { getValue?: (time: Cesium.JulianDate) => unknown } | undefined
  if (!bag || typeof bag.getValue !== 'function') return {}
  const value = bag.getValue(Cesium.JulianDate.now())
  return value && typeof value === 'object' ? { ...(value as Record<string, unknown>) } : {}
}

/**
 * 只透出**业务 id**，过滤掉 Cesium 为无 id 要素生成的 GUID。
 *
 * 一个 v4 GUID 对模型来说就是 36 个字符的噪声，而真正的定位句柄是
 * `layerId` + `featureIndex`。原始要素自带 id 时它会被 Cesium 原样保留在
 * `entity.id` 上，那种情况下透出它才有信息量。
 */
function businessId(entityId: string): string | undefined {
  if (entityId === '') return undefined
  return CESIUM_GENERATED_ID.test(entityId) ? undefined : entityId
}

const CESIUM_GENERATED_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

/**
 * 实体几何 → GeoJSON 几何。
 *
 * 判定顺序是 polygon → polyline → position：GeoJsonDataSource 会给面要素同时
 * 挂上面、描边和位置，先取面才不会把一个面降级成一条边或一个点。
 */
function entityGeometry(entity: Cesium.Entity): GeometryLike | null {
  const time = Cesium.JulianDate.now()

  const polygon = entity.polygon as (Cesium.PolygonGraphics & {
    hierarchy?: { getValue?: (t: Cesium.JulianDate) => Cesium.PolygonHierarchy | undefined }
  }) | undefined
  const hierarchy = polygon?.hierarchy?.getValue?.(time)
  if (hierarchy?.positions?.length) {
    const rings: GeoPosition[][] = [toRing(hierarchy.positions)]
    for (const hole of hierarchy.holes ?? []) {
      if (hole.positions?.length) rings.push(toRing(hole.positions))
    }
    return { type: 'Polygon', coordinates: rings }
  }

  const polyline = entity.polyline as (Cesium.PolylineGraphics & {
    positions?: { getValue?: (t: Cesium.JulianDate) => Cesium.Cartesian3[] | undefined }
  }) | undefined
  const linePositions = polyline?.positions?.getValue?.(time)
  if (linePositions?.length) {
    return { type: 'LineString', coordinates: toRing(linePositions) }
  }

  const position = entity.position?.getValue(time)
  if (position) {
    const point = toGeoPosition(position)
    if (point) return { type: 'Point', coordinates: point }
  }

  return null
}

function closeGeoJsonPolygonRings(geometry: GeometryLike): GeometryLike {
  if (geometry.type !== 'Polygon' || !Array.isArray(geometry.coordinates)) {
    return structuredClone(geometry)
  }
  const rings = geometry.coordinates.map(ringValue => {
    if (!Array.isArray(ringValue)) return ringValue
    const ring = ringValue as unknown[]
    if (ring.length === 0) return []
    const first = ring[0]
    const last = ring[ring.length - 1]
    const same = Array.isArray(first)
      && Array.isArray(last)
      && first.length >= 2
      && last.length >= 2
      && first[0] === last[0]
      && first[1] === last[1]
    return same ? structuredClone(ring) : [...structuredClone(ring), structuredClone(first)]
  })
  return { ...structuredClone(geometry), coordinates: rings }
}

function toRing(positions: Cesium.Cartesian3[]): GeoPosition[] {
  const ring: GeoPosition[] = []
  for (const position of positions) {
    const point = toGeoPosition(position)
    if (point) ring.push(point)
  }
  return ring
}

/** 笛卡尔坐标 → `[经度, 纬度]`。高度在这里被主动丢弃：选区判定是二维的。 */
function toGeoPosition(position: Cesium.Cartesian3): GeoPosition | null {
  const cartographic = Cesium.Cartographic.fromCartesian(position)
  if (!cartographic) return null
  const longitude = Cesium.Math.toDegrees(cartographic.longitude)
  const latitude = Cesium.Math.toDegrees(cartographic.latitude)
  if (!Number.isFinite(longitude) || !Number.isFinite(latitude)) return null
  return [longitude, latitude]
}
