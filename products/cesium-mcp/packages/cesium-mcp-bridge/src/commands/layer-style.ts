import * as Cesium from 'cesium'
import { getCesiumLayerStyleConstraint } from 'cesium-mcp-contracts'
import type { CesiumLayerStyleTarget } from 'cesium-mcp-contracts'
import type {
  LayerStyle, ImageryLayerStyle, PrimitiveLayerStyle, HeatmapLayerStyle, ClusterLayerStyle,
  TrajectoryLayerStyle, FlowLayerStyle, BarLayerStyle, PulseLayerStyle, LayerSchemaField,
} from '../types'
import { parseColor } from '../utils'
import { boundInspectableValue } from '../result-bounds'

export const MAX_LAYER_SCHEMA_FIELDS = 256

export const DEFAULT_LAYER_COLOR = '#3B82F6'
// 贴地 polygon 填充比描边更透明，避免压住底图
const POLYGON_FILL_ALPHA_RATIO = 0.4

const IMAGERY_LAYER_STYLE_KEYS = [
  'alpha',
  'brightness',
  'contrast',
  'hue',
  'saturation',
  'gamma',
] as const

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isInRange(value: number, min: number, max: number): boolean {
  return value >= min && value <= max
}

function countThematicStyles(style: LayerStyle): number {
  return [
    style.choropleth !== undefined,
    style.category !== undefined,
    style.randomColor === true,
    style.gradient !== undefined,
  ].filter(Boolean).length
}

export function hasThematicStyle(style: LayerStyle): boolean {
  return countThematicStyles(style) > 0
}

export function isValidLayerStyleForUpdate(style: LayerStyle): boolean {
  if (countThematicStyles(style) > 1) return false
  if (style.opacity !== undefined && (!isFiniteNumber(style.opacity) || !isInRange(style.opacity, 0, 1))) return false
  if (style.fillOpacity !== undefined && (!isFiniteNumber(style.fillOpacity) || !isInRange(style.fillOpacity, 0, 1))) return false
  if (style.outlineWidth !== undefined && (!isFiniteNumber(style.outlineWidth) || !isInRange(style.outlineWidth, 0, 16))) return false
  if (style.pointSize !== undefined && (!isFiniteNumber(style.pointSize) || style.pointSize < 0)) return false
  if (style.strokeWidth !== undefined && (!isFiniteNumber(style.strokeWidth) || style.strokeWidth < 0)) return false
  if (style.heightOffset !== undefined && (!isFiniteNumber(style.heightOffset) || !isInRange(style.heightOffset, -100000, 1000000))) return false
  if (style.extrudedHeight !== undefined && (!isFiniteNumber(style.extrudedHeight) || !isInRange(style.extrudedHeight, 0, 1000000))) return false

  if (style.gradient !== undefined && style.gradient.length !== 2) return false
  if (style.category !== undefined && !style.category.field) return false

  const choropleth = style.choropleth
  if (choropleth) {
    if (!choropleth.field || choropleth.breaks.length < 1) return false
    const intervalMode = choropleth.colors.length === choropleth.breaks.length - 1
    const thresholdMode = choropleth.colors.length === choropleth.breaks.length + 1
    if (!intervalMode && !thresholdMode) return false
    for (let i = 0; i < choropleth.breaks.length; i++) {
      const current = choropleth.breaks[i]!
      if (!isFiniteNumber(current)) return false
      if (i > 0 && current <= choropleth.breaks[i - 1]!) return false
    }
  }

  return true
}

function offsetCartesian(position: Cesium.Cartesian3, deltaHeight: number): Cesium.Cartesian3 {
  if (deltaHeight === 0) return position
  const cartographic = Cesium.Cartographic.fromCartesian(position)
  return Cesium.Cartesian3.fromRadians(
    cartographic.longitude,
    cartographic.latitude,
    cartographic.height + deltaHeight,
  )
}

function shiftedPositions(
  property: Cesium.Property | undefined,
  deltaHeight: number,
): Cesium.Cartesian3[] | undefined {
  const positions = property?.getValue(Cesium.JulianDate.now()) as Cesium.Cartesian3[] | undefined
  if (!positions?.length) return undefined
  return positions.map(position => offsetCartesian(position, deltaHeight))
}

