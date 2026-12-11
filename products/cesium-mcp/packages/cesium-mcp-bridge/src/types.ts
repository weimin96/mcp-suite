import type { ColorInput } from './utils'
import type { CesiumLayerOrderGroup, CesiumLayerStyleControl } from 'cesium-mcp-contracts'

// ==================== Command & Result ====================

export interface BridgeCommand {
  action: string
  params: Record<string, unknown>
}

export interface BridgeResult {
  success: boolean
  data?: unknown
  error?: string
  message?: string
}

// ==================== View ====================

export interface FlyToParams {
  longitude: number
  latitude: number
  height?: number
  heading?: number
  pitch?: number
  roll?: number
  duration?: number
}

export interface SetViewParams {
  longitude: number
  latitude: number
  height?: number
  heading?: number
  pitch?: number
  roll?: number
}

export interface ViewState {
  longitude: number
  latitude: number
  height: number
  heading: number
  pitch: number
  roll: number
  sceneMode?: MapSceneMode
  bounds?: [number, number, number, number]
}

export interface ZoomToExtentParams {
  bbox: [number, number, number, number] // [west, south, east, north]
  duration?: number
}

export type MapSceneMode = '2D' | '3D'

export interface SetSceneModeParams {
  mode: MapSceneMode
  duration?: number
}

export interface SceneModeState {
  mode: MapSceneMode | 'COLUMBUS' | 'MORPHING'
}

// ==================== Layer ====================

export interface LayerInfo {
  id: string
  name: string
  type: string
  visible: boolean
  color: string
  dataRefId?: string
  orderGroup?: CesiumLayerOrderGroup
  style?: LayerStyle
  labelField?: string
  labelStyle?: GeoJsonLabelStyle
  cluster?: {
    enabled: boolean
    pixelRange?: number
    minimumClusterSize?: number
  }
}

export interface GeoJsonLabelStyle {
  font?: string
  fontSize?: number
  fillColor?: string
  outlineColor?: string
  outlineWidth?: number
  backgroundColor?: string
  showBackground?: boolean
  pixelOffset?: [number, number]
  scale?: number
}

export interface ChoroplethStyle {
  field: string
  breaks: number[]
  colors: string[]
}

export interface CategoryStyle {
  field: string
  colors?: string[]
}

export interface LayerStyle {
  color?: string
  opacity?: number
  /** Polygon fill opacity. When omitted, fill uses the historical opacity * 0.4 behavior. */
  fillOpacity?: number
  /** Polygon outline color. */
  outlineColor?: string
  /** Polygon outline width in pixels. */
  outlineWidth?: number
  pointSize?: number
  strokeWidth?: number
  /** Uniform vertical offset in metres for GeoJSON point/line/polygon geometry. */
  heightOffset?: number
  /** Polygon extrusion height in metres, relative to heightOffset. */
  extrudedHeight?: number
  /** Thematic styles are mutually exclusive: randomColor, gradient, choropleth, category. */
  /** 每个面/实体随机颜色 */
  randomColor?: boolean
  /** 按索引渐变填充，指定色系起止色如 ['#FF0000', '#0000FF'] */
  gradient?: [string, string]
  choropleth?: ChoroplethStyle
  category?: CategoryStyle
}

export interface ImageryLayerStyle {
  /** Alpha in range 0-1. Visibility is controlled by setLayerVisibility. */
  alpha?: number
  brightness?: number
  contrast?: number
  hue?: number
  saturation?: number
  gamma?: number
}

export interface PrimitiveLayerStyle {
  color?: string
  /** Updates the current fill alpha even when color is omitted. */
  opacity?: number
  outlineColor?: string
  outlineWidth?: number
  pointSize?: number
  lineWidth?: number
}

