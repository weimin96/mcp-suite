/**
 * 选区几何内核的跨层类型契约。
 *
 * 坐标为 WGS84 的 `[经度, 纬度]`，与 GeoJSON 标准一致 —— 与底图（CesiumJS 的
 * 地理坐标、天地图瓦片）同源，因此整条链路**不做任何投影换算**。唯一需要
 * 顺序转换的地方是把环交给渲染层时，属于渲染细节，不属于本内核。
 *
 * 本目录**不 import 任何 Cesium、DOM 或第三方几何库**，因此可以脱离浏览器
 * 直接单测。
 */

// ========== 基础几何 ==========

/** WGS84 坐标：[经度, 纬度]。与 GeoJSON 的 Position 前两位一致。 */
export type GeoPosition = [number, number]

/**
 * 环（多边形外环或内环）。首尾不必显式闭合 —— 内核按隐式闭合处理，
 * 显式重复的闭合点会被 `normalizeRing` 去掉，避免退化边干扰方向判定。
 */
export type GeoRing = GeoPosition[]

/** 经纬度包围盒。跨 180° 经线时 `west` 会大于 `east`，见 `crossesAntimeridian`。 */
export interface GeoBounds {
  west: number
  south: number
  east: number
  north: number
}

/** GeoJSON Geometry 的最小结构类型。刻意不引入 `@types/geojson`，保持零依赖。 */
export interface GeometryLike {
  type?: string
  coordinates?: unknown
  geometries?: unknown
}

/** 支持的最小 GeoJSON Feature 结构（只关心几何与展示用的少量属性）。 */
export interface FeatureLike {
  type?: string
  geometry?: GeometryLike | null
  properties?: Record<string, unknown> | null
  id?: string | number | null
}

// ========== 选区 ==========

/** 选区的形状来源。 */
export type SelectionAreaKind = 'bbox' | 'polygon'

/**
 * 要素与选区的关系判定口径。
 *
 * - `intersects`：几何与选区有任何交叠即命中（含边界相切、线穿面）。
 * - `contains`：要素**完全**落在选区内，边界不得越出。
 * - `centroid-in`：要素的几何质心落在选区内。适合点状要素与"大致在这个
 *   区域内"的粗筛，计算最省。
 */
export type SpatialPredicate = 'intersects' | 'contains' | 'centroid-in'

/** 一次选区查询的输入。`bbox` 与 `polygon` 按 `kind` 二选一。 */
export interface AreaSelection {
  kind: SelectionAreaKind
  /** `kind === 'bbox'` 时必填。 */
  bbox?: GeoBounds
  /** `kind === 'polygon'` 时必填，外环顶点，首尾不必重复。 */
  polygon?: GeoRing
  /**
   * 向外扩张的缓冲距离（米）。对"这条路线周边 500 米内的点位"这类查询有用。
   * 实现是在局部等距近似下按顶点外推，见 `expandRingByMeters` 的精度说明。
   */
  bufferMeters?: number
}

/** 量纲化的度量结果，避免调用方自己猜单位。 */
export interface SpatialMetric {
  value: number
  unit: 'm' | 'km' | 'm²' | 'km²'
}

/** 命中要素的稳定引用。`featureIndex` 与图层内的要素顺序一致。 */
export interface SelectedFeatureRef {
  layerId: string
  featureIndex: number
  id?: string
  label?: string
  geometryType: string
  /** 与选区的最近距离（米）。仅在带 `bufferMeters` 的查询里计算。 */
  distanceMeters?: number
}

/** 一次选区查询的结果汇总。 */
export interface SelectionResult {
  /** 命中的要素引用，最多 `limit` 条。 */
  matched: SelectedFeatureRef[]
  /** 命中数超过 `limit` 时为 true，`matchedCount` 仍是真实总数。 */
  truncated: boolean
  /** 未截断前的命中总数。 */
  matchedCount: number
  /** 实际参与判定的要素数。 */
  scannedCount: number
  /** 扫描过的图层数。 */
  scannedLayerCount: number
  /** 选区面积（米² / 千米²）。 */
  area?: SpatialMetric
  /** 选区包围盒。 */
  bounds?: GeoBounds
  /** 视图适配建议的包围盒，即命中要素的并集包围盒。 */
  matchedBounds?: GeoBounds
  /** 判定口径，回显给调用方以免误读。 */
  predicate: SpatialPredicate
  /** 选区形状，回显以便调用方在消息里说明。 */
  kind: SelectionAreaKind
}

// ========== 容差 ==========

/**
 * 拓扑判定的浮点容差。
 *
 * 坐标单位是度，1e-12 度约合 1e-7 毫米，远小于任何真实地理精度；取它只为了
 * 让"共线""顶点落在边上"这类判定在浮点误差下保持稳定。
 */
export const GEOMETRY_EPSILON = 1e-12