export function applyGeoJsonHeightStyle(
  entities: Cesium.Entity[],
  polygonOutlines: Map<Cesium.Entity, Cesium.Entity[]> | undefined,
  previousOffset: number,
  nextOffset: number,
  extrudedHeight: number | undefined,
) {
  const delta = nextOffset - previousOffset
  const elevated = nextOffset !== 0
  const heightReference = elevated || (extrudedHeight ?? 0) > 0
    ? Cesium.HeightReference.NONE
    : Cesium.HeightReference.CLAMP_TO_GROUND

  for (const entity of entities) {
    if (entity.position && delta !== 0) {
      const current = entity.position.getValue(Cesium.JulianDate.now())
      if (current) entity.position = new Cesium.ConstantPositionProperty(offsetCartesian(current, delta))
    }
    if (entity.billboard) {
      entity.billboard.heightReference = new Cesium.ConstantProperty(heightReference) as any
    }
    if (entity.point) {
      entity.point.heightReference = new Cesium.ConstantProperty(heightReference)
    }
    if (entity.label) {
      entity.label.heightReference = new Cesium.ConstantProperty(heightReference)
    }
    if (entity.polyline) {
      if (delta !== 0) {
        const positions = shiftedPositions(entity.polyline.positions, delta)
        if (positions) entity.polyline.positions = new Cesium.ConstantProperty(positions)
      }
      entity.polyline.clampToGround = new Cesium.ConstantProperty(!elevated)
    }
    if (entity.polygon) {
      entity.polygon.height = new Cesium.ConstantProperty(nextOffset)
      entity.polygon.heightReference = new Cesium.ConstantProperty(heightReference)
      if (extrudedHeight !== undefined) {
        entity.polygon.extrudedHeight = extrudedHeight > 0
          ? new Cesium.ConstantProperty(nextOffset + extrudedHeight)
          : undefined
      }
      const outlines = polygonOutlines?.get(entity)
      if (outlines) {
        for (const outline of outlines) {
          if (!outline.polyline) continue
          if (delta !== 0) {
            const positions = shiftedPositions(outline.polyline.positions, delta)
            if (positions) outline.polyline.positions = new Cesium.ConstantProperty(positions)
          }
          outline.polyline.clampToGround = new Cesium.ConstantProperty(!elevated)
        }
      }
    }
  }
}

export function applyBasicLayerStyle(
  entities: Cesium.Entity[],
  style: LayerStyle,
  fallbackColor: string,
  polygonOutlines?: Map<Cesium.Entity, Cesium.Entity[]>,
) {
  const baseColor = parseColor(style.color ?? fallbackColor)
  const baseAlpha = style.opacity ?? baseColor.alpha
  const updatesEntityColor = style.color !== undefined || style.opacity !== undefined
  const fillColor = updatesEntityColor ? baseColor.withAlpha(baseAlpha) : undefined
  const updatesPolygonFill = updatesEntityColor || style.fillOpacity !== undefined
  const polygonFillAlpha = style.fillOpacity ?? baseAlpha * POLYGON_FILL_ALPHA_RATIO
  const polygonFillColor = updatesPolygonFill
    ? baseColor.withAlpha(polygonFillAlpha)
    : undefined
  const updatesOutlineColor = style.outlineColor !== undefined
    || style.color !== undefined
    || style.opacity !== undefined
  const outlineBase = parseColor(style.outlineColor ?? style.color ?? fallbackColor)
  const outlineColor = updatesOutlineColor
    ? outlineBase.withAlpha(style.opacity ?? outlineBase.alpha)
    : undefined
  const polygonOutlineWidth = style.outlineWidth ?? style.strokeWidth

  // 同一图层所有实体共用样式值，材质/属性实例只构造一次复用
  const lineMaterial = fillColor ? new Cesium.ColorMaterialProperty(fillColor) : undefined
  const fillMaterial = polygonFillColor ? new Cesium.ColorMaterialProperty(polygonFillColor) : undefined
  const fillColorProp = fillColor ? new Cesium.ConstantProperty(fillColor) : undefined
  const strokeWidthProp = style.strokeWidth !== undefined ? new Cesium.ConstantProperty(style.strokeWidth) : undefined
  const billboardSizeProp = style.pointSize !== undefined ? new Cesium.ConstantProperty(style.pointSize * 2) : undefined
  const pointSizeProp = style.pointSize !== undefined ? new Cesium.ConstantProperty(style.pointSize) : undefined

  for (const entity of entities) {
    if (entity.polyline) {
      if (lineMaterial) entity.polyline.material = lineMaterial
      if (strokeWidthProp) entity.polyline.width = strokeWidthProp
    }
    if (entity.polygon) {
      if (fillMaterial) {
        entity.polygon.material = fillMaterial
      }
      if (outlineColor) entity.polygon.outlineColor = new Cesium.ConstantProperty(outlineColor)
      syncPolygonOutlines(entity, outlineColor ?? fillColor, polygonOutlineWidth, polygonOutlines)
    }
    if (entity.billboard) {
      if (fillColorProp) entity.billboard.color = fillColorProp as any
      if (billboardSizeProp) {
        entity.billboard.width = billboardSizeProp as any
        entity.billboard.height = billboardSizeProp as any
      }
    }
    if (entity.point) {
      if (fillColorProp) entity.point.color = fillColorProp
      if (pointSizeProp) entity.point.pixelSize = pointSizeProp
    }
  }
}