export interface AddGeoJsonLayerParams {
  id?: string
  name?: string
  data?: Record<string, unknown>
  url?: string
  style?: LayerStyle
  dataRefId?: string
  /** Internal Viewer hint. Public MCP validation intentionally does not expose this. */
  autoFlyTo?: boolean
  /** Render-only simplified asset preview. Avoid duplicating ground geometry for polygon outlines. */
  renderPreview?: boolean
  labelField?: string
  labelStyle?: GeoJsonLabelStyle
  cluster?: {
    enabled?: boolean
    pixelRange?: number
    minimumClusterSize?: number
  }
}

export interface AddGeoJsonPrimitiveParams {
  id?: string
  name?: string
  data?: any
  url?: string
  allowPicking?: boolean
  show?: boolean
}

export interface AddHeatmapParams {
  id?: string
  name?: string
  data: Record<string, unknown>
  radius?: number
  gradient?: Record<number, string>
  blur?: number
  maxOpacity?: number
  minOpacity?: number
  resolution?: number
  intensity?: number
  weightField?: string
  mode?: 'kernel' | 'grid' | 'hex'
  cellSize?: number
}

export interface HeatmapLayerStyle {
  radius?: number
  gradient?: Record<number, string>
  blur?: number
  maxOpacity?: number
  minOpacity?: number
  resolution?: number
  intensity?: number
  cellSize?: number
}

export interface ClusterLayerStyle {
  pixelRange?: number
  minimumClusterSize?: number
  color?: string
  pointSize?: number
  outlineColor?: string
  outlineWidth?: number
  labelColor?: string
  labelScale?: number
}

export interface TrajectoryLayerStyle {
  color?: string
  pointSize?: number
  lineWidth?: number
  glowPower?: number
}

export interface AddFlowLineLayerParams {
  id?: string
  name?: string
  data: Record<string, unknown>
  mode?: 'flow' | 'od'
  color?: string
  width?: number
  glowPower?: number
  arcHeight?: number
  speed?: number
  pointSize?: number
}

export interface FlowLayerStyle {
  color?: string
  width?: number
  glowPower?: number
  arcHeight?: number
  speed?: number
  pointSize?: number
}

export interface AddBarChartLayerParams {
  id?: string
  name?: string
  data: Record<string, unknown>
  valueField?: string
  color?: string
  opacity?: number
  width?: number
  maxHeight?: number
}

export interface BarLayerStyle {
  color?: string
  opacity?: number
  width?: number
  maxHeight?: number
}

export interface AddPulsePointLayerParams {
  id?: string
  name?: string
  data: Record<string, unknown>
  valueField?: string
  color?: string
  opacity?: number
  pointSize?: number
  pulseScale?: number
  speed?: number
}

export interface PulseLayerStyle {
  color?: string
  opacity?: number
  pointSize?: number
  pulseScale?: number
  speed?: number
}

export interface AddProportionalSymbolLayerParams {
  id?: string
  name?: string
  data: Record<string, unknown>
  valueField?: string
  color?: string
  opacity?: number
  minPointSize?: number
  maxPointSize?: number
  outlineWidth?: number
}

export interface ProportionalSymbolLayerStyle {
  color?: string
  opacity?: number
  minPointSize?: number
  maxPointSize?: number
  outlineWidth?: number
}

export interface AddExtrudedPolygonLayerParams {
  id?: string
  name?: string
  data: Record<string, unknown>
  valueField?: string
  color?: string
  opacity?: number
  minHeight?: number
  maxHeight?: number
}

export interface ExtrudedPolygonLayerStyle {
  color?: string
  opacity?: number
  minHeight?: number
  maxHeight?: number
}

export interface SetBasemapParams {
  basemap: 'dark' | 'satellite' | 'standard' | 'osm' | 'arcgis' | 'light' | 'tianditu_vec' | 'tianditu_img' | 'amap' | 'amap_satellite' | string
  /** Token for providers that require authentication (e.g. tianditu) */
  token?: string
  /** Custom URL template with {x},{y},{z} placeholders. When provided, basemap type is ignored. */
  url?: string
}

// ==================== 3D Scene ====================

