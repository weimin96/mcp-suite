import * as Cesium from 'cesium'
import {
  resolveCesiumLayerCapability,
  type CesiumLayerOrder,
  type CesiumLayerOrderGroup,
} from 'cesium-mcp-contracts'
import type {
  AddGeoJsonLayerParams, AddGeoJsonPrimitiveParams, AddHeatmapParams, LayerInfo, SetBasemapParams,
  AddFlowLineLayerParams, AddBarChartLayerParams, AddPulsePointLayerParams, AddProportionalSymbolLayerParams, AddExtrudedPolygonLayerParams,
  Load3dTilesParams, AddGaussianSplatParams, LoadTerrainParams, LoadImageryServiceParams,
  LoadCzmlParams, LoadKmlParams, UpdateLayerStyleParams,
  GetLayerSchemaParams, LayerSchemaResult, LayerSchemaField, ClusterLayerStyle,
} from '../types'
import { parseColor } from '../utils'
import { geoJsonFeatureName } from './layer-name'
import { indexGeoJsonAttributes, type GeoJsonAttributes } from './geojson-attributes'
import { boundInspectableValue } from '../result-bounds'
import { BASEMAP_PRESETS } from './basemap-presets'
import { awaitOperation, checkOperation, discardResource } from '../operation'
import { renderGpuHeatmapTexture } from '../renderers/gpu-heatmap'
import {
  renderBarChartLayer,
  renderFlowLineLayer,
  renderPulsePointLayer,
  renderProportionalSymbolLayer,
  renderExtrudedPolygonLayer,
  type ThematicRenderResult,
} from '../renderers/thematic'
import {
  DEFAULT_LAYER_COLOR,
  MAX_LAYER_SCHEMA_FIELDS,
  applyBasicLayerStyle,
  applyCategoryStyle,
  applyChoroplethStyle,
  applyGeoJsonHeightStyle,
  applyGeoJsonPrimitiveStyle,
  applyGradientStyle,
  applyImageryLayerStyle,
  applyRandomColorStyle,
  applyThematicLayerStyle,
  createCircleImage,
  detectGeometryType,
  detectGeometryTypeFromDataSource,
  hasThematicStyle,
  inspectGeoJsonPropertySchema,
  isValidCapabilityStyle,
  isValidClusterLayerStyle,
  isValidHeatmapLayerStyle,
  isValidImageryLayerStyle,
  isValidLayerStyleForUpdate,
  isValidPrimitiveLayerStyle,
  isValidTrajectoryLayerStyle,
} from './layer-style.js'

export { detectGeometryType } from './layer-style.js'

export const MAX_MANAGED_LAYERS = 256

// ==================== 图层状态（由 Bridge 实例持有） ====================

interface CesiumRefs {
  dataSource?: Cesium.GeoJsonDataSource | Cesium.CzmlDataSource | Cesium.KmlDataSource
  entity?: Cesium.Entity
  labelEntities?: Cesium.Entity[]
  tileset?: Cesium.Cesium3DTileset
  primitive?: any
  imageryLayer?: Cesium.ImageryLayer
  styleEntities?: Cesium.Entity[]
  polygonOutlines?: Map<Cesium.Entity, Cesium.Entity[]>
  geoJsonAttributes?: GeoJsonAttributes
  clusterStyling?: {
    style: ClusterLayerStyle
    fallbackColor: string
    cleanup?: () => void
  }
  movingEntity?: Cesium.Entity
  trailEntity?: Cesium.Entity
  trajectoryId?: string
  heatmap?: {
    data: Record<string, unknown>
    options: AddHeatmapParams
  }
  thematic?: {
    kind: 'flow' | 'bar' | 'pulse' | 'symbol' | 'extruded-polygon'
    data: Record<string, unknown>
    options: AddFlowLineLayerParams | AddBarChartLayerParams | AddPulsePointLayerParams | AddProportionalSymbolLayerParams | AddExtrudedPolygonLayerParams
    featureCount: number
    cleanup?: () => void
  }
}

function applyClusterVisualStyle(
  cluster: any,
  style: ClusterLayerStyle,
  fallbackColor: string,
): void {
  const color = parseColor(style.color ?? fallbackColor)
  const outlineColor = parseColor(style.outlineColor ?? '#FFFFFF')
  const labelColor = parseColor(style.labelColor ?? '#FFFFFF')

  if (cluster.billboard) cluster.billboard.show = false
  if (cluster.point) {
    cluster.point.show = true
    cluster.point.pixelSize = style.pointSize ?? 34
    cluster.point.color = color
    cluster.point.outlineColor = outlineColor
    cluster.point.outlineWidth = style.outlineWidth ?? 2
  }
  if (cluster.label) {
    cluster.label.show = true
    cluster.label.fillColor = labelColor
    cluster.label.outlineColor = Cesium.Color.BLACK.withAlpha(0.8)
    cluster.label.outlineWidth = 2
    cluster.label.style = Cesium.LabelStyle.FILL_AND_OUTLINE
    cluster.label.scale = style.labelScale ?? 1
  }
}

function attachClusterStyling(
  ds: Cesium.GeoJsonDataSource,
  style: ClusterLayerStyle,
  fallbackColor: string,
): { style: ClusterLayerStyle; fallbackColor: string; cleanup?: () => void } {
  const state: { style: ClusterLayerStyle; fallbackColor: string; cleanup?: () => void } = {
    style: { ...style },
    fallbackColor,
  }
  state.cleanup = ds.clustering.clusterEvent.addEventListener((_entities, cluster) => {
    // Cesium attaches the members only to the cluster label. The visible
    // colored circle is a PointPrimitive, so make that equally pickable.
    if (cluster.point) cluster.point.id = _entities
    if (cluster.billboard) cluster.billboard.id = _entities
    applyClusterVisualStyle(cluster, state.style, state.fallbackColor)
  })
  return state
}

export class LayerManager {
  private _layers: LayerInfo[] = []
  private _cesiumRefs = new Map<string, CesiumRefs>()
  private _geoJsonHeightOffsets = new Map<string, number>()
  private _geoJsonExtrudedHeights = new Map<string, number>()
  private _basemapLayers: Cesium.ImageryLayer[] = []
  private _viewer: Cesium.Viewer

  constructor(viewer: Cesium.Viewer) {
    this._viewer = viewer
    for (let index = 0; index < viewer.imageryLayers.length; index++) {
      this._basemapLayers.push(viewer.imageryLayers.get(index))
    }
  }

  /** Insert presentation overlays above the basemap but below session-owned imagery. */
  get basemapLayerCount(): number { return this._basemapLayers.length }

  get layers(): LayerInfo[] {
    return this._layers
  }

  getCesiumRefs(layerId: string): CesiumRefs | undefined {
    return this._cesiumRefs.get(layerId)
  }

  assertCanRegisterLayer(layerId?: string): void {
    if (layerId && this._layers.some(layer => layer.id === layerId)) return
    if (this._layers.length >= MAX_MANAGED_LAYERS) {
      throw new Error(`Managed layer limit reached (${MAX_MANAGED_LAYERS})`)
    }
  }

  registerLayer(info: LayerInfo): void {
    const existingIndex = this._layers.findIndex(layer => layer.id === info.id)
    if (existingIndex >= 0) {
      this._layers[existingIndex] = info
      return
    }
    this.assertCanRegisterLayer(info.id)
    this._layers.push(info)
  }

  setCesiumRefs(layerId: string, refs: Partial<CesiumRefs>): void {
    this.assertCanRegisterLayer(layerId)
    this._cesiumRefs.set(layerId, refs as CesiumRefs)
  }

  /** Release Bridge-owned bookkeeping without removing application scene content. */
  dispose(): void {
    for (const refs of this._cesiumRefs.values()) {
      refs.thematic?.cleanup?.()
      refs.clusterStyling?.cleanup?.()
    }
    this._layers.length = 0
    this._cesiumRefs.clear()
    this._geoJsonHeightOffsets.clear()
    this._geoJsonExtrudedHeights.clear()
  }

  // ==================== addGeoJsonLayer ====================