export function applyThematicLayerStyle(
  style: LayerStyle,
  entities: Cesium.Entity[],
  polygonOutlines?: Map<Cesium.Entity, Cesium.Entity[]>,
) {
  const opacity = style.opacity ?? 0.6
  const choropleth = style.choropleth
  if (choropleth) {
    applyChoroplethStyle(entities, choropleth.field, choropleth.breaks, choropleth.colors, opacity, polygonOutlines)
    return
  }

  const category = style.category
  if (category) {
    applyCategoryStyle(entities, category.field, category.colors, opacity, polygonOutlines)
    return
  }

  if (style.randomColor) {
    applyRandomColorStyle(entities, opacity, polygonOutlines)
    return
  }

  if (style.gradient) {
    applyGradientStyle(entities, style.gradient, opacity, polygonOutlines)
  }
}

export function isValidImageryLayerStyle(style: ImageryLayerStyle): boolean {
  const hasField = IMAGERY_LAYER_STYLE_KEYS.some(key => style[key] !== undefined)
  if (!hasField) return false

  for (const key of IMAGERY_LAYER_STYLE_KEYS) {
    const value = style[key]
    if (value === undefined) continue
    if (!isFiniteNumber(value)) return false
    if (key === 'alpha' && !isInRange(value, 0, 1)) return false
  }

  return true
}

export function applyImageryLayerStyle(layer: Cesium.ImageryLayer, style: ImageryLayerStyle) {
  for (const key of IMAGERY_LAYER_STYLE_KEYS) {
    const value = style[key]
    if (value !== undefined) {
      (layer as any)[key] = value
    }
  }
}

export function isValidPrimitiveLayerStyle(style: PrimitiveLayerStyle): boolean {
  const hasField = [
    style.color,
    style.opacity,
    style.outlineColor,
    style.outlineWidth,
    style.pointSize,
    style.lineWidth,
  ].some(value => value !== undefined)
  if (!hasField) return false
  if (style.opacity !== undefined && (!isFiniteNumber(style.opacity) || !isInRange(style.opacity, 0, 1))) return false
  if (style.outlineWidth !== undefined && (!isFiniteNumber(style.outlineWidth) || !isInRange(style.outlineWidth, 0, 255))) return false
  if (style.pointSize !== undefined && (!isFiniteNumber(style.pointSize) || !isInRange(style.pointSize, 0, 255))) return false
  if (style.lineWidth !== undefined && (!isFiniteNumber(style.lineWidth) || !isInRange(style.lineWidth, 0, 255))) return false
  return true
}