export interface Load3dTilesParams {
  id?: string
  name?: string
  url?: string
  ionAssetId?: number
  maximumScreenSpaceError?: number
  heightOffset?: number
}

export interface AddGaussianSplatParams {
  id?: string
  name?: string
  url: string
  maximumScreenSpaceError?: number
  show?: boolean
}

export interface LoadTerrainParams {
  provider: 'cesiumion' | 'arcgis' | 'flat'
  url?: string
  cesiumIonAssetId?: number
}

export interface LoadImageryServiceParams {
  id?: string
  name?: string
  url?: string
  ionAssetId?: number
  serviceType?: 'wms' | 'wmts' | 'xyz' | 'arcgis_mapserver' | 'ion'
  layerName?: string
  opacity?: number
}

export interface LoadCzmlParams {
  id?: string
  name?: string
  data?: unknown[]
  url?: string
  sourceUri?: string
  clampToGround?: boolean
  flyTo?: boolean
}

export interface LoadKmlParams {
  id?: string
  name?: string
  url?: string
  data?: string
  sourceUri?: string
  clampToGround?: boolean
  flyTo?: boolean
}

// ==================== Trajectory ====================

export interface PlayTrajectoryParams {
  id?: string
  name?: string
  coordinates: number[][]
  durationSeconds?: number
  trailSeconds?: number
  label?: string
}

// ==================== Entity ====================

export interface AddLabelParams {
  dataRefId?: string
  data?: Record<string, unknown>
  field: string
  style?: {
    font?: string
    fillColor?: string
    outlineColor?: string
    outlineWidth?: number
    backgroundColor?: string
    showBackground?: boolean
    pixelOffset?: [number, number]
    scale?: number
  }
}

export interface AddMarkerParams {
  /** Internal stable Cesium ID for restoration; omitted by normal tool calls. */
  entityId?: string
  longitude: number
  latitude: number
  label?: string
  color?: ColorInput
  size?: number
}

export interface AddPolylineParams {
  /** Internal stable Cesium ID for restoration; omitted by normal tool calls. */
  entityId?: string
  coordinates: number[][]  // [[lon, lat, height?], ...]
  color?: ColorInput
  width?: number
  clampToGround?: boolean
  label?: string
}

export interface AddPolygonParams {
  /** Internal stable Cesium ID for restoration; omitted by normal tool calls. */
  entityId?: string
  coordinates: number[][]  // [[lon, lat, height?], ...] 外环
  color?: ColorInput
  outlineColor?: ColorInput
  opacity?: number
  extrudedHeight?: number
  clampToGround?: boolean
  label?: string
}

export interface AddModelParams {
  /** Internal stable Cesium ID for restoration; omitted by normal tool calls. */
  entityId?: string
  longitude: number
  latitude: number
  height?: number
  url: string
  scale?: number
  heading?: number
  pitch?: number
  roll?: number
  label?: string
}

export interface UpdateEntityParams {
  entityId: string
  coordinates?: number[][]
  position?: { longitude: number; latitude: number; height?: number }
  label?: string
  color?: ColorInput
  scale?: number
  show?: boolean
}

export interface RemoveEntityParams {
  entityId: string
}

// ==================== UpdateLayerStyle ====================

export interface UpdateLayerStyleParams {
  layerId: string
  labelStyle?: {
    font?: string
    fillColor?: string
    outlineColor?: string
    outlineWidth?: number
    backgroundColor?: string
    showBackground?: boolean
    pixelOffset?: [number, number]
    scale?: number
    fontSize?: number
  }
  layerStyle?: LayerStyle
  imageryStyle?: ImageryLayerStyle
  primitiveStyle?: PrimitiveLayerStyle
  heatmapStyle?: HeatmapLayerStyle
  clusterStyle?: ClusterLayerStyle
  trajectoryStyle?: TrajectoryLayerStyle
  flowStyle?: FlowLayerStyle
  barStyle?: BarLayerStyle
  pulseStyle?: PulseLayerStyle
  symbolStyle?: ProportionalSymbolLayerStyle
  extrusionStyle?: ExtrudedPolygonLayerStyle
  tileStyle?: {
    color?: string
    show?: string
    pointSize?: string
    meta?: Record<string, string>
  }
}

