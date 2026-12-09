export type CesiumLayerStyleTarget =
  | 'layerStyle'
  | 'imageryStyle'
  | 'primitiveStyle'
  | 'labelStyle'
  | 'tileStyle'
  | 'heatmapStyle'
  | 'clusterStyle'
  | 'trajectoryStyle'
  | 'flowStyle'
  | 'barStyle'
  | 'pulseStyle'
  | 'symbolStyle'
  | 'extrusionStyle'

export type CesiumLayerStyleTransform = 'identity' | 'number' | 'boolean' | 'tileColor' | 'stringNumber'

export interface CesiumLayerStyleControl {
  label: string
  key: string
  input: 'color' | 'number' | 'range' | 'checkbox' | 'gradient'
  defaultValue: string | number | boolean | Record<string, string>
  target: CesiumLayerStyleTarget
  paramKey?: string
  min?: number
  max?: number
  step?: number
  integer?: boolean
  transform?: CesiumLayerStyleTransform
}

export interface CesiumLayerCapability {
  id: string
  label: string
  exact?: string[]
  includes?: string[]
  controls: CesiumLayerStyleControl[]
}

export interface CesiumLayerStyleConstraint {
  input: CesiumLayerStyleControl['input']
  min?: number
  max?: number
  integer?: boolean
}

const color = (
  label: string,
  target: CesiumLayerStyleTarget,
  paramKey = 'color',
  transform: CesiumLayerStyleTransform = 'identity',
  key = paramKey,
): CesiumLayerStyleControl => ({
  label,
  key,
  input: 'color',
  defaultValue: '#3B82F6',
  target,
  paramKey,
  transform,
})

const numeric = (
  label: string,
  key: string,
  target: CesiumLayerStyleTarget,
  defaultValue: number,
  min: number,
  max: number,
  step: number,
  input: 'number' | 'range' = 'number',
  paramKey = key,
  transform: CesiumLayerStyleTransform = 'number',
  integer = false,
): CesiumLayerStyleControl => ({
  label,
  key,
  input,
  defaultValue,
  target,
  paramKey,
  min,
  max,
  step,
  ...(integer ? { integer: true } : {}),
  transform,
})

const booleanControl = (
  label: string,
  key: string,
  target: CesiumLayerStyleTarget,
  defaultValue: boolean,
  paramKey = key,
): CesiumLayerStyleControl => ({
  label,
  key,
  input: 'checkbox',
  defaultValue,
  target,
  paramKey,
  transform: 'boolean',
})

const opacity = (
  target: CesiumLayerStyleTarget,
  paramKey = 'opacity',
): CesiumLayerStyleControl => numeric(
  '透明度',
  'opacity',
  target,
  0.6,
  0,
  1,
  0.05,
  'range',
  paramKey,
)

const heightOffset = numeric(
  '离地高度 (m)',
  'heightOffset',
  'layerStyle',
  0,
  -100000,
  1000000,
  1,
)

const extrusion = numeric(
  '拉伸高度 (m)',
  'extrudedHeight',
  'layerStyle',
  0,
  0,
  1000000,
  1,
)

const vectorBase = [
  color('颜色', 'layerStyle'),
  opacity('layerStyle'),
]

const heatmapOpacityControls = [
  numeric('最大透明度', 'maxOpacity', 'heatmapStyle', 0.8, 0, 1, 0.05, 'range'),
  numeric('最小透明度', 'minOpacity', 'heatmapStyle', 0, 0, 1, 0.05, 'range'),
  numeric('纹理分辨率', 'resolution', 'heatmapStyle', 1024, 64, 4096, 64, 'number', 'resolution', 'number', true),
]

const heatmapGradient = (): CesiumLayerStyleControl => ({
  label: '色带',
  key: 'gradient',
  input: 'gradient',
  defaultValue: {
    0: '#2563EB',
    0.25: '#06B6D4',
    0.5: '#22C55E',
    0.75: '#FACC15',
    1: '#EF4444',
  },
  target: 'heatmapStyle',
  paramKey: 'gradient',
})