export function isValidHeatmapLayerStyle(style: HeatmapLayerStyle): boolean {
  const values = [
    style.radius,
    style.gradient,
    style.blur,
    style.maxOpacity,
    style.minOpacity,
    style.resolution,
    style.intensity,
    style.cellSize,
  ]
  if (!values.some(value => value !== undefined)) return false
  if (style.gradient !== undefined) {
    const entries = Object.entries(style.gradient)
    if (entries.length < 2 || entries.length > 16) return false
    for (const [offset, color] of entries) {
      const numericOffset = Number(offset)
      if (!Number.isFinite(numericOffset) || numericOffset < 0 || numericOffset > 1) return false
      if (typeof color !== 'string' || !color.trim()) return false
    }
  }
  if (style.radius !== undefined && !isValidCapabilityNumber('heatmapStyle', 'radius', style.radius)) return false
  if (style.blur !== undefined && !isValidCapabilityNumber('heatmapStyle', 'blur', style.blur)) return false
  if (style.maxOpacity !== undefined && !isValidCapabilityNumber('heatmapStyle', 'maxOpacity', style.maxOpacity)) return false
  if (style.minOpacity !== undefined && !isValidCapabilityNumber('heatmapStyle', 'minOpacity', style.minOpacity)) return false
  if (style.resolution !== undefined && !isValidCapabilityNumber('heatmapStyle', 'resolution', style.resolution)) return false
  if (style.intensity !== undefined && !isValidCapabilityNumber('heatmapStyle', 'intensity', style.intensity)) return false
  if (style.cellSize !== undefined && !isValidCapabilityNumber('heatmapStyle', 'cellSize', style.cellSize)) return false
  return true
}

export function isValidClusterLayerStyle(style: ClusterLayerStyle): boolean {
  if (
    style.pixelRange === undefined
    && style.minimumClusterSize === undefined
    && style.color === undefined
    && style.pointSize === undefined
    && style.outlineColor === undefined
    && style.outlineWidth === undefined
    && style.labelColor === undefined
    && style.labelScale === undefined
  ) return false
  if (style.pixelRange !== undefined && !isValidCapabilityNumber('clusterStyle', 'pixelRange', style.pixelRange)) return false
  if (
    style.minimumClusterSize !== undefined
    && !isValidCapabilityNumber('clusterStyle', 'minimumClusterSize', style.minimumClusterSize)
  ) return false
  if (style.color !== undefined && (!style.color.trim())) return false
  if (style.outlineColor !== undefined && (!style.outlineColor.trim())) return false
  if (style.labelColor !== undefined && (!style.labelColor.trim())) return false
  if (style.pointSize !== undefined && !isValidCapabilityNumber('clusterStyle', 'pointSize', style.pointSize)) return false
  if (style.outlineWidth !== undefined && !isValidCapabilityNumber('clusterStyle', 'outlineWidth', style.outlineWidth)) return false
  if (style.labelScale !== undefined && !isValidCapabilityNumber('clusterStyle', 'labelScale', style.labelScale)) return false
  return true
}

export function isValidTrajectoryLayerStyle(style: TrajectoryLayerStyle): boolean {
  if (
    style.color === undefined
    && style.pointSize === undefined
    && style.lineWidth === undefined
    && style.glowPower === undefined
  ) return false
  if (style.pointSize !== undefined && !isValidCapabilityNumber('trajectoryStyle', 'pointSize', style.pointSize)) return false
  if (style.lineWidth !== undefined && !isValidCapabilityNumber('trajectoryStyle', 'lineWidth', style.lineWidth)) return false
  if (style.glowPower !== undefined && !isValidCapabilityNumber('trajectoryStyle', 'glowPower', style.glowPower)) return false
  return true
}

export function isValidCapabilityStyle(
  target: CesiumLayerStyleTarget,
  style: FlowLayerStyle | BarLayerStyle | PulseLayerStyle,
): boolean {
  const entries = Object.entries(style)
  if (!entries.length) return false
  for (const [key, value] of entries) {
    if (value === undefined) continue
    const constraint = getCesiumLayerStyleConstraint(target, key)
    if (!constraint) return false
    if (constraint.input === 'color') {
      if (typeof value !== 'string' || !value.trim()) return false
      continue
    }
    if (typeof value !== 'number' || !isFiniteNumber(value)) return false
    if (constraint.integer && !Number.isInteger(value)) return false
    if (constraint.min !== undefined && value < constraint.min) return false
    if (constraint.max !== undefined && value > constraint.max) return false
  }
  return true
}