  async addGeoJsonLayer(params: AddGeoJsonLayerParams, signal?: AbortSignal): Promise<LayerInfo> {
    checkOperation(signal)
    const { id, name, data, url, style, dataRefId, autoFlyTo = true, cluster } = params

    if (!data && !url) throw new Error('Either "data" or "url" must be provided')

    const layerId = id ?? `layer_${Date.now()}`
    const layerName = name ?? layerId
    this.assertCanRegisterLayer(layerId)
    const color = style?.color ?? DEFAULT_LAYER_COLOR
    const opacity = style?.opacity ?? 0.6
    const pointSize = style?.pointSize ?? 10

    const cesiumColor = parseColor(color).withAlpha(opacity)

    // Resolve URL input once so the original feature collection can index its
    // attributes. Unit tests use a minimal Cesium stub without Resource, so
    // retain the original URL-loading path when the constructor is unavailable.
    let source = data
    let loadInput: Record<string, unknown> | string = url ?? data!
    const resourceCtor = (Cesium as unknown as {
      Resource?: { createIfNeeded?: (value: string) => { fetchJson(): Promise<unknown>; getUrlComponent(): string } }
    }).Resource
    if (url && resourceCtor?.createIfNeeded) {
      const resource = resourceCtor.createIfNeeded(url)
      source = await awaitOperation(resource.fetchJson()!, signal) as Record<string, unknown>
      loadInput = resource.getUrlComponent()
    }
    checkOperation(signal)
    const ds = await awaitOperation(Cesium.GeoJsonDataSource.load(source ?? loadInput, {
      ...(source && typeof loadInput === 'string' ? { sourceUri: loadInput } : {}),
      stroke: cesiumColor,
      fill: cesiumColor.withAlpha(opacity * 0.4),
      strokeWidth: 3,
      markerSize: 1,
      markerColor: cesiumColor,
      clampToGround: true,
    }), signal, discardResource)
    checkOperation(signal, ds)
    this.removeLayer(layerId)
    ds.name = layerName
    ;(ds as any).__cesiumMcpLayerId = layerId
    ;(ds as any).__cesiumMcpCategoryField = style?.category?.field ?? style?.choropleth?.field ?? null

    // 将默认 pin 图标替换为 canvas 圆点图片（保留 billboard 以兼容 EntityCluster）
    const circleImage = createCircleImage(pointSize * 2, '#FFFFFF', 1)
    const entities = ds.entities.values
    // 在下方追加描边 polyline 前快照原始要素，专题着色只作用于原始要素而非描边
    const styleEntities = [...entities]
    const polygonOutlines = new Map<Cesium.Entity, Cesium.Entity[]>()
    const labelField = params.labelField
    const ls = params.labelStyle
    const labelFont = ls?.font ?? '600 13px sans-serif'
    const labelFillColor = ls?.fillColor
      ? parseColor(ls.fillColor)
      : Cesium.Color.WHITE
    const labelOutlineColor = ls?.outlineColor
      ? parseColor(ls.outlineColor)
      : Cesium.Color.BLACK
    const labelOutlineWidth = ls?.outlineWidth ?? 2
    const labelOffset = ls?.pixelOffset
      ? new Cesium.Cartesian2(ls.pixelOffset[0], ls.pixelOffset[1])
      : new Cesium.Cartesian2(0, -pointSize - 10)

    for (let i = 0; i < entities.length; i++) {
      const e = entities[i]!
      const featureName = geoJsonFeatureName(e, labelField)
      if (featureName && !labelField) e.name = featureName
      if (e.billboard) {
        e.billboard.image = new Cesium.ConstantProperty(circleImage) as any
        e.billboard.color = new Cesium.ConstantProperty(cesiumColor) as any
        e.billboard.width = new Cesium.ConstantProperty(pointSize * 2) as any
        e.billboard.height = new Cesium.ConstantProperty(pointSize * 2) as any
        e.billboard.heightReference = new Cesium.ConstantProperty(Cesium.HeightReference.CLAMP_TO_GROUND) as any
        e.billboard.disableDepthTestDistance = new Cesium.ConstantProperty(Number.POSITIVE_INFINITY) as any
      }

      // 同时附加文字标注。点直接使用 position；面使用包围球中心，
      // 这样专题面无需额外再造 Point/CZML/KML 标注图层。
      if ((labelField || (e.billboard && featureName)) && e.properties) {
        if (!e.position && e.polygon) {
          const hierarchy = e.polygon.hierarchy?.getValue(Cesium.JulianDate.now())
          if (hierarchy?.positions?.length) {
            const center = Cesium.BoundingSphere.fromPoints(hierarchy.positions).center
            e.position = new Cesium.ConstantPositionProperty(center)
          }
        }
        const val = featureName
        if (e.position && val != null && val !== '') {
          e.label = new Cesium.LabelGraphics({
            text: String(val),
            font: labelFont,
            fillColor: labelFillColor,
            outlineColor: labelOutlineColor,
            outlineWidth: labelOutlineWidth,
            style: Cesium.LabelStyle.FILL_AND_OUTLINE,
            pixelOffset: labelOffset,
            scale: ls?.scale ?? 1.0,
            verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
            heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
            showBackground: ls?.showBackground ?? !labelField,
            backgroundColor: ls?.backgroundColor
              ? parseColor(ls.backgroundColor)
              : Cesium.Color.fromCssColorString('#172554').withAlpha(0.85),
            backgroundPadding: new Cesium.Cartesian2(6, 4),
            // Automatically inferred labels belong at project-level zooms,
            // not above a city full of hundreds of overlapping point marks.
            ...(!labelField ? { distanceDisplayCondition: new Cesium.DistanceDisplayCondition(0, 22000) } : {}),
          })
        }
      }
    }

    // 为贴地 polygon 添加 polyline 描边（clampToGround 下 polygon outline 不支持）。
    // 对已经简化的海量 SHP 预览不要再创建一套贴地几何，否则高复杂度
    // MultiPolygon / 内环仍然可能触发 Cesium 的内存分配失败。
    const strokeWidth = style?.strokeWidth ?? 3
    for (let i = 0; !params.renderPreview && i < entities.length; i++) {
      const e = entities[i]!
      if (e.polygon) {
        const hierarchy = e.polygon.hierarchy?.getValue(Cesium.JulianDate.now())
        if (hierarchy?.positions) {
          const outlines: Cesium.Entity[] = []
          const positions = [...hierarchy.positions, hierarchy.positions[0]]
          const outline = ds.entities.add({
            polyline: {
              positions,
              width: strokeWidth,
              material: cesiumColor,
              clampToGround: true,
            },
          })
          outlines.push(outline)
          if (hierarchy.holes) {
            for (const hole of hierarchy.holes) {
              if (hole.positions) {
                const holeOutline = ds.entities.add({
                  polyline: {
                    positions: [...hole.positions, hole.positions[0]],
                    width: strokeWidth,
                    material: cesiumColor,
                    clampToGround: true,
                  },
                })
                outlines.push(holeOutline)
              }
            }
          }
          if (outlines.length) polygonOutlines.set(e, outlines)
        }
      }
    }

    // choropleth 分级着色
    const choropleth = style?.choropleth
    if (choropleth?.field && choropleth?.breaks && choropleth?.colors) {
      applyChoroplethStyle(styleEntities, choropleth.field, choropleth.breaks, choropleth.colors, opacity, polygonOutlines)
    }

    const category = style?.category
    if (category?.field) {
      applyCategoryStyle(styleEntities, category.field, category.colors, opacity, polygonOutlines)
    }

    if (style?.randomColor) {
      applyRandomColorStyle(styleEntities, opacity, polygonOutlines)
    }

    if (style?.gradient) {
      applyGradientStyle(styleEntities, style.gradient, opacity, polygonOutlines)
    }

    this._viewer.dataSources.add(ds)

    const geomType = data ? detectGeometryType(data) : detectGeometryTypeFromDataSource(ds)
    if (cluster?.enabled !== false && cluster) {
      ds.clustering.enabled = true
      if (cluster.pixelRange !== undefined) ds.clustering.pixelRange = cluster.pixelRange
      if (cluster.minimumClusterSize !== undefined) ds.clustering.minimumClusterSize = cluster.minimumClusterSize
    }
    const info: LayerInfo = {
      id: layerId,
      name: layerName,
      type: cluster?.enabled !== false && cluster && geomType === '点' ? '聚合点' : geomType,
      visible: true,
      color,
      ...(dataRefId !== undefined ? { dataRefId } : {}),
      ...(style ? { style: structuredClone(style) } : {}),
      ...(labelField ? { labelField } : {}),
      ...(ls ? { labelStyle: structuredClone(ls) } : {}),
      ...(cluster?.enabled !== false && cluster && geomType === '点'
        ? {
            cluster: {
              enabled: true,
              pixelRange: ds.clustering.pixelRange,
              minimumClusterSize: ds.clustering.minimumClusterSize,
            },
          }
        : {}),
    }
    const clusterStyling = cluster?.enabled !== false && cluster && geomType === '点'
      ? attachClusterStyling(ds, {}, color)
      : undefined
    if (clusterStyling) {
      ds.clustering.enabled = false
      ds.clustering.enabled = true
    }
    this._cesiumRefs.set(layerId, {
      dataSource: ds,
      styleEntities,
      polygonOutlines,
      ...(source ? { geoJsonAttributes: indexGeoJsonAttributes(source, styleEntities, polygonOutlines,
        params.renderPreview ? dataRefId : undefined) } : {}),
      ...(clusterStyling ? { clusterStyling } : {}),
    })
    this.registerLayer(info)
    if (style?.heightOffset !== undefined || style?.extrudedHeight !== undefined) {
      this.updateLayerStyle({
        layerId,
        layerStyle: {
          ...(style.heightOffset !== undefined ? { heightOffset: style.heightOffset } : {}),
          ...(style.extrudedHeight !== undefined ? { extrudedHeight: style.extrudedHeight } : {}),
        },
      })
    }

    if (autoFlyTo) this._viewer.flyTo(ds, { duration: 1.5 })
    return info
  }

  // ==================== addGeoJsonPrimitive ====================