// ==================== Interaction ====================

export interface ScreenshotResult {
  dataUrl: string
  width: number
  height: number
}

export interface HighlightParams {
  layerId?: string
  featureIndex?: number
  color?: ColorInput
  clear?: boolean
}

export interface MeasureParams {
  mode: 'distance' | 'area'
  positions: [number, number, number?][]
  showOnMap?: boolean
  id?: string
}

export interface MeasureResult {
  mode: 'distance' | 'area'
  value: number
  unit: string
  segments?: number[]
  id?: string
}

// ==================== Select By Area ====================

/**
 * 选区形状的输入。
 *
 * 坐标为 `[经度, 纬度]`，与 GeoJSON 一致。跨 180° 经线的矩形选区用
 * `west > east` 表示（例如 `[170, -10, -170, 10]`），与 `ZoomToExtentParams`
 * 的 bbox 约定一致。
 */
export interface SelectByAreaSelectionInput {
  /** 选区形状：bbox=经纬度矩形；polygon=自绘多边形（只取外环）。 */
  kind: 'bbox' | 'polygon'
  /** `kind === 'bbox'` 时必填：`[west, south, east, north]`。 */
  bbox?: [number, number, number, number]
  /** `kind === 'polygon'` 时必填，至少 3 个顶点，首尾不必闭合。 */
  polygon?: [number, number][]
  /** 选区向外扩张的缓冲距离（米），用于"周边 N 米内"这类查询。 */
  bufferMeters?: number
}

export interface SelectByAreaParams {
  selection: SelectByAreaSelectionInput
  /** 限定参与判定的图层；省略时扫描所有带要素的图层。 */
  layerIds?: string[]
  /** 判定口径，默认 intersects（相交即命中，含"线穿面"）。 */
  predicate?: 'intersects' | 'contains' | 'centroid-in'
  /** 命中要素的返回上限，默认 `MAX_SELECTED_FEATURES`（200）。 */
  limit?: number
}

// ==================== Clear All ====================

export interface ClearAllResult {
  removedLayers: number
  removedEntities: number
}

// ==================== Get Entity Properties ====================

export interface GetEntityPropertiesParams {
  entityId: string
}

export interface EntityPropertiesResult {
  entityId: string
  name?: string
  type: string
  position?: { longitude: number; latitude: number; height: number }
  properties: Record<string, unknown>
  graphicProperties: Record<string, unknown>
  description?: string
  truncated: boolean
}

// ==================== Export Scene ====================

export interface ExportSceneResult {
  view: ViewState
  layers: LayerInfo[]
  entities: QueryEntityResult[]
  timestamp: string
}

// ==================== Get Layer Schema ====================

export interface GetLayerSchemaParams {
  layerId: string
}

export interface LayerSchemaField {
  name: string
  type: string
  sample?: unknown
  sampleTruncated?: boolean
}

export interface LayerSchemaResult {
  layerId: string
  layerName: string
  entityCount: number
  fields: LayerSchemaField[]
  truncated: boolean
  currentStyle?: LayerStyle
  labelField?: string
  labelStyle?: GeoJsonLabelStyle
  capability?: {
    id: string
    label: string
    controls: CesiumLayerStyleControl[]
  }
  /** 3D Tiles / Ion 资产元数据 */
  metadata?: {
    assetVersion?: string
    tilesetVersion?: string
    ionAssetId?: number
    geometricError?: number
    boundingSphere?: { longitude: number; latitude: number; height: number; radius: number }
    extras?: Record<string, unknown>
    extrasTruncated?: boolean
  }
}

// ==================== Event ====================