export const cesiumLayerCapabilities: CesiumLayerCapability[] = [
  {
    id: 'cluster',
    label: '聚合点',
    exact: ['聚合点'],
    includes: ['cluster'],
    controls: [
      ...vectorBase,
      numeric('点大小', 'pointSize', 'layerStyle', 8, 1, 128, 1),
      heightOffset,
      numeric('聚合半径', 'pixelRange', 'clusterStyle', 48, 1, 512, 1),
      numeric('最小聚合数', 'minimumClusterSize', 'clusterStyle', 3, 2, 100000, 1, 'number', 'minimumClusterSize', 'number', true),
      color('聚合颜色', 'clusterStyle', 'color', 'identity', 'clusterColor'),
      numeric('聚合点大小', 'clusterPointSize', 'clusterStyle', 34, 12, 96, 1, 'number', 'pointSize'),
      color('聚合描边', 'clusterStyle', 'outlineColor', 'identity', 'clusterOutlineColor'),
      numeric('聚合描边宽度', 'clusterOutlineWidth', 'clusterStyle', 2, 0, 12, 0.5, 'number', 'outlineWidth'),
      color('聚合文字颜色', 'clusterStyle', 'labelColor', 'identity', 'clusterLabelColor'),
      numeric('聚合文字缩放', 'clusterLabelScale', 'clusterStyle', 1, 0.5, 3, 0.1, 'range', 'labelScale'),
    ],
  },
  {
    id: 'kernel-heatmap',
    label: '连续热力',
    exact: ['热力图'],
    includes: ['kernel heatmap'],
    controls: [
      numeric('影响半径', 'radius', 'heatmapStyle', 30, 1, 500, 1),
      numeric('模糊度', 'blur', 'heatmapStyle', 0.85, 0, 1, 0.05, 'range'),
      numeric('强度', 'intensity', 'heatmapStyle', 1, 0.01, 20, 0.05),
      heatmapGradient(),
      ...heatmapOpacityControls,
    ],
  },
  {
    id: 'grid-heatmap',
    label: '网格热力',
    exact: ['网格热力'],
    includes: ['grid heatmap'],
    controls: [
      numeric('单元尺寸', 'cellSize', 'heatmapStyle', 36, 6, 256, 1),
      numeric('强度', 'intensity', 'heatmapStyle', 1, 0.01, 20, 0.05),
      heatmapGradient(),
      ...heatmapOpacityControls,
    ],
  },
  {
    id: 'hex-heatmap',
    label: '蜂窝热力',
    exact: ['蜂窝热力'],
    includes: ['hex heatmap', 'hexbin'],
    controls: [
      numeric('单元尺寸', 'cellSize', 'heatmapStyle', 36, 6, 256, 1),
      numeric('强度', 'intensity', 'heatmapStyle', 1, 0.01, 20, 0.05),
      heatmapGradient(),
      ...heatmapOpacityControls,
    ],
  },
  {
    id: 'imagery',
    label: '影像图层',
    exact: ['影像', 'imagery'],
    includes: ['影像', 'imagery'],
    controls: [
      numeric('透明度', 'opacity', 'imageryStyle', 1, 0, 1, 0.05, 'range', 'alpha'),
      numeric('亮度', 'brightness', 'imageryStyle', 1, 0, 3, 0.1),
      numeric('对比度', 'contrast', 'imageryStyle', 1, 0, 3, 0.1),
      numeric('色相', 'hue', 'imageryStyle', 0, -3.14, 3.14, 0.05),
      numeric('饱和度', 'saturation', 'imageryStyle', 1, 0, 3, 0.1),
      numeric('Gamma', 'gamma', 'imageryStyle', 1, 0.1, 3, 0.1),
    ],
  },
  {
    id: 'label',
    label: '标注图层',
    exact: ['标注', 'label'],
    includes: ['标注', 'label'],
    controls: [
      color('颜色', 'labelStyle', 'fillColor'),
      color('描边颜色', 'labelStyle', 'outlineColor', 'identity', 'outlineColor'),
      numeric('缩放', 'scale', 'labelStyle', 1, 0.1, 10, 0.1),
      numeric('字号', 'fontSize', 'labelStyle', 14, 8, 96, 1),
      numeric('描边宽度', 'outlineWidth', 'labelStyle', 2, 0, 16, 1),
      booleanControl('显示背景', 'showBackground', 'labelStyle', false),
      color('背景颜色', 'labelStyle', 'backgroundColor', 'identity', 'backgroundColor'),
    ],
  },
  {
    id: 'flow-line',
    label: '飞线',
    exact: ['飞线'],
    includes: ['flow line', 'flowline'],
    controls: [
      color('颜色', 'flowStyle'),
      numeric('线宽', 'width', 'flowStyle', 3, 1, 20, 0.5),
      numeric('发光强度', 'glowPower', 'flowStyle', 0.25, 0, 1, 0.05, 'range'),
      numeric('弧高 (m)', 'arcHeight', 'flowStyle', 12000, 0, 1000000, 100),
      numeric('流动速度', 'speed', 'flowStyle', 0.35, 0, 5, 0.05),
      numeric('流动点大小', 'pointSize', 'flowStyle', 7, 1, 64, 1),
    ],
  },
  {
    id: 'od-flow',
    label: 'OD 迁徙线',
    exact: ['OD 迁徙线'],
    includes: ['od flow', 'migration line'],
    controls: [
      color('颜色', 'flowStyle'),
      numeric('线宽', 'width', 'flowStyle', 3, 1, 20, 0.5),
      numeric('发光强度', 'glowPower', 'flowStyle', 0.3, 0, 1, 0.05, 'range'),
      numeric('弧高 (m)', 'arcHeight', 'flowStyle', 18000, 0, 1000000, 100),
      numeric('流动速度', 'speed', 'flowStyle', 0.4, 0, 5, 0.05),
      numeric('流动点大小', 'pointSize', 'flowStyle', 7, 1, 64, 1),
    ],
  },
  {
    id: 'bar-3d',
    label: '3D 柱状专题',
    exact: ['3D 柱状专题'],
    includes: ['3d bar', 'bar chart'],
    controls: [
      color('颜色', 'barStyle'),
      opacity('barStyle'),
      numeric('柱宽 (m)', 'width', 'barStyle', 600, 10, 100000, 10),
      numeric('最大柱高 (m)', 'maxHeight', 'barStyle', 12000, 10, 5000000, 100),
    ],
  },
  {
    id: 'pulse-point',
    label: '动态扩散点',
    exact: ['动态扩散点'],
    includes: ['pulse point', 'pulse'],
    controls: [
      color('颜色', 'pulseStyle'),
      opacity('pulseStyle'),
      numeric('基础点大小', 'pointSize', 'pulseStyle', 9, 2, 128, 1),
      numeric('扩散倍率', 'pulseScale', 'pulseStyle', 2.2, 0, 8, 0.1),
      numeric('动画速度', 'speed', 'pulseStyle', 0.8, 0, 5, 0.05),
    ],
  },
  {
    id: 'proportional-symbol',
    label: '比例符号点',
    exact: ['比例符号点'],
    includes: ['proportional symbol'],
    controls: [
      color('颜色', 'symbolStyle'),
      opacity('symbolStyle'),
      numeric('最小点大小', 'minPointSize', 'symbolStyle', 6, 1, 128, 1),
      numeric('最大点大小', 'maxPointSize', 'symbolStyle', 36, 1, 256, 1),
      numeric('轮廓宽度', 'outlineWidth', 'symbolStyle', 1, 0, 16, 1),
    ],
  },
  {
    id: 'extruded-polygon',
    label: '3D 拉伸面',
    exact: ['3D 拉伸面'],
    includes: ['extruded polygon'],
    controls: [
      color('颜色', 'extrusionStyle'),
      opacity('extrusionStyle'),
      numeric('最小拉伸高度 (m)', 'minHeight', 'extrusionStyle', 0, 0, 1000000, 10),
      numeric('最大拉伸高度 (m)', 'maxHeight', 'extrusionStyle', 12000, 10, 5000000, 100),
    ],
  },
  {
    id: 'trajectory',
    label: '轨迹动画',
    exact: ['轨迹'],
    includes: ['trajectory'],
    controls: [
      color('颜色', 'trajectoryStyle'),
      numeric('移动点大小', 'pointSize', 'trajectoryStyle', 12, 1, 128, 1),
      numeric('轨迹线宽', 'lineWidth', 'trajectoryStyle', 4, 1, 64, 1),
      numeric('发光强度', 'glowPower', 'trajectoryStyle', 0.3, 0, 1, 0.05, 'range'),
    ],
  },
  {
    id: 'tiles',
    label: '3D Tiles 图层',
    exact: ['3d tiles'],
    includes: ['3d tiles'],
    controls: [
      color('颜色', 'tileStyle', 'color', 'tileColor'),
      numeric('点大小', 'pointSize', 'tileStyle', 3, 1, 64, 1, 'number', 'pointSize', 'stringNumber'),
    ],
  },
  {
    id: 'gaussian',
    label: '高斯泼溅图层',
    exact: ['3d-gaussian-splat'],
    includes: ['gaussian'],
    controls: [
      color('颜色', 'tileStyle', 'color', 'tileColor'),
      numeric('点大小', 'pointSize', 'tileStyle', 3, 1, 64, 1, 'number', 'pointSize', 'stringNumber'),
    ],
  },
  {
    id: 'primitive',
    label: 'GeoJSON Primitive',
    exact: ['geojson-primitive', 'primitive'],
    includes: ['primitive'],
    controls: [
      color('颜色', 'primitiveStyle'),
      opacity('primitiveStyle'),
      numeric('点大小', 'pointSize', 'primitiveStyle', 8, 0, 255, 1),
      numeric('线宽', 'lineWidth', 'primitiveStyle', 2, 0, 255, 1),
      numeric('轮廓宽度', 'outlineWidth', 'primitiveStyle', 1, 0, 255, 1),
    ],
  },
  {
    id: 'point',
    label: '点',
    exact: ['点'],
    includes: ['point'],
    controls: [
      ...vectorBase,
      numeric('点大小', 'pointSize', 'layerStyle', 10, 1, 128, 1),
      heightOffset,
    ],
  },
  {
    id: 'line',
    label: '线',
    exact: ['线'],
    includes: ['linestring'],
    controls: [
      ...vectorBase,
      numeric('线宽', 'strokeWidth', 'layerStyle', 3, 0, 64, 1),
      heightOffset,
    ],
  },
  {
    id: 'polygon',
    label: '面',
    exact: ['面'],
    includes: ['polygon'],
    controls: [
      color('填充颜色', 'layerStyle'),
      numeric('填充透明度', 'fillOpacity', 'layerStyle', 0.24, 0, 1, 0.05, 'range'),
      color('轮廓颜色', 'layerStyle', 'outlineColor', 'identity', 'outlineColor'),
      numeric('轮廓宽度', 'outlineWidth', 'layerStyle', 3, 0, 16, 0.5),
      heightOffset,
      extrusion,
    ],
  },
  {
    id: 'mixed',
    label: '混合 GeoJSON',
    exact: ['混合', 'mixed'],
    includes: ['mixed'],
    controls: [
      ...vectorBase,
      numeric('填充透明度', 'fillOpacity', 'layerStyle', 0.24, 0, 1, 0.05, 'range'),
      color('轮廓颜色', 'layerStyle', 'outlineColor', 'identity', 'outlineColor'),
      numeric('轮廓宽度', 'outlineWidth', 'layerStyle', 3, 0, 16, 0.5),
      numeric('点大小', 'pointSize', 'layerStyle', 10, 1, 128, 1),
      numeric('线宽', 'strokeWidth', 'layerStyle', 3, 0, 64, 1),
      heightOffset,
      extrusion,
    ],
  },
  {
    id: 'kml',
    label: 'KML/KMZ 图层',
    exact: ['kml'],
    controls: [
      ...vectorBase,
      numeric('填充透明度', 'fillOpacity', 'layerStyle', 0.24, 0, 1, 0.05, 'range'),
      color('轮廓颜色', 'layerStyle', 'outlineColor', 'identity', 'outlineColor'),
      numeric('轮廓宽度', 'outlineWidth', 'layerStyle', 3, 0, 16, 0.5),
      numeric('点大小', 'pointSize', 'layerStyle', 10, 1, 128, 1),
      numeric('线宽', 'strokeWidth', 'layerStyle', 3, 0, 64, 1),
      heightOffset,
      extrusion,
    ],
  },
  {
    id: 'czml',
    label: 'CZML 动态图层',
    exact: ['czml'],
    controls: [
      ...vectorBase,
      numeric('填充透明度', 'fillOpacity', 'layerStyle', 0.24, 0, 1, 0.05, 'range'),
      color('轮廓颜色', 'layerStyle', 'outlineColor', 'identity', 'outlineColor'),
      numeric('轮廓宽度', 'outlineWidth', 'layerStyle', 3, 0, 16, 0.5),
      numeric('点大小', 'pointSize', 'layerStyle', 10, 1, 128, 1),
      numeric('线宽', 'strokeWidth', 'layerStyle', 3, 0, 64, 1),
      heightOffset,
      extrusion,
    ],
  },
]