  async addGeoJsonPrimitive(params: AddGeoJsonPrimitiveParams, signal?: AbortSignal): Promise<LayerInfo> {
    checkOperation(signal)
    const { id, name, data, url, allowPicking, show } = params

    if (!data && !url) throw new Error('Either "data" or "url" must be provided')

    const layerId = id ?? `geojson_prim_${Date.now()}`
    const layerName = name ?? layerId
    this.assertCanRegisterLayer(layerId)

    const opts: Record<string, unknown> = {}
    if (allowPicking !== undefined) opts.allowPicking = allowPicking
    if (show !== undefined) opts.show = show

    const GeoJsonPrimitive = (Cesium as any).GeoJsonPrimitive
    if (!GeoJsonPrimitive) {
      throw new Error('GeoJsonPrimitive is not available in this CesiumJS version')
    }

    let primitive: any
    if (url) {
      primitive = await awaitOperation(GeoJsonPrimitive.fromUrl(url, opts), signal, discardResource)
    } else {
      primitive = GeoJsonPrimitive.fromGeoJson(data, opts)
    }

    checkOperation(signal, primitive)
    this.removeLayer(layerId)
    this._viewer.scene.primitives.add(primitive)

    const featureCount = primitive.featureCount ?? 0
    const info: LayerInfo = {
      id: layerId,
      name: layerName,
      type: 'geojson-primitive',
      visible: show !== false,
      color: '#10B981',
    }
    this._cesiumRefs.set(layerId, { primitive })
    this.registerLayer(info)

    this._viewer.flyTo(primitive, { duration: 1.5 }).catch(() => {
      // flyTo may fail if primitive has no bounding volume — ignore
    })

    return { ...info, featureCount } as LayerInfo & { featureCount: number }
  }

  // ==================== addHeatmap ====================

  async addHeatmap(params: AddHeatmapParams, signal?: AbortSignal): Promise<LayerInfo> {
    checkOperation(signal)
    const {
      id, name, data,
      radius = 30, gradient,
      blur = 0.85,
      maxOpacity = 0.8, minOpacity = 0,
      resolution, intensity = 1, weightField,
      mode = 'kernel', cellSize = 36,
    } = params
    const layerId = id ?? `heatmap_${Date.now()}`
    const layerName = name ?? layerId
    this.assertCanRegisterLayer(layerId)

    const texture = renderGpuHeatmapTexture(data, {
      radius,
      gradient,
      blur,
      maxOpacity,
      minOpacity,
      resolution,
      intensity,
      weightField,
      mode,
      cellSize,
    })
    if (!texture) {
      return this.addGeoJsonLayer({ id: layerId, name: layerName, data, style: { color: '#FF4500', opacity: 0.8 } }, signal)
    }

    const entity = this._viewer.entities.add({
      rectangle: {
        coordinates: Cesium.Rectangle.fromDegrees(
          texture.bounds.west,
          texture.bounds.south,
          texture.bounds.east,
          texture.bounds.north,
        ),
        material: new Cesium.ImageMaterialProperty({
          image: new Cesium.ConstantProperty(texture.canvas),
          transparent: true,
        }),
        classificationType: Cesium.ClassificationType.BOTH,
      },
    })

    const info: LayerInfo = {
      id: layerId,
      name: layerName,
      type: mode === 'grid' ? '网格热力' : mode === 'hex' ? '蜂窝热力' : '热力图',
      visible: true,
      color: '#FF4500',
    }
    this._cesiumRefs.set(layerId, {
      entity,
      heatmap: {
        data,
        options: {
          id: layerId,
          name: layerName,
          data,
          radius,
          gradient,
          blur,
          maxOpacity,
          minOpacity,
          resolution,
          intensity,
          weightField,
          mode,
          cellSize,
        },
      },
    })
    this.registerLayer(info)

    this._viewer.camera.flyTo({
      destination: Cesium.Rectangle.fromDegrees(
        texture.bounds.west,
        texture.bounds.south,
        texture.bounds.east,
        texture.bounds.north,
      ),
      duration: 1.5,
    })

    return info
  }

  // ==================== thematic visualization ====================

  async addFlowLineLayer(params: AddFlowLineLayerParams, signal?: AbortSignal): Promise<LayerInfo> {
    checkOperation(signal)
    const {
      id,
      name,
      data,
      mode = 'flow',
      color = '#38BDF8',
      width = 3,
      glowPower = 0.25,
      arcHeight = 12000,
      speed = 0.35,
      pointSize = 7,
    } = params
    const layerId = id ?? `flow_${Date.now()}`
    const layerName = name ?? (mode === 'od' ? 'OD 迁徙线' : '飞线')
    this.assertCanRegisterLayer(layerId)
    const options: AddFlowLineLayerParams = {
      id: layerId,
      name: layerName,
      data,
      mode,
      color,
      width,
      glowPower,
      arcHeight,
      speed,
      pointSize,
    }
    const rendered = renderFlowLineLayer(this._viewer, data, {
      color,
      width,
      glowPower,
      arcHeight,
      speed,
      pointSize,
    })
    if (signal?.aborted) {
      rendered.cleanup?.()
      rendered.primitive.destroy()
      checkOperation(signal)
    }
    this.removeLayer(layerId)
    this._viewer.scene.primitives.add(rendered.primitive)
    const info: LayerInfo = {
      id: layerId,
      name: layerName,
      type: mode === 'od' ? 'OD 迁徙线' : '飞线',
      visible: true,
      color,
    }
    this._cesiumRefs.set(layerId, {
      primitive: rendered.primitive,
      thematic: {
        kind: 'flow',
        data,
        options,
        featureCount: rendered.featureCount,
        cleanup: rendered.cleanup,
      },
    })
    this.registerLayer(info)
    this._flyToThematicBounds(rendered)
    return info
  }

  async addBarChartLayer(params: AddBarChartLayerParams, signal?: AbortSignal): Promise<LayerInfo> {
    checkOperation(signal)
    const {
      id,
      name,
      data,
      valueField,
      color = '#22C55E',
      opacity = 0.85,
      width = 600,
      maxHeight = 12000,
    } = params
    const layerId = id ?? `bar3d_${Date.now()}`
    const layerName = name ?? '3D 柱状专题'
    this.assertCanRegisterLayer(layerId)
    const options: AddBarChartLayerParams = {
      id: layerId,
      name: layerName,
      data,
      valueField,
      color,
      opacity,
      width,
      maxHeight,
    }
    const rendered = renderBarChartLayer(data, {
      valueField,
      color,
      opacity,
      width,
      maxHeight,
    })
    if (signal?.aborted) {
      rendered.primitive.destroy()
      checkOperation(signal)
    }
    this.removeLayer(layerId)
    this._viewer.scene.primitives.add(rendered.primitive)
    const info: LayerInfo = {
      id: layerId,
      name: layerName,
      type: '3D 柱状专题',
      visible: true,
      color,
    }
    this._cesiumRefs.set(layerId, {
      primitive: rendered.primitive,
      thematic: {
        kind: 'bar',
        data,
        options,
        featureCount: rendered.featureCount,
      },
    })
    this.registerLayer(info)
    this._flyToThematicBounds(rendered)
    return info
  }

  async addPulsePointLayer(params: AddPulsePointLayerParams, signal?: AbortSignal): Promise<LayerInfo> {
    checkOperation(signal)
    const {
      id,
      name,
      data,
      valueField,
      color = '#F43F5E',
      opacity = 0.9,
      pointSize = 9,
      pulseScale = 2.2,
      speed = 0.8,
    } = params
    const layerId = id ?? `pulse_${Date.now()}`
    const layerName = name ?? '动态扩散点'
    this.assertCanRegisterLayer(layerId)
    const options: AddPulsePointLayerParams = {
      id: layerId,
      name: layerName,
      data,
      valueField,
      color,
      opacity,
      pointSize,
      pulseScale,
      speed,
    }
    const rendered = renderPulsePointLayer(this._viewer, data, {
      valueField,
      color,
      opacity,
      pointSize,
      pulseScale,
      speed,
    })
    if (signal?.aborted) {
      rendered.cleanup?.()
      rendered.primitive.destroy()
      checkOperation(signal)
    }
    this.removeLayer(layerId)
    this._viewer.scene.primitives.add(rendered.primitive)
    const info: LayerInfo = {
      id: layerId,
      name: layerName,
      type: '动态扩散点',
      visible: true,
      color,
    }
    this._cesiumRefs.set(layerId, {
      primitive: rendered.primitive,
      thematic: {
        kind: 'pulse',
        data,
        options,
        featureCount: rendered.featureCount,
        cleanup: rendered.cleanup,
      },
    })
    this.registerLayer(info)
    this._flyToThematicBounds(rendered)
    return info
  }

  async addProportionalSymbolLayer(
    params: AddProportionalSymbolLayerParams,
    signal?: AbortSignal,
  ): Promise<LayerInfo> {
    checkOperation(signal)
    const {
      id,
      name,
      data,
      valueField,
      color = '#8B5CF6',
      opacity = 0.85,
      minPointSize = 6,
      maxPointSize = 36,
      outlineWidth = 1,
    } = params
    const layerId = id ?? `symbol_${Date.now()}`
    const layerName = name ?? '比例符号点'
    this.assertCanRegisterLayer(layerId)
    const options: AddProportionalSymbolLayerParams = {
      id: layerId,
      name: layerName,
      data,
      valueField,
      color,
      opacity,
      minPointSize,
      maxPointSize,
      outlineWidth,
    }
    const rendered = renderProportionalSymbolLayer(data, {
      valueField,
      color,
      opacity,
      minPointSize,
      maxPointSize,
      outlineWidth,
    })
    if (signal?.aborted) {
      rendered.primitive.destroy()
      checkOperation(signal)
    }
    this.removeLayer(layerId)
    this._viewer.scene.primitives.add(rendered.primitive)
    const info: LayerInfo = {
      id: layerId,
      name: layerName,
      type: '比例符号点',
      visible: true,
      color,
    }
    this._cesiumRefs.set(layerId, {
      primitive: rendered.primitive,
      thematic: {
        kind: 'symbol',
        data,
        options,
        featureCount: rendered.featureCount,
      },
    })
    this.registerLayer(info)
    this._flyToThematicBounds(rendered)
    return info
  }