export type BridgeEventType = 'layerAdded' | 'layerRemoved' | 'viewChanged' | 'error'

export interface BridgeEvent {
  type: BridgeEventType
  data: unknown
}

export type BridgeEventHandler = (event: BridgeEvent) => void

// ==================== Camera (融合官方 Camera Server) ====================

export interface LookAtTransformParams {
  longitude: number
  latitude: number
  height?: number
  heading?: number
  pitch?: number
  range?: number
}

export interface StartOrbitParams {
  speed?: number
  clockwise?: boolean
}

export interface SetCameraOptionsParams {
  enableRotate?: boolean
  enableTranslate?: boolean
  enableZoom?: boolean
  enableTilt?: boolean
  enableLook?: boolean
  minimumZoomDistance?: number
  maximumZoomDistance?: number
  enableInputs?: boolean
}

// ==================== Entity Types (融合官方 Entity Server) ====================

export interface MaterialSpec {
  type: 'color' | 'image' | 'checkerboard' | 'stripe' | 'grid'
  color?: ColorInput
  image?: string
  repeat?: { x: number; y: number }
  evenColor?: ColorInput
  oddColor?: ColorInput
  orientation?: 'horizontal' | 'vertical'
  cellAlpha?: number
  lineCount?: { x: number; y: number }
}

export type MaterialInput = ColorInput | MaterialSpec

export interface OrientationInput {
  heading: number
  pitch: number
  roll: number
}

export interface AddBillboardParams {
  longitude: number
  latitude: number
  height?: number
  name?: string
  image: string
  scale?: number
  color?: ColorInput
  pixelOffset?: { x: number; y: number }
  horizontalOrigin?: 'CENTER' | 'LEFT' | 'RIGHT'
  verticalOrigin?: 'CENTER' | 'TOP' | 'BOTTOM' | 'BASELINE'
  heightReference?: 'NONE' | 'CLAMP_TO_GROUND' | 'RELATIVE_TO_GROUND'
}

export interface AddBoxParams {
  longitude: number
  latitude: number
  height?: number
  name?: string
  dimensions: { width: number; length: number; height: number }
  material?: MaterialInput
  outline?: boolean
  outlineColor?: ColorInput
  fill?: boolean
  orientation?: OrientationInput
  heightReference?: 'NONE' | 'CLAMP_TO_GROUND' | 'RELATIVE_TO_GROUND'
}

export interface PositionDegrees {
  longitude: number
  latitude: number
  height?: number
}

export interface AddCorridorParams {
  name?: string
  positions: PositionDegrees[]
  width: number
  material?: MaterialInput
  cornerType?: 'ROUNDED' | 'MITERED' | 'BEVELED'
  height?: number
  extrudedHeight?: number
  outline?: boolean
  outlineColor?: ColorInput
  fill?: boolean
}

export interface AddCylinderParams {
  longitude: number
  latitude: number
  height?: number
  name?: string
  length: number
  topRadius: number
  bottomRadius: number
  material?: MaterialInput
  outline?: boolean
  outlineColor?: ColorInput
  fill?: boolean
  orientation?: OrientationInput
  numberOfVerticalLines?: number
  slices?: number
}

export interface AddEllipseParams {
  longitude: number
  latitude: number
  height?: number
  name?: string
  semiMajorAxis: number
  semiMinorAxis: number
  material?: MaterialInput
  extrudedHeight?: number
  rotation?: number
  outline?: boolean
  outlineColor?: ColorInput
  fill?: boolean
  stRotation?: number
  numberOfVerticalLines?: number
}

export interface AddRectangleParams {
  name?: string
  west: number
  south: number
  east: number
  north: number
  material?: MaterialInput
  height?: number
  extrudedHeight?: number
  rotation?: number
  outline?: boolean
  outlineColor?: ColorInput
  fill?: boolean
  stRotation?: number
}

export interface AddWallParams {
  name?: string
  positions: PositionDegrees[]
  minimumHeights?: number[]
  maximumHeights?: number[]
  material?: MaterialInput
  outline?: boolean
  outlineColor?: ColorInput
  fill?: boolean
}