function normalizeType(type: string): string {
  return String(type || '').trim().toLowerCase()
}

export function resolveCesiumLayerCapability(type: string): CesiumLayerCapability | undefined {
  const normalized = normalizeType(type)
  for (const capability of cesiumLayerCapabilities) {
    if (capability.exact?.some(value => normalizeType(value) === normalized)) return capability
  }
  for (const capability of cesiumLayerCapabilities) {
    if (capability.includes?.some(value => normalized.includes(normalizeType(value)))) return capability
  }
  return undefined
}

export function cesiumLayerTypeLabel(type: string): string {
  return resolveCesiumLayerCapability(type)?.label ?? type
}

export function serializeCesiumLayerCapabilities(): string {
  return JSON.stringify(cesiumLayerCapabilities).replace(/</g, '\\u003c')
}

export function getCesiumLayerStyleConstraint(
  target: CesiumLayerStyleTarget,
  paramKey: string,
): CesiumLayerStyleConstraint | undefined {
  for (const capability of cesiumLayerCapabilities) {
    for (const control of capability.controls) {
      if (control.target !== target) continue
      if ((control.paramKey ?? control.key) !== paramKey) continue
      return {
        input: control.input,
        ...(control.min !== undefined ? { min: control.min } : {}),
        ...(control.max !== undefined ? { max: control.max } : {}),
        ...(control.integer ? { integer: true } : {}),
      }
    }
  }
  return undefined
}