  async addExtrudedPolygonLayer(
    params: AddExtrudedPolygonLayerParams,
    signal?: AbortSignal,
  ): Promise<LayerInfo> {
    checkOperation(signal)
    const {
      id,
      name,
      data,
      valueField,
      color = '#F59E0B',
      opacity = 0.8,
      minHeight = 0,
      maxHeight = 12000,
    } = params
    const layerId = id ?? `extruded_${Date.now()}`
    const layerName = name ?? '3D 拉伸面'
    this.assertCanRegisterLayer(layerId)
    const options: AddExtrudedPolygonLayerParams = {
      id: layerId,
      name: layerName,
      data,
      valueField,
      color,
      opacity,
      minHeight,
      maxHeight,
    }
    const rendered = renderExtrudedPolygonLayer(data, {
      valueField,
      color,
      opacity,
      minHeight,
      maxHeight,
    })
    if (signal?.aborted) {
      rendered.primitive.destroy()
      checkOperation(signal)
    }
    this.removeLayer(layerId)
    this._viewer.scene.primitives.add(rendered.primitive)
    const info: LayerInfo = {
      id: layerId,
      name: layerName,
      type: '3D 拉伸面',
      visible: true,
      color,
    }
    this._cesiumRefs.set(layerId, {
      primitive: rendered.primitive,
      thematic: {
        kind: 'extruded-polygon',
        data,
        options,
        featureCount: rendered.featureCount,
      },
    })
    this.registerLayer(info)
    this._flyToThematicBounds(rendered)
    return info
  }

  private _flyToThematicBounds(rendered: ThematicRenderResult): void {
    const { bounds } = rendered
    this._viewer.camera.flyTo({
      destination: Cesium.Rectangle.fromDegrees(
        bounds.west,
        bounds.south,
        bounds.east,
        bounds.north,
      ),
      duration: 0.8,
    })
  }

  private _replaceThematicRender(
    refs: CesiumRefs,
    rendered: ThematicRenderResult,
    options: AddFlowLineLayerParams | AddBarChartLayerParams | AddPulsePointLayerParams | AddProportionalSymbolLayerParams | AddExtrudedPolygonLayerParams,
  ): void {
    const previousPrimitive = refs.primitive
    const previousShow = previousPrimitive?.show ?? true
    try {
      this._viewer.scene.primitives.add(rendered.primitive)
    } catch (error) {
      rendered.cleanup?.()
      rendered.primitive.destroy()
      throw error
    }
    rendered.primitive.show = previousShow
    refs.thematic?.cleanup?.()
    if (previousPrimitive) this._viewer.scene.primitives.remove(previousPrimitive)
    refs.primitive = rendered.primitive
    if (refs.thematic) {
      refs.thematic.options = options
      refs.thematic.featureCount = rendered.featureCount
      refs.thematic.cleanup = rendered.cleanup
    }
    this._viewer.scene.requestRender?.()
  }

  // ==================== 基础图层操作 ====================

  removeLayer(id: string): void {
    const idx = this._layers.findIndex(l => l.id === id)
    if (idx === -1) return
    const refs = this._cesiumRefs.get(id)
    if (refs) {
      refs.thematic?.cleanup?.()
      refs.clusterStyling?.cleanup?.()
      if (refs.dataSource) this._viewer.dataSources.remove(refs.dataSource, true)
      if (refs.entity) this._viewer.entities.remove(refs.entity)
      if (refs.labelEntities) {
        for (const e of refs.labelEntities) this._viewer.entities.remove(e)
      }
      if (refs.tileset) this._viewer.scene.primitives.remove(refs.tileset)
      if (refs.primitive) this._viewer.scene.primitives.remove(refs.primitive)
      if (refs.imageryLayer) this._viewer.imageryLayers.remove(refs.imageryLayer)
      if (refs.movingEntity) this._viewer.entities.remove(refs.movingEntity)
      if (refs.trailEntity) this._viewer.entities.remove(refs.trailEntity)
      this._cesiumRefs.delete(id)
    }
    this._geoJsonHeightOffsets.delete(id)
    this._geoJsonExtrudedHeights.delete(id)
    this._layers.splice(idx, 1)
  }

  /** 根据 Cesium Entity 引用反查并移除对应图层记录（不再删除 entity 本身） */
  untrackByEntity(entity: Cesium.Entity): string | undefined {
    for (const [layerId, refs] of this._cesiumRefs) {
      if (refs.entity === entity) {
        const idx = this._layers.findIndex(l => l.id === layerId)
        if (idx !== -1) this._layers.splice(idx, 1)
        this._cesiumRefs.delete(layerId)
        this._geoJsonHeightOffsets.delete(layerId)
        this._geoJsonExtrudedHeights.delete(layerId)
        return layerId
      }
    }
    return undefined
  }

  setLayerVisibility(id: string, visible: boolean): void {
    const layer = this._layers.find(l => l.id === id)
    if (!layer) return
    layer.visible = visible
    const refs = this._cesiumRefs.get(id)
    if (!refs) return
    if (refs.dataSource) refs.dataSource.show = visible
    if (refs.entity) refs.entity.show = visible
    if (refs.labelEntities) {
      for (const e of refs.labelEntities) e.show = visible
    }
    if (refs.tileset) refs.tileset.show = visible
    if (refs.primitive) refs.primitive.show = visible
    if (refs.imageryLayer) refs.imageryLayer.show = visible
    if (refs.movingEntity) refs.movingEntity.show = visible
    if (refs.trailEntity) refs.trailEntity.show = visible
  }

  toggleLayer(id: string): void {
    const layer = this._layers.find(l => l.id === id)
    if (layer) {
      this.setLayerVisibility(id, !layer.visible)
    }
  }

  zoomToLayer(id: string): void {
    const refs = this._cesiumRefs.get(id)
    if (!refs) return
    if (refs.dataSource) { this._viewer.flyTo(refs.dataSource); return }
    if (refs.labelEntities?.length) { this._viewer.flyTo(refs.labelEntities); return }
    if (refs.entity) { this._viewer.flyTo(refs.entity); return }
    if (refs.tileset) { this._viewer.flyTo(refs.tileset); return }
    if (refs.primitive) { this._viewer.flyTo(refs.primitive); return }
    if (refs.movingEntity) { this._viewer.flyTo(refs.movingEntity); return }
  }