function isValidCapabilityNumber(
  target: CesiumLayerStyleTarget,
  key: string,
  value: number,
): boolean {
  const constraint = getCesiumLayerStyleConstraint(target, key)
  if (!constraint || !isFiniteNumber(value)) return false
  if (constraint.integer && !Number.isInteger(value)) return false
  if (constraint.min !== undefined && value < constraint.min) return false
  if (constraint.max !== undefined && value > constraint.max) return false
  return true
}

export function applyGeoJsonPrimitiveStyle(primitive: any, style: PrimitiveLayerStyle) {
  const C = Cesium as any
  if (primitive.points && C.BufferPoint && C.BufferPointMaterial) {
    applyPrimitiveCollectionStyle(
      primitive.points,
      new C.BufferPoint(),
      new C.BufferPointMaterial(),
      style,
      'point',
    )
  }
  if (primitive.polylines && C.BufferPolyline && C.BufferPolylineMaterial) {
    applyPrimitiveCollectionStyle(
      primitive.polylines,
      new C.BufferPolyline(),
      new C.BufferPolylineMaterial(),
      style,
      'polyline',
    )
  }
  if (primitive.polygons && C.BufferPolygon && C.BufferPolygonMaterial) {
    applyPrimitiveCollectionStyle(
      primitive.polygons,
      new C.BufferPolygon(),
      new C.BufferPolygonMaterial(),
      style,
      'polygon',
    )
  }
}

function applyPrimitiveCollectionStyle(
  collection: any,
  element: any,
  material: any,
  style: PrimitiveLayerStyle,
  target: 'point' | 'polyline' | 'polygon',
) {
  const color = style.color ? parseColor(style.color) : undefined
  const outlineColor = style.outlineColor ? parseColor(style.outlineColor) : undefined
  const count = collection.primitiveCount ?? 0

  for (let i = 0; i < count; i++) {
    collection.get(i, element)
    element.getMaterial(material)

    if (color) {
      material.color = color.withAlpha(style.opacity ?? color.alpha)
    } else if (style.opacity !== undefined && material.color) {
      material.color = material.color.withAlpha(style.opacity)
    }
    if (outlineColor) material.outlineColor = outlineColor
    if (style.outlineWidth !== undefined) material.outlineWidth = style.outlineWidth
    if (target === 'point' && style.pointSize !== undefined) material.size = style.pointSize
    if (target === 'polyline' && style.lineWidth !== undefined) material.width = style.lineWidth

    element.setMaterial(material)
  }
}

export function applyChoroplethStyle(
  entities: Cesium.Entity[],
  field: string,
  breaks: number[],
  colors: string[],
  opacity: number,
  polygonOutlines?: Map<Cesium.Entity, Cesium.Entity[]>,
) {
  const fillColors = colors.map(c => parseColor(c ?? DEFAULT_LAYER_COLOR).withAlpha(opacity))
  const strokeColor = parseColor('#333333').withAlpha(0.6)
  const thresholdMode = colors.length === breaks.length + 1
  for (const entity of entities) {
    const props = entity.properties
    if (!props) continue
    const raw = props[field]?.getValue(Cesium.JulianDate.now())
    const val = typeof raw === 'number' ? raw : parseFloat(raw)
    if (isNaN(val)) continue

    let classIdx = colors.length - 1
    if (thresholdMode) {
      for (let i = 0; i < breaks.length; i++) {
        if (val <= breaks[i]!) {
          classIdx = i
          break
        }
      }
    } else {
      for (let i = 1; i < breaks.length; i++) {
        if (val <= breaks[i]!) {
          classIdx = Math.min(i - 1, colors.length - 1)
          break
        }
      }
    }
    applyColorToEntity(entity, fillColors[classIdx]!, strokeColor, polygonOutlines)
  }
}

// 聚类/分类着色的默认调色板（12色，对色觉友好）
const CATEGORY_PALETTE = [
  '#3B82F6', '#EF4444', '#10B981', '#F59E0B', '#8B5CF6',
  '#EC4899', '#06B6D4', '#F97316', '#6366F1', '#14B8A6',
  '#E11D48', '#84CC16',
]