// ==================== Animation (融合官方 Animation Server) ====================

export interface AnimationWaypoint {
  longitude: number
  latitude: number
  height?: number
  time: string  // ISO 8601
}

export interface CreateAnimationParams {
  name?: string
  waypoints: AnimationWaypoint[]
  modelUri?: string
  showPath?: boolean
  pathWidth?: number
  pathColor?: string
  pathLeadTime?: number
  pathTrailTime?: number
  multiplier?: number
  shouldAnimate?: boolean
}

export interface ControlAnimationParams {
  action: 'play' | 'pause'
}

export interface RemoveAnimationParams {
  entityId: string
}

export interface UpdateAnimationPathParams {
  entityId: string
  width?: number
  color?: string
  leadTime?: number
  trailTime?: number
  show?: boolean
}

export interface TrackEntityParams {
  entityId?: string
  heading?: number
  pitch?: number
  range?: number
}

export interface ControlClockParams {
  action: 'configure' | 'setTime' | 'setMultiplier'
  startTime?: string
  stopTime?: string
  currentTime?: string
  time?: string
  multiplier?: number
  shouldAnimate?: boolean
  clockRange?: 'UNBOUNDED' | 'CLAMPED' | 'LOOP_STOP'
}

export interface SetGlobeLightingParams {
  enableLighting?: boolean
  dynamicAtmosphereLighting?: boolean
  dynamicAtmosphereLightingFromSun?: boolean
}

// ==================== Scene & Post-Processing ====================

export interface SetSceneOptionsParams {
  fogEnabled?: boolean
  fogDensity?: number
  fogMinimumBrightness?: number
  skyAtmosphereShow?: boolean
  skyAtmosphereHueShift?: number
  skyAtmosphereSaturationShift?: number
  skyAtmosphereBrightnessShift?: number
  groundAtmosphereShow?: boolean
  shadowsEnabled?: boolean
  shadowsSoftShadows?: boolean
  shadowsDarkness?: number
  sunShow?: boolean
  sunGlowFactor?: number
  moonShow?: boolean
  depthTestAgainstTerrain?: boolean
  backgroundColor?: string
}

export interface SetPostProcessParams {
  bloom?: boolean
  bloomContrast?: number
  bloomBrightness?: number
  bloomDelta?: number
  bloomSigma?: number
  bloomStepSize?: number
  bloomGlowOnly?: boolean
  ambientOcclusion?: boolean
  aoIntensity?: number
  aoBias?: number
  aoLengthCap?: number
  aoStepSize?: number
  fxaa?: boolean
}

// ==================== Edge Display Mode ====================

export interface SetEdgeDisplayModeParams {
  tilesetId?: string
  mode: 'surfaces_only' | 'surfaces_and_edges' | 'edges_only'
}

export interface SetEdgeDisplayModeResult {
  applied: number
}

export interface AnimationInfo {
  entityId: string
  name?: string
  startTime: string
  stopTime: string
  exists: boolean
}

// ==================== Batch & Query ====================

export interface BatchEntityDef {
  type: 'marker' | 'polyline' | 'polygon' | 'model' | 'billboard' | 'box' | 'cylinder' | 'ellipse' | 'rectangle' | 'wall' | 'corridor'
  [key: string]: unknown
}

export interface BatchAddEntitiesParams {
  entities: BatchEntityDef[]
}

export interface QueryEntitiesParams {
  name?: string
  type?: string
  bbox?: [number, number, number, number] // [west, south, east, north]
  limit?: number
}

export interface QueryEntityResult {
  entityId: string
  name?: string
  type: string
  position?: { longitude: number; latitude: number; height: number }
}

// ==================== Viewpoint Bookmarks ====================

export interface SaveViewpointParams {
  name: string
}

export interface LoadViewpointParams {
  name: string
  duration?: number
}