  updateLayerStyle(params: UpdateLayerStyleParams): boolean {
    const layer = this._layers.find(l => l.id === params.layerId)
    if (!layer) return false

    const refs = this._cesiumRefs.get(params.layerId)

    const hs = params.heatmapStyle
    if (hs && refs?.entity?.rectangle && refs.heatmap) {
      if (!isValidHeatmapLayerStyle(hs)) return false
      const nextOptions: AddHeatmapParams = {
        ...refs.heatmap.options,
        ...hs,
        data: refs.heatmap.data,
      }
      const texture = renderGpuHeatmapTexture(refs.heatmap.data, nextOptions)
      if (!texture) return false
      refs.entity.rectangle.coordinates = new Cesium.ConstantProperty(
        Cesium.Rectangle.fromDegrees(
          texture.bounds.west,
          texture.bounds.south,
          texture.bounds.east,
          texture.bounds.north,
        ),
      ) as any
      refs.entity.rectangle.material = new Cesium.ImageMaterialProperty({
        image: new Cesium.ConstantProperty(texture.canvas),
        transparent: true,
      })
      refs.heatmap.options = nextOptions
      this._viewer.scene.requestRender?.()
      return true
    }

    const cs = params.clusterStyle
    if (cs && refs?.dataSource && layer.type === '聚合点') {
      if (!isValidClusterLayerStyle(cs)) return false
      refs.dataSource.clustering.enabled = true
      if (cs.pixelRange !== undefined) refs.dataSource.clustering.pixelRange = cs.pixelRange
      if (cs.minimumClusterSize !== undefined) refs.dataSource.clustering.minimumClusterSize = cs.minimumClusterSize
      if (!refs.clusterStyling) {
        refs.clusterStyling = attachClusterStyling(refs.dataSource as Cesium.GeoJsonDataSource, {}, layer.color)
      }
      Object.assign(refs.clusterStyling.style, cs)
      if (cs.color) layer.color = cs.color
      layer.cluster = {
        enabled: true,
        pixelRange: refs.dataSource.clustering.pixelRange,
        minimumClusterSize: refs.dataSource.clustering.minimumClusterSize,
      }
      // Force Cesium to rebuild existing cluster graphics so visual-only
      // changes apply immediately instead of waiting for the next zoom.
      refs.dataSource.clustering.enabled = false
      refs.dataSource.clustering.enabled = true
      this._viewer.scene.requestRender?.()
      return true
    }

    const trajectoryStyle = params.trajectoryStyle
    if (trajectoryStyle && (refs?.movingEntity || refs?.trailEntity)) {
      if (!isValidTrajectoryLayerStyle(trajectoryStyle)) return false
      const color = trajectoryStyle.color ? parseColor(trajectoryStyle.color) : undefined
      if (refs.movingEntity?.point) {
        if (color) refs.movingEntity.point.color = new Cesium.ConstantProperty(color)
        if (trajectoryStyle.pointSize !== undefined) {
          refs.movingEntity.point.pixelSize = new Cesium.ConstantProperty(trajectoryStyle.pointSize)
        }
      }
      if (refs.movingEntity?.path) {
        if (trajectoryStyle.lineWidth !== undefined) {
          refs.movingEntity.path.width = new Cesium.ConstantProperty(trajectoryStyle.lineWidth)
        }
        if (color || trajectoryStyle.glowPower !== undefined) {
          refs.movingEntity.path.material = new Cesium.PolylineGlowMaterialProperty({
            glowPower: trajectoryStyle.glowPower ?? 0.3,
            color: color ?? parseColor(layer.color),
          })
        }
      }
      if (refs.trailEntity?.polyline) {
        if (trajectoryStyle.lineWidth !== undefined) {
          refs.trailEntity.polyline.width = new Cesium.ConstantProperty(trajectoryStyle.lineWidth)
        }
        if (color || trajectoryStyle.glowPower !== undefined) {
          refs.trailEntity.polyline.material = new Cesium.PolylineGlowMaterialProperty({
            glowPower: trajectoryStyle.glowPower ?? 0.2,
            color: (color ?? parseColor(layer.color)).withAlpha(0.65),
          })
        }
      }
      if (trajectoryStyle.color) layer.color = trajectoryStyle.color
      this._viewer.scene.requestRender?.()
      return true
    }

    const flowStyle = params.flowStyle
    if (flowStyle && refs?.thematic?.kind === 'flow') {
      if (!isValidCapabilityStyle('flowStyle', flowStyle)) return false
      const current = refs.thematic.options as AddFlowLineLayerParams
      const nextOptions: AddFlowLineLayerParams = {
        ...current,
        ...flowStyle,
        data: refs.thematic.data,
      }
      const rendered = renderFlowLineLayer(this._viewer, refs.thematic.data, {
        color: nextOptions.color ?? '#38BDF8',
        width: nextOptions.width ?? 3,
        glowPower: nextOptions.glowPower ?? 0.25,
        arcHeight: nextOptions.arcHeight ?? 12000,
        speed: nextOptions.speed ?? 0.35,
        pointSize: nextOptions.pointSize ?? 7,
      })
      this._replaceThematicRender(refs, rendered, nextOptions)
      if (flowStyle.color) layer.color = flowStyle.color
      return true
    }

    const barStyle = params.barStyle
    if (barStyle && refs?.thematic?.kind === 'bar') {
      if (!isValidCapabilityStyle('barStyle', barStyle)) return false
      const current = refs.thematic.options as AddBarChartLayerParams
      const nextOptions: AddBarChartLayerParams = {
        ...current,
        ...barStyle,
        data: refs.thematic.data,
      }
      const rendered = renderBarChartLayer(refs.thematic.data, {
        valueField: nextOptions.valueField,
        color: nextOptions.color ?? '#22C55E',
        opacity: nextOptions.opacity ?? 0.85,
        width: nextOptions.width ?? 600,
        maxHeight: nextOptions.maxHeight ?? 12000,
      })
      this._replaceThematicRender(refs, rendered, nextOptions)
      if (barStyle.color) layer.color = barStyle.color
      return true
    }

    const pulseStyle = params.pulseStyle
    if (pulseStyle && refs?.thematic?.kind === 'pulse') {
      if (!isValidCapabilityStyle('pulseStyle', pulseStyle)) return false
      const current = refs.thematic.options as AddPulsePointLayerParams
      const nextOptions: AddPulsePointLayerParams = {
        ...current,
        ...pulseStyle,
        data: refs.thematic.data,
      }
      const rendered = renderPulsePointLayer(this._viewer, refs.thematic.data, {
        valueField: nextOptions.valueField,
        color: nextOptions.color ?? '#F43F5E',
        opacity: nextOptions.opacity ?? 0.9,
        pointSize: nextOptions.pointSize ?? 9,
        pulseScale: nextOptions.pulseScale ?? 2.2,
        speed: nextOptions.speed ?? 0.8,
      })
      this._replaceThematicRender(refs, rendered, nextOptions)
      if (pulseStyle.color) layer.color = pulseStyle.color
      return true
    }

    const symbolStyle = params.symbolStyle
    if (symbolStyle && refs?.thematic?.kind === 'symbol') {
      if (!isValidCapabilityStyle('symbolStyle', symbolStyle)) return false
      const current = refs.thematic.options as AddProportionalSymbolLayerParams
      const nextOptions: AddProportionalSymbolLayerParams = {
        ...current,
        ...symbolStyle,
        data: refs.thematic.data,
      }
      const rendered = renderProportionalSymbolLayer(refs.thematic.data, {
        valueField: nextOptions.valueField,
        color: nextOptions.color ?? '#8B5CF6',
        opacity: nextOptions.opacity ?? 0.85,
        minPointSize: nextOptions.minPointSize ?? 6,
        maxPointSize: nextOptions.maxPointSize ?? 36,
        outlineWidth: nextOptions.outlineWidth ?? 1,
      })
      this._replaceThematicRender(refs, rendered, nextOptions)
      if (symbolStyle.color) layer.color = symbolStyle.color
      return true
    }

    const extrusionStyle = params.extrusionStyle
    if (extrusionStyle && refs?.thematic?.kind === 'extruded-polygon') {
      if (!isValidCapabilityStyle('extrusionStyle', extrusionStyle)) return false
      const current = refs.thematic.options as AddExtrudedPolygonLayerParams
      const nextOptions: AddExtrudedPolygonLayerParams = {
        ...current,
        ...extrusionStyle,
        data: refs.thematic.data,
      }
      const rendered = renderExtrudedPolygonLayer(refs.thematic.data, {
        valueField: nextOptions.valueField,
        color: nextOptions.color ?? '#F59E0B',
        opacity: nextOptions.opacity ?? 0.8,
        minHeight: nextOptions.minHeight ?? 0,
        maxHeight: nextOptions.maxHeight ?? 12000,
      })
      this._replaceThematicRender(refs, rendered, nextOptions)
      if (extrusionStyle.color) layer.color = extrusionStyle.color
      return true
    }

    // 标注图层样式更新
    const ls = params.labelStyle
    if (ls && refs) {
      const entities: Cesium.Entity[] = refs.labelEntities
        ?? refs.dataSource?.entities.values.filter(entity => Boolean(entity.label))
        ?? []
      if (entities.length === 0) return false
      for (const entity of entities) {
        if (!entity.label) continue
        if (ls.font || ls.fontSize) {
          const fontSize = ls.fontSize ?? 14
          entity.label.font = new Cesium.ConstantProperty(ls.font ?? `${fontSize}px sans-serif`)
        }
        if (ls.fillColor) {
          entity.label.fillColor = new Cesium.ConstantProperty(
            parseColor(ls.fillColor)
          )
        }
        if (ls.outlineColor) {
          entity.label.outlineColor = new Cesium.ConstantProperty(
            parseColor(ls.outlineColor)
          )
        }
        if (ls.outlineWidth !== undefined) {
          entity.label.outlineWidth = new Cesium.ConstantProperty(ls.outlineWidth)
        }
        if (ls.scale !== undefined) {
          entity.label.scale = new Cesium.ConstantProperty(ls.scale)
        }
        if (ls.showBackground !== undefined) {
          entity.label.showBackground = new Cesium.ConstantProperty(ls.showBackground)
        }
        if (ls.backgroundColor) {
          entity.label.backgroundColor = new Cesium.ConstantProperty(
            parseColor(ls.backgroundColor)
          )
        }
        if (ls.pixelOffset) {
          entity.label.pixelOffset = new Cesium.ConstantProperty(
            new Cesium.Cartesian2(ls.pixelOffset[0], ls.pixelOffset[1])
          )
        }
      }
      if (ls.fillColor) layer.color = ls.fillColor
      layer.labelStyle = {
        ...(layer.labelStyle ?? {}),
        ...structuredClone(ls),
      }
      this._viewer.scene.requestRender?.()
      return true
    }

    // GeoJSON 图层样式更新
    const gs = params.layerStyle
    if (gs && refs?.dataSource) {
      const ds = refs.dataSource
      if (!isValidLayerStyleForUpdate(gs)) return false
      if (hasThematicStyle(gs) && !refs.styleEntities) return false

      const nextStyle = {
        ...(layer.style ?? {}),
        ...structuredClone(gs),
      }
      if (hasThematicStyle(gs)) {
        if (gs.choropleth !== undefined) {
          delete nextStyle.category
          delete nextStyle.gradient
          delete nextStyle.randomColor
        } else if (gs.category !== undefined) {
          delete nextStyle.choropleth
          delete nextStyle.gradient
          delete nextStyle.randomColor
        } else if (gs.gradient !== undefined) {
          delete nextStyle.choropleth
          delete nextStyle.category
          delete nextStyle.randomColor
        } else if (gs.randomColor === true) {
          delete nextStyle.choropleth
          delete nextStyle.category
          delete nextStyle.gradient
        }
      }

      applyBasicLayerStyle(ds.entities.values, nextStyle, layer.color, refs.polygonOutlines)
      if (gs.heightOffset !== undefined || gs.extrudedHeight !== undefined) {
        const previousOffset = this._geoJsonHeightOffsets.get(params.layerId) ?? 0
        const nextOffset = gs.heightOffset ?? previousOffset
        const nextExtrudedHeight = gs.extrudedHeight ?? this._geoJsonExtrudedHeights.get(params.layerId)
        applyGeoJsonHeightStyle(
          refs.styleEntities ?? ds.entities.values,
          refs.polygonOutlines,
          previousOffset,
          nextOffset,
          nextExtrudedHeight,
        )
        this._geoJsonHeightOffsets.set(params.layerId, nextOffset)
        if (gs.extrudedHeight !== undefined) {
          this._geoJsonExtrudedHeights.set(params.layerId, gs.extrudedHeight)
        }
      }
      applyThematicLayerStyle(nextStyle, refs.styleEntities ?? ds.entities.values, refs.polygonOutlines)
      if (gs.color) {
        layer.color = gs.color
        if (refs.clusterStyling && refs.clusterStyling.style.color === undefined) {
          refs.clusterStyling.fallbackColor = gs.color
          refs.dataSource.clustering.enabled = false
          refs.dataSource.clustering.enabled = true
        }
      }
      layer.style = nextStyle
      return true
    }

    const imageryStyle = params.imageryStyle
    if (imageryStyle && refs?.imageryLayer) {
      if (!isValidImageryLayerStyle(imageryStyle)) return false
      applyImageryLayerStyle(refs.imageryLayer, imageryStyle)
      this._viewer.scene.requestRender?.()
      return true
    }

    const primitiveStyle = params.primitiveStyle
    if (primitiveStyle && refs?.primitive) {
      if (!isValidPrimitiveLayerStyle(primitiveStyle)) return false
      applyGeoJsonPrimitiveStyle(refs.primitive, primitiveStyle)
      this._viewer.scene.requestRender?.()
      if (primitiveStyle.color) layer.color = primitiveStyle.color
      return true
    }

    // 3D Tiles 样式更新
    const ts = params.tileStyle
    if (ts && refs?.tileset) {
      const styleObj: Record<string, unknown> = {}
      if (ts.color) styleObj.color = ts.color
      if (ts.show) styleObj.show = ts.show
      if (ts.pointSize) styleObj.pointSize = ts.pointSize
      if (ts.meta) Object.assign(styleObj, { meta: ts.meta })
      refs.tileset.style = new Cesium.Cesium3DTileStyle(styleObj)
      if (ts.color) layer.color = ts.color
      return true
    }

    return false
  }