function getCategoryIndex(raw: unknown, categoryIndexes: Map<string, number>): number {
  if (raw === undefined || raw === null) return -1
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.trunc(raw)

  const text = String(raw).trim()
  if (!text) return -1

  const numeric = Number(text)
  if (Number.isFinite(numeric)) return Math.trunc(numeric)

  if (!categoryIndexes.has(text)) {
    categoryIndexes.set(text, categoryIndexes.size)
  }
  return categoryIndexes.get(text)!
}

export function applyCategoryStyle(
  entities: Cesium.Entity[],
  field: string,
  customColors: string[] | undefined,
  opacity: number,
  polygonOutlines?: Map<Cesium.Entity, Cesium.Entity[]>,
) {
  const palette = customColors?.length ? customColors : CATEGORY_PALETTE
  const fillColors = palette.map(c => parseColor(c).withAlpha(opacity))
  const strokeColors = palette.map(c => parseColor(c).withAlpha(Math.min(opacity + 0.2, 1)))
  const noiseFill = parseColor('#6B7280').withAlpha(opacity)
  const noiseStroke = parseColor('#6B7280').withAlpha(Math.min(opacity + 0.2, 1))
  const categoryIndexes = new Map<string, number>()
  for (const entity of entities) {
    const props = entity.properties
    if (!props) continue
    const raw = props[field]?.getValue(Cesium.JulianDate.now())
    const val = getCategoryIndex(raw, categoryIndexes)
    // -1 (DBSCAN 噪声点) → 灰色
    const idx = val < 0 ? -1 : val % palette.length
    const fillColor = idx < 0 ? noiseFill : fillColors[idx]!
    const strokeColor = idx < 0 ? noiseStroke : strokeColors[idx]!

    applyColorToEntity(entity, fillColor, strokeColor, polygonOutlines)
  }
}

export function applyRandomColorStyle(
  entities: Cesium.Entity[],
  opacity: number,
  polygonOutlines?: Map<Cesium.Entity, Cesium.Entity[]>,
) {
  for (const entity of entities) {
    const hue = Math.random()
    const sat = 0.5 + Math.random() * 0.4
    const light = 0.4 + Math.random() * 0.25
    const fillColor = Cesium.Color.fromHsl(hue, sat, light, opacity)
    const strokeColor = Cesium.Color.fromHsl(hue, sat, light, Math.min(opacity + 0.3, 1))
    applyColorToEntity(entity, fillColor, strokeColor, polygonOutlines)
  }
}

export function applyGradientStyle(
  entities: Cesium.Entity[],
  gradient: [string, string],
  opacity: number,
  polygonOutlines?: Map<Cesium.Entity, Cesium.Entity[]>,
) {
  const startColor = parseColor(gradient[0])
  const endColor = parseColor(gradient[1])
  const total = Math.max(entities.length - 1, 1)
  for (let i = 0; i < entities.length; i++) {
    const t = i / total
    const r = startColor.red + (endColor.red - startColor.red) * t
    const g = startColor.green + (endColor.green - startColor.green) * t
    const b = startColor.blue + (endColor.blue - startColor.blue) * t
    const fillColor = new Cesium.Color(r, g, b, opacity)
    const strokeColor = new Cesium.Color(r, g, b, Math.min(opacity + 0.3, 1))
    applyColorToEntity(entities[i]!, fillColor, strokeColor, polygonOutlines)
  }
}

function applyColorToEntity(
  entity: Cesium.Entity,
  fillColor: Cesium.Color,
  strokeColor: Cesium.Color,
  polygonOutlines?: Map<Cesium.Entity, Cesium.Entity[]>,
) {
  if (entity.polygon) {
    entity.polygon.material = new Cesium.ColorMaterialProperty(fillColor)
    entity.polygon.outlineColor = new Cesium.ConstantProperty(strokeColor)
    syncPolygonOutlines(entity, strokeColor, undefined, polygonOutlines)
  } else if (entity.polyline) {
    entity.polyline.material = new Cesium.ColorMaterialProperty(fillColor)
  } else if (entity.point) {
    entity.point.color = new Cesium.ConstantProperty(fillColor)
  } else if (entity.billboard) {
    entity.billboard.color = new Cesium.ConstantProperty(fillColor)
  }
}