export function createCesiumLayerStyleJsonSchema(
  target: CesiumLayerStyleTarget,
): Record<string, unknown> {
  const properties: Record<string, Record<string, unknown>> = {}
  for (const capability of cesiumLayerCapabilities) {
    for (const control of capability.controls) {
      if (control.target !== target) continue
      const key = control.paramKey ?? control.key
      if (properties[key]) continue
      properties[key] = createCesiumLayerStylePropertyJsonSchema(target, key)
    }
  }
  return {
    type: 'object',
    properties,
    minProperties: 1,
    additionalProperties: false,
  }
}

export function createCesiumLayerStylePropertyJsonSchema(
  target: CesiumLayerStyleTarget,
  paramKey: string,
  extras: Record<string, unknown> = {},
): Record<string, unknown> {
  const control = cesiumLayerCapabilities
    .flatMap(capability => capability.controls)
    .find(candidate => (
      candidate.target === target
      && (candidate.paramKey ?? candidate.key) === paramKey
    ))
  if (!control) {
    throw new Error(`Unknown Cesium layer style capability: ${target}.${paramKey}`)
  }
  if (
    control.input === 'color'
    || control.transform === 'stringNumber'
    || control.transform === 'tileColor'
  ) {
    return { type: 'string', ...extras }
  }
  if (control.input === 'checkbox' || control.transform === 'boolean') {
    return { type: 'boolean', ...extras }
  }
  if (control.input === 'gradient') {
    return {
      type: 'object',
      minProperties: 2,
      maxProperties: 16,
      additionalProperties: {
        type: 'string',
        minLength: 1,
        maxLength: 64,
      },
      ...extras,
    }
  }
  return {
    type: control.integer ? 'integer' : 'number',
    ...(control.min !== undefined ? { minimum: control.min } : {}),
    ...(control.max !== undefined ? { maximum: control.max } : {}),
    ...extras,
  }
}