  private getOrderEntry(id: string) {
    const refs = this._cesiumRefs.get(id)
    if (!refs) return undefined
    const { imageryLayers, dataSources, scene } = this._viewer
    const { imageryLayer, dataSource, primitive } = refs
    if (imageryLayer && !this._basemapLayers.includes(imageryLayer)) {
      return this.orderEntry('imagery', imageryLayers, imageryLayer)
    }
    if (dataSource) return this.orderEntry('dataSource', dataSources, dataSource)
    if (primitive) {
      const collection = scene.primitives
      // PrimitiveCollection exposes get(), but no indexOf().
      return this.orderEntry('primitive', collection, primitive, () => {
        for (let index = 0; index < collection.length; index++) {
          if (collection.get(index) === primitive) return index
        }
        return -1
      })
    }
    return undefined
  }

  private orderEntry<T>(
    group: CesiumLayerOrderGroup,
    collection: { indexOf?(item: T): number; raise(item: T): void; lower(item: T): void },
    item: T,
    index = () => collection.indexOf?.(item) ?? -1,
  ) {
    if (typeof collection.raise !== 'function' || typeof collection.lower !== 'function' || index() < 0) return undefined
    return { group, index, raise: () => collection.raise(item), lower: () => collection.lower(item) }
  }

  reorderLayers({ layerIds }: CesiumLayerOrder): void {
    if (!Array.isArray(layerIds) || layerIds.length < 2 || layerIds.length > MAX_MANAGED_LAYERS
      || new Set(layerIds).size !== layerIds.length) throw new Error('Invalid layer order')

    const entries = layerIds.map(id => {
      const entry = this.getOrderEntry(id)
      if (!entry) throw new Error(`Layer cannot be reordered: ${id}`)
      return entry
    })
    if (entries.some(entry => entry.group !== entries[0]!.group)) {
      throw new Error('Layers must belong to the same Cesium collection')
    }

    // layerIds are top-first in the Viewer. Swap only the selected collection
    // slots, leaving basemaps and unmanaged overlays at their original indices.
    const slots = entries.map(entry => entry.index()).sort((a, b) => a - b)
    const desired = [...entries].reverse()
    for (const [position, entry] of desired.entries()) {
      const slot = slots[position]!
      const from = entry.index()
      if (from === slot) continue
      const displaced = entries.find(candidate => candidate.index() === slot)
      if (!displaced) throw new Error('Layer order changed concurrently')
      if (from > slot) {
        for (let index = from; index > slot; index--) entry.lower()
        for (let index = slot + 1; index < from; index++) displaced.raise()
      } else {
        for (let index = from; index < slot; index++) entry.raise()
        for (let index = slot - 1; index > from; index--) displaced.lower()
      }
    }
    this._viewer.scene.requestRender?.()
  }

  listLayers(): LayerInfo[] {
    return this._layers.map(({ id, name, type, visible, color, dataRefId, style, labelField, labelStyle, cluster }) => ({
      id,
      name,
      type,
      visible,
      color,
      ...(dataRefId !== undefined ? { dataRefId } : {}),
      ...(style ? { style: structuredClone(style) } : {}),
      ...(labelField ? { labelField } : {}),
      ...(labelStyle ? { labelStyle: structuredClone(labelStyle) } : {}),
      ...(cluster ? { cluster: structuredClone(cluster) } : {}),
    }))
  }

  /** Viewer tree projection with actual collection order (top first). */
  listOrderedLayers(): LayerInfo[] {
    const layers = this.listLayers()
    const groups = new Map<CesiumLayerOrderGroup, Array<{ slot: number; index: number; layer: LayerInfo }>>()
    layers.forEach((layer, slot) => {
      const entry = this.getOrderEntry(layer.id)
      if (!entry) return
      const group = groups.get(entry.group) ?? []
      group.push({ slot, index: entry.index(), layer: { ...layer, orderGroup: entry.group } })
      groups.set(entry.group, group)
    })
    for (const group of groups.values()) {
      const ordered = [...group].sort((a, b) => b.index - a.index)
      group.forEach(({ slot }, position) => { layers[slot] = ordered[position]!.layer })
    }
    return layers
  }

  getLayerSchema(params: GetLayerSchemaParams): LayerSchemaResult {
    const layer = this._layers.find(l => l.id === params.layerId)
    if (!layer) throw new Error(`Layer not found: ${params.layerId}`)

    const refs = this._cesiumRefs.get(params.layerId)
    const capability = resolveCesiumLayerCapability(layer.type)
    const capabilityResult = capability
      ? {
          capability: {
            id: capability.id,
            label: capability.label,
            controls: capability.controls,
          },
        }
      : {}
    const presentationState = {
      ...(layer.style ? { currentStyle: structuredClone(layer.style) } : {}),
      ...(layer.labelField ? { labelField: layer.labelField } : {}),
      ...(layer.labelStyle ? { labelStyle: structuredClone(layer.labelStyle) } : {}),
    }

    // 3D Tiles: 从已加载瓦片的 feature batch table 中提取字段
    if (refs?.tileset) {
      return {
        ...this._getTilesetSchema(params.layerId, layer.name, refs.tileset),
        ...capabilityResult,
        ...presentationState,
      }
    }

    const ds = refs?.dataSource
    if (!ds) {
      const rawGeoJson = refs?.thematic?.data ?? refs?.heatmap?.data
      const rawSchema = rawGeoJson
        ? inspectGeoJsonPropertySchema(rawGeoJson)
        : { fields: [] as LayerSchemaField[], truncated: false }
      return {
        layerId: params.layerId,
        layerName: layer.name,
        entityCount: refs?.thematic?.featureCount ?? (refs?.entity ? 1 : 0),
        fields: rawSchema.fields,
        truncated: rawSchema.truncated,
        ...capabilityResult,
        ...presentationState,
      }
    }

    const entities = ds.entities.values
    // 从首个有属性的实体中采集字段
    const fieldMap = new Map<string, LayerSchemaField>()
    let truncated = false
    for (const e of entities) {
      if (!e.properties) continue
      for (const name of e.properties.propertyNames) {
        if (fieldMap.has(name)) continue
        if (fieldMap.size >= MAX_LAYER_SCHEMA_FIELDS) {
          truncated = true
          break
        }
        const val = e.properties[name]?.getValue?.(Cesium.JulianDate.now())
        const boundedSample = boundInspectableValue(val, {
          maxArrayItems: 64,
          maxObjectKeys: 64,
          maxStringLength: 2048,
          maxDepth: 3,
        })
        fieldMap.set(name, {
          name,
          type: val === null || val === undefined ? 'unknown' : Array.isArray(val) ? 'array' : typeof val,
          sample: boundedSample.value,
          ...(boundedSample.truncated ? { sampleTruncated: true } : {}),
        })
      }
      // 一旦采集到字段就可以停止（所有实体字段结构一致）
      if (fieldMap.size > 0) break
    }

    return {
      layerId: params.layerId,
      layerName: layer.name,
      entityCount: entities.length,
      fields: Array.from(fieldMap.values()),
      truncated,
      ...capabilityResult,
      ...presentationState,
    }
  }