function syncPolygonOutlines(
  entity: Cesium.Entity,
  strokeColor: Cesium.Color | undefined,
  strokeWidth: number | undefined,
  polygonOutlines?: Map<Cesium.Entity, Cesium.Entity[]>,
) {
  const outlines = polygonOutlines?.get(entity)
  if (!outlines) return

  for (const outline of outlines) {
    if (!outline.polyline) continue
    if (strokeColor) outline.polyline.material = new Cesium.ColorMaterialProperty(strokeColor)
    if (strokeWidth !== undefined) outline.polyline.width = new Cesium.ConstantProperty(strokeWidth)
  }
}

export function inspectGeoJsonPropertySchema(
  geoJson: Record<string, unknown>,
): { fields: LayerSchemaField[]; truncated: boolean } {
  const features = Array.isArray(geoJson.features) ? geoJson.features : []
  const fieldMap = new Map<string, LayerSchemaField>()
  let truncated = false

  for (const feature of features) {
    if (!feature || typeof feature !== 'object' || Array.isArray(feature)) continue
    const properties = (feature as Record<string, unknown>).properties
    if (!properties || typeof properties !== 'object' || Array.isArray(properties)) continue
    for (const [name, value] of Object.entries(properties as Record<string, unknown>)) {
      if (fieldMap.has(name)) continue
      if (fieldMap.size >= MAX_LAYER_SCHEMA_FIELDS) {
        truncated = true
        break
      }
      const boundedSample = boundInspectableValue(value, {
        maxArrayItems: 64,
        maxObjectKeys: 64,
        maxStringLength: 2048,
        maxDepth: 3,
      })
      fieldMap.set(name, {
        name,
        type: value === null || value === undefined
          ? 'unknown'
          : Array.isArray(value)
            ? 'array'
            : typeof value,
        sample: boundedSample.value,
        ...(boundedSample.truncated ? { sampleTruncated: true } : {}),
      })
    }
    if (truncated) break
  }

  return {
    fields: Array.from(fieldMap.values()),
    truncated,
  }
}

export function detectGeometryType(geojson: Record<string, unknown>): string {
  const features = (geojson as any)?.features
  if (!features?.length) return '未知'
  const kinds = new Set<string>()
  for (const feature of features) {
    const t: string = feature?.geometry?.type ?? ''
    if (t.includes('Point')) kinds.add('点')
    else if (t.includes('Line')) kinds.add('线')
    else if (t.includes('Polygon')) kinds.add('面')
    else if (t) kinds.add(t)
  }
  if (kinds.size === 0) return '未知'
  if (kinds.size > 1) return '混合'
  return [...kinds][0]!
}

export function detectGeometryTypeFromDataSource(ds: Cesium.GeoJsonDataSource): string {
  const entities = ds.entities.values
  if (!entities.length) return '未知'
  const kinds = new Set<string>()
  for (const e of entities) {
    if (e.point || e.billboard) kinds.add('点')
    if (e.polyline) kinds.add('线')
    if (e.polygon) kinds.add('面')
  }
  if (kinds.size === 0) return '未知'
  if (kinds.size > 1) return '混合'
  return [...kinds][0]!
}

/** 生成圆点 canvas 图片（用于替换默认 pin 图标） */
export function createCircleImage(size: number, cssColor: string, alpha: number): HTMLCanvasElement {
  const dpr = Math.min(window.devicePixelRatio || 1, 2)
  const px = Math.round(size * dpr)
  const canvas = document.createElement('canvas')
  canvas.width = px
  canvas.height = px
  const ctx = canvas.getContext('2d')!
  const r = px / 2
  // 填充
  ctx.beginPath()
  ctx.arc(r, r, r - 2 * dpr, 0, Math.PI * 2)
  const c = parseColor(cssColor).withAlpha(alpha)
  ctx.fillStyle = `rgba(${Math.round(c.red * 255)},${Math.round(c.green * 255)},${Math.round(c.blue * 255)},${c.alpha})`
  ctx.fill()
  // 白色描边
  ctx.strokeStyle = 'rgba(255,255,255,0.9)'
  ctx.lineWidth = 1.5 * dpr
  ctx.stroke()
  return canvas
}