  private _getTilesetSchema(layerId: string, layerName: string, tileset: Cesium.Cesium3DTileset): LayerSchemaResult {
    const fieldMap = new Map<string, LayerSchemaField>()
    let truncated = false
    const addField = (field: LayerSchemaField): boolean => {
      if (fieldMap.has(field.name)) return true
      if (fieldMap.size >= MAX_LAYER_SCHEMA_FIELDS) {
        truncated = true
        return false
      }
      fieldMap.set(field.name, field)
      return true
    }

    // 方式1：从 tileset.properties（tileset.json 中的 properties 声明）
    const props = (tileset as any).properties
    if (props && typeof props === 'object') {
      for (const key of Object.keys(props)) {
        const meta = props[key]
        const sample = meta?.minimum ?? meta?.maximum ?? undefined
        const boundedSample = boundInspectableValue(sample, {
          maxArrayItems: 64,
          maxObjectKeys: 64,
          maxStringLength: 2048,
          maxDepth: 3,
        })
        if (!addField({
          name: key,
          type: meta?.type ?? (meta?.minimum !== undefined ? 'number' : 'unknown'),
          sample: boundedSample.value,
          ...(boundedSample.truncated ? { sampleTruncated: true } : {}),
        })) break
      }
    }

    // 方式2：从已加载的 root tile content 的 feature batch table
    const root = tileset.root
    if (root?.content && typeof root.content.featuresLength === 'number' && root.content.featuresLength > 0) {
      const feature = root.content.getFeature(0) as Cesium.Cesium3DTileFeature
      if (feature && typeof feature.getPropertyIds === 'function') {
        const ids = feature.getPropertyIds()
        for (const id of ids) {
          if (fieldMap.has(id)) continue
          const val = feature.getProperty(id)
          const boundedSample = boundInspectableValue(val, {
            maxArrayItems: 64,
            maxObjectKeys: 64,
            maxStringLength: 2048,
            maxDepth: 3,
          })
          if (!addField({
            name: id,
            type: val === null || val === undefined ? 'unknown' : Array.isArray(val) ? 'array' : typeof val,
            sample: boundedSample.value,
            ...(boundedSample.truncated ? { sampleTruncated: true } : {}),
          })) break
        }
      }
    }

    // 提取 3D Tiles / Ion 元数据
    const metadata: LayerSchemaResult['metadata'] = {}
    const asset = (tileset as any).asset
    if (asset && typeof asset === 'object') {
      if (asset.version) metadata.assetVersion = String(asset.version)
      if (asset.tilesetVersion) metadata.tilesetVersion = String(asset.tilesetVersion)
    }
    // Cesium Ion 资产 ID（从 IonResource 中提取）
    const resource = (tileset as any).resource ?? (tileset as any)._resource
    if (resource?.ionAssetId) metadata.ionAssetId = resource.ionAssetId
    // 几何误差
    if (tileset.maximumScreenSpaceError != null) metadata.geometricError = tileset.maximumScreenSpaceError
    // 包围球
    if (tileset.boundingSphere) {
      try {
        const center = Cesium.Cartographic.fromCartesian(tileset.boundingSphere.center)
        metadata.boundingSphere = {
          longitude: Cesium.Math.toDegrees(center.longitude),
          latitude: Cesium.Math.toDegrees(center.latitude),
          height: center.height,
          radius: tileset.boundingSphere.radius,
        }
      } catch { /* degenerate bounding sphere */ }
    }
    // extras（tileset.json 中的自定义字段）
    const extras = (tileset as any).extras
    let hasExtras = false
    if (extras && typeof extras === 'object') {
      for (const key in extras) {
        if (!Object.prototype.hasOwnProperty.call(extras, key)) continue
        hasExtras = true
        break
      }
    }
    if (hasExtras) {
      const boundedExtras = boundInspectableValue(extras, {
        maxArrayItems: 64,
        maxObjectKeys: 64,
        maxStringLength: 4096,
        maxDepth: 4,
      })
      metadata.extras = boundedExtras.value as Record<string, unknown>
      if (boundedExtras.truncated) metadata.extrasTruncated = true
    }

    return {
      layerId,
      layerName,
      entityCount: -1, // 3D Tiles 不提供精确实体数
      fields: Array.from(fieldMap.values()),
      truncated,
      metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
    }
  }

  clearAll(): { removedLayers: number; removedEntities: number } {
    const removedLayers = this._layers.length
    // 逐个移除所有已注册图层
    const ids = this._layers.map(l => l.id)
    for (const id of ids) {
      this.removeLayer(id)
    }
    // 清除可能残留的非图层实体
    const removedEntities = this._viewer.entities.values.length
    this._viewer.entities.removeAll()
    this._viewer.dataSources.removeAll(true)
    return { removedLayers, removedEntities }
  }

  /** 更新图层列表引用（供外部响应式框架使用） */
  setLayersRef(layers: LayerInfo[]): void {
    if (layers.length > MAX_MANAGED_LAYERS) {
      throw new Error(`Managed layer limit reached (${MAX_MANAGED_LAYERS})`)
    }
    this._layers = layers
  }

  // ==================== 3D Scene ====================

  /**
   * Install a prepared Cesium tileset before disposing the previous layer.
   * A failed mount or late cancellation must leave the old resource and layer
   * descriptor unchanged, while disposing the orphan candidate.
   */
  private _installTileset(
    layerId: string,
    tileset: Cesium.Cesium3DTileset,
    info: LayerInfo,
    signal?: AbortSignal,
  ): LayerInfo {
    let mountAttempted = false
    try {
      checkOperation(signal)
      this.assertCanRegisterLayer(layerId)
      // Some Cesium wrappers can mutate the collection before throwing.
      // Cleanup must therefore run even when add() never returns.
      mountAttempted = true
      this._viewer.scene.primitives.add(tileset)
      checkOperation(signal)
      this.assertCanRegisterLayer(layerId)
      this.removeLayer(layerId)
      this.registerLayer(info)
      this._cesiumRefs.set(layerId, { tileset })
    } catch (error) {
      if (mountAttempted) {
        try {
          this._viewer.scene.primitives.remove(tileset)
        } catch { /* preserve the original mount/abort error */ }
      }
      discardResource(tileset)
      throw error
    }

    // Camera navigation is not part of the resource commit. A failed flyTo
    // must not report a failed layer load after it was already registered.
    try {
      void Promise.resolve(this._viewer.flyTo(tileset, { duration: 1.5 })).catch(error => {
        console.warn('[cesium-mcp] 3D Tiles camera navigation failed:', error)
      })
    } catch (error) {
      console.warn('[cesium-mcp] 3D Tiles camera navigation failed:', error)
    }
    return info
  }

  async load3dTiles(params: Load3dTilesParams, signal?: AbortSignal): Promise<LayerInfo> {
    checkOperation(signal)
    const { id, name, url, ionAssetId, maximumScreenSpaceError = 16, heightOffset = 0 } = params
    const layerId = id ?? `3dtiles_${Date.now()}`
    const layerName = name ?? '3D Tiles'
    this.assertCanRegisterLayer(layerId)

    if (!url && !ionAssetId) throw new Error('Either "url" or "ionAssetId" must be provided')

    const tileset = await awaitOperation(ionAssetId
      ? Cesium.Cesium3DTileset.fromIonAssetId(ionAssetId, { maximumScreenSpaceError })
      : Cesium.Cesium3DTileset.fromUrl(url!, { maximumScreenSpaceError }), signal, discardResource)
    checkOperation(signal, tileset)

    try {
      if (heightOffset !== 0) {
        const cartographic = Cesium.Cartographic.fromCartesian(tileset.boundingSphere.center)
        const surface = Cesium.Cartesian3.fromRadians(
          cartographic.longitude, cartographic.latitude, 0,
        )
        const offset = Cesium.Cartesian3.fromRadians(
          cartographic.longitude, cartographic.latitude, heightOffset,
        )
        const translation = Cesium.Cartesian3.subtract(offset, surface, new Cesium.Cartesian3())
        tileset.modelMatrix = Cesium.Matrix4.fromTranslation(translation)
      }
    } catch (error) {
      discardResource(tileset)
      throw error
    }

    return this._installTileset(layerId, tileset, {
      id: layerId,
      name: layerName,
      type: '3D Tiles',
      visible: true,
      color: '#8B5CF6',
    }, signal)
  }

  // ==================== addGaussianSplat ====================

  async addGaussianSplat(params: AddGaussianSplatParams, signal?: AbortSignal): Promise<LayerInfo> {
    checkOperation(signal)
    const { id, name, url, maximumScreenSpaceError = 16, show = true } = params
    const layerId = id ?? `gaussian_splat_${Date.now()}`
    const layerName = name ?? '3D Gaussian Splat'
    this.assertCanRegisterLayer(layerId)

    const tileset = await awaitOperation(Cesium.Cesium3DTileset.fromUrl(url, {
      maximumScreenSpaceError,
    }), signal, discardResource)
    checkOperation(signal, tileset)
    try {
      tileset.show = show
    } catch (error) {
      discardResource(tileset)
      throw error
    }
    return this._installTileset(layerId, tileset, {
      id: layerId,
      name: layerName,
      type: '3d-gaussian-splat',
      visible: show,
      color: '#10B981',
    }, signal)
  }

  async loadTerrain(params: LoadTerrainParams, signal?: AbortSignal): Promise<void> {
    checkOperation(signal)
    const { provider, url, cesiumIonAssetId } = params
    let terrain: Cesium.TerrainProvider | undefined
    if (provider === 'flat') {
      terrain = new Cesium.EllipsoidTerrainProvider()
    } else if (provider === 'arcgis') {
      terrain = await awaitOperation(Cesium.ArcGISTiledElevationTerrainProvider.fromUrl(
        'https://elevation3d.arcgis.com/arcgis/rest/services/WorldElevation3D/Terrain3D/ImageServer',
      ), signal, discardResource)
    } else if (provider === 'cesiumion' && cesiumIonAssetId) {
      terrain = await awaitOperation(Cesium.CesiumTerrainProvider.fromIonAssetId(cesiumIonAssetId), signal, discardResource)
    } else if (url) {
      terrain = await awaitOperation(Cesium.CesiumTerrainProvider.fromUrl(url), signal, discardResource)
    }
    checkOperation(signal, terrain)
    if (terrain) this._viewer.scene.terrainProvider = terrain
  }

  async loadImageryService(params: LoadImageryServiceParams, signal?: AbortSignal): Promise<LayerInfo> {
    checkOperation(signal)
    const { id, name, url, ionAssetId, serviceType, layerName, opacity = 1.0 } = params
    const layerId = id ?? `imagery_${Date.now()}`
    this.assertCanRegisterLayer(layerId)

    if (!url && !ionAssetId) throw new Error('Either "url" or "ionAssetId" must be provided')

    let provider: Cesium.ImageryProvider

    if (ionAssetId) {
      provider = await awaitOperation(Cesium.IonImageryProvider.fromAssetId(ionAssetId), signal, discardResource)
      checkOperation(signal, provider)
    } else {
      switch (serviceType) {
        case 'wms':
          provider = new Cesium.WebMapServiceImageryProvider({
            url: url!,
            layers: layerName ?? '',
          })
          break
        case 'wmts':
          provider = new Cesium.WebMapTileServiceImageryProvider({
            url: url!,
            layer: layerName ?? '',
            style: 'default',
            tileMatrixSetID: 'default028mm',
          })
          break
        case 'arcgis_mapserver':
          provider = await awaitOperation(
            Cesium.ArcGisMapServerImageryProvider.fromUrl(url!),
            signal,
            discardResource,
          )
          break
        case 'xyz':
        default:
          provider = new Cesium.UrlTemplateImageryProvider({
            url: url!,
            maximumLevel: 18,
          })
          break
      }
    }

    checkOperation(signal, provider)
    const info: LayerInfo = {
      id: layerId,
      name: name ?? (ionAssetId ? `Ion 影像 (${ionAssetId})` : `影像 (${serviceType})`),
      type: '影像',
      visible: true,
      color: '#06B6D4',
    }

    // Prepare the replacement before disposing the old imagery. Once Cesium has
    // accepted the layer it must either be registered or explicitly removed.
    const imageryLayer = this._viewer.imageryLayers.addImageryProvider(provider)
    try {
      checkOperation(signal)
      this.assertCanRegisterLayer(layerId)
      imageryLayer.alpha = opacity
      this.removeLayer(layerId)
      this.registerLayer(info)
      this._cesiumRefs.set(layerId, { imageryLayer })
      return info
    } catch (error) {
      this._viewer.imageryLayers.remove(imageryLayer, true)
      throw error
    }
  }

  private async installDataSourceLayer(
    layerId: string,
    ds: Cesium.GeoJsonDataSource | Cesium.CzmlDataSource | Cesium.KmlDataSource,
    info: LayerInfo,
    signal?: AbortSignal,
  ): Promise<void> {
    // Cesium's collection add() is asynchronous. Keep the previous layer intact
    // until the new resource is attached and the caller has not been cancelled.
    try {
      await awaitOperation(Promise.resolve(this._viewer.dataSources.add(ds)), signal, () => {
        this._viewer.dataSources.remove(ds, true)
      })
      checkOperation(signal)
      this.assertCanRegisterLayer(layerId)
    } catch (error) {
      this._viewer.dataSources.remove(ds, true)
      throw error
    }
    try {
      this.removeLayer(layerId)
      this.registerLayer(info)
      this._cesiumRefs.set(layerId, { dataSource: ds })
    } catch (error) {
      this._viewer.dataSources.remove(ds, true)
      throw error
    }
  }

  // ==================== CZML DataSource ====================

  async loadCzml(params: LoadCzmlParams, signal?: AbortSignal): Promise<LayerInfo> {
    checkOperation(signal)
    const { id, name, data, url, sourceUri, clampToGround } = params

    if (!data && !url) throw new Error('Either "data" or "url" must be provided')

    const layerId = id ?? `czml_${Date.now()}`
    this.assertCanRegisterLayer(layerId)

    const loadOptions: { sourceUri?: string } = {}
    if (sourceUri) loadOptions.sourceUri = sourceUri

    const ds = await awaitOperation(Cesium.CzmlDataSource.load(url ?? data!, loadOptions), signal, discardResource)
    checkOperation(signal, ds)
    ;(ds as any).__cesiumMcpLayerId = layerId

    const displayName = name || ds.name || (url ? `CZML (${url.split('/').pop()})` : 'CZML Data')

    if (clampToGround) {
      for (const entity of ds.entities.values) {
        if (entity.billboard) {
          entity.billboard.heightReference = new Cesium.ConstantProperty(Cesium.HeightReference.CLAMP_TO_GROUND)
        }
        if (entity.point) {
          entity.point.heightReference = new Cesium.ConstantProperty(Cesium.HeightReference.CLAMP_TO_GROUND)
        }
        if (entity.label) {
          entity.label.heightReference = new Cesium.ConstantProperty(Cesium.HeightReference.CLAMP_TO_GROUND)
        }
        if (entity.model) {
          entity.model.heightReference = new Cesium.ConstantProperty(Cesium.HeightReference.CLAMP_TO_GROUND)
        }
      }
    }

    const info: LayerInfo = {
      id: layerId,
      name: displayName,
      type: 'CZML',
      visible: true,
      color: '#8B5CF6',
    }
    await this.installDataSourceLayer(layerId, ds, info, signal)
    if (params.flyTo !== false) this._viewer.flyTo(ds, { duration: 1.5 })
    return info
  }

  // ==================== KML/KMZ DataSource ====================

  async loadKml(params: LoadKmlParams, signal?: AbortSignal): Promise<LayerInfo> {
    checkOperation(signal)
    const { id, name, url, data, sourceUri, clampToGround } = params

    if (!url && !data) throw new Error('Either "url" or "data" must be provided')

    const layerId = id ?? `kml_${Date.now()}`
    this.assertCanRegisterLayer(layerId)

    const loadOptions: Record<string, unknown> = {
      camera: this._viewer.scene.camera,
      canvas: this._viewer.scene.canvas,
    }
    if (sourceUri) loadOptions.sourceUri = sourceUri
    if (clampToGround) loadOptions.clampToGround = true

    const source = url ?? new Blob([data!], { type: 'application/xml' })
    const ds = await awaitOperation(Cesium.KmlDataSource.load(source, loadOptions), signal, discardResource)
    checkOperation(signal, ds)
    ;(ds as any).__cesiumMcpLayerId = layerId

    const displayName = name || ds.name || (url ? `KML (${url.split('/').pop()})` : 'KML Data')

    const info: LayerInfo = {
      id: layerId,
      name: displayName,
      type: 'KML',
      visible: true,
      color: '#F59E0B',
    }
    await this.installDataSourceLayer(layerId, ds, info, signal)
    if (params.flyTo !== false) this._viewer.flyTo(ds, { duration: 1.5 })
    return info
  }

  // ==================== Basemap ====================

  setBasemap(params: SetBasemapParams): string {
    const basemap = params.basemap ?? 'dark'

    // Custom URL template takes priority
    if (params.url) {
      this.replaceBasemapProviders([
        new Cesium.UrlTemplateImageryProvider({ url: params.url, maximumLevel: 18 }),
      ])
      return params.url
    }

    const tk = params.token ?? ''
    const preset = BASEMAP_PRESETS[basemap] ?? BASEMAP_PRESETS['dark']!
    this.replaceBasemapProviders(
      preset.layers(tk).map(layer => new Cesium.UrlTemplateImageryProvider(layer)),
    )
    if (preset.backgroundColor) {
      this._viewer.scene.backgroundColor = parseColor(preset.backgroundColor)
      this._viewer.scene.globe.baseColor = parseColor(preset.backgroundColor)
    }
    return basemap
  }

  private replaceBasemapProviders(providers: Cesium.ImageryProvider[]): void {
    const nextLayers: Cesium.ImageryLayer[] = []
    try {
      for (const provider of providers) {
        nextLayers.push(this._viewer.imageryLayers.addImageryProvider(provider, nextLayers.length))
      }
    } catch (error) {
      for (const layer of nextLayers) this._viewer.imageryLayers.remove(layer, true)
      throw error
    }

    const previousLayers = this._basemapLayers
    this._basemapLayers = nextLayers
    for (const layer of previousLayers) this._viewer.imageryLayers.remove(layer, true)
  }
}
