import * as Cesium from 'cesium'
import { parseColor } from '../utils'
import { computeHeatmapBounds, prepareHeatmapPoints, type HeatmapBounds, type HeatmapPoint } from './gpu-heatmap'

const MAX_FLOW_ROUTES = 25_000
const MAX_FLOW_VERTICES = 250_000
const MAX_FLOW_RENDER_VERTICES = 400_000
const MAX_FLOW_MOVERS = 2_000
const MAX_BAR_POINTS = 100_000
const MAX_PULSE_POINTS = 100_000
const MAX_SYMBOL_POINTS = 100_000
const MAX_EXTRUDED_POLYGONS = 25_000
const MAX_EXTRUDED_VERTICES = 250_000
const MAX_ANIMATED_PULSE_POINTS = 5_000
const ANIMATION_FRAME_INTERVAL_MS = 50

export interface FlowRenderOptions {
  color: string
  width: number
  glowPower: number
  arcHeight: number
  speed: number
  pointSize: number
}

export interface BarRenderOptions {
  valueField?: string
  color: string
  opacity: number
  width: number
  maxHeight: number
}

export interface PulseRenderOptions {
  valueField?: string
  color: string
  opacity: number
  pointSize: number
  pulseScale: number
  speed: number
}

export interface ProportionalSymbolRenderOptions {
  valueField?: string
  color: string
  opacity: number
  minPointSize: number
  maxPointSize: number
  outlineWidth: number
}

export interface ExtrudedPolygonRenderOptions {
  valueField?: string
  color: string
  opacity: number
  minHeight: number
  maxHeight: number
}

export interface ThematicRenderResult {
  primitive: Cesium.PrimitiveCollection
  bounds: HeatmapBounds
  featureCount: number
  cleanup?: () => void
}

interface FlowRoute {
  coordinates: number[][]
}

function finiteCoordinate(value: unknown): number | undefined {
  const numeric = Number(value)
  return Number.isFinite(numeric) ? numeric : undefined
}

function validLonLat(longitude: number, latitude: number): boolean {
  return latitude >= -90 && latitude <= 90 && longitude >= -540 && longitude <= 540
}

function parseFlowRoutes(data: Record<string, unknown>): FlowRoute[] {
  const features = Array.isArray(data.features) ? data.features : []
  const routes: FlowRoute[] = []
  let vertexCount = 0

  const addRoute = (coordinates: unknown) => {
    if (!Array.isArray(coordinates)) return
    const route: number[][] = []
    for (const coordinate of coordinates) {
      if (!Array.isArray(coordinate)) continue
      const longitude = finiteCoordinate(coordinate[0])
      const latitude = finiteCoordinate(coordinate[1])
      const height = finiteCoordinate(coordinate[2]) ?? 0
      if (
        longitude === undefined
        || latitude === undefined
        || !validLonLat(longitude, latitude)
      ) continue
      route.push([longitude, latitude, height])
      vertexCount++
      if (vertexCount > MAX_FLOW_VERTICES) {
        throw new Error(`Flow line vertex limit exceeded (${MAX_FLOW_VERTICES})`)
      }
    }
    if (route.length >= 2) routes.push({ coordinates: route })
    if (routes.length > MAX_FLOW_ROUTES) {
      throw new Error(`Flow line route limit exceeded (${MAX_FLOW_ROUTES})`)
    }
  }

  for (const feature of features) {
    if (!feature || typeof feature !== 'object' || Array.isArray(feature)) continue
    const geometry = (feature as Record<string, unknown>).geometry
    if (!geometry || typeof geometry !== 'object' || Array.isArray(geometry)) continue
    const record = geometry as Record<string, unknown>
    if (record.type === 'LineString') {
      addRoute(record.coordinates)
    } else if (record.type === 'MultiLineString' && Array.isArray(record.coordinates)) {
      for (const coordinates of record.coordinates) addRoute(coordinates)
    }
  }

  return routes
}

function interpolateRoute(
  route: FlowRoute,
  arcHeight: number,
  segmentSamples: number,
): Cesium.Cartesian3[] {
  const source = route.coordinates
  if (source.length < 2) return []

  const result: Cesium.Cartesian3[] = []
  const totalSegments = source.length - 1
  for (let segmentIndex = 0; segmentIndex < totalSegments; segmentIndex++) {
    const start = source[segmentIndex]!
    const end = source[segmentIndex + 1]!
    const sampleStart = segmentIndex === 0 ? 0 : 1
    for (let sample = sampleStart; sample <= segmentSamples; sample++) {
      const localT = sample / segmentSamples
      const globalT = (segmentIndex + localT) / totalSegments
      let longitudeDelta = end[0]! - start[0]!
      if (longitudeDelta > 180) longitudeDelta -= 360
      if (longitudeDelta < -180) longitudeDelta += 360
      const longitude = start[0]! + longitudeDelta * localT
      const latitude = start[1]! + (end[1]! - start[1]!) * localT
      const baseHeight = start[2]! + (end[2]! - start[2]!) * localT
      const height = baseHeight + Math.sin(Math.PI * globalT) * arcHeight
      result.push(Cesium.Cartesian3.fromDegrees(longitude, latitude, height))
    }
  }
  return result
}

function boundsFromRoutes(routes: readonly FlowRoute[]): HeatmapBounds {
  const points = routes.flatMap(route => route.coordinates.map(coordinate => ({
    longitude: coordinate[0]!,
    latitude: coordinate[1]!,
    weight: 1,
  })))
  return computeHeatmapBounds(points)
}

function animationClock(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now()
}

export function renderFlowLineLayer(
  viewer: Cesium.Viewer,
  data: Record<string, unknown>,
  options: FlowRenderOptions,
): ThematicRenderResult {
  const routes = parseFlowRoutes(data)
  if (!routes.length) throw new Error('Flow line layer requires at least one LineString feature')

  const root = new Cesium.PrimitiveCollection()
  const lines = root.add(new Cesium.PolylineCollection())
  const movers = root.add(new Cesium.PointPrimitiveCollection())
  const color = parseColor(options.color)
  const material = Cesium.Material.fromType(Cesium.Material.PolylineGlowType, {
    color,
    glowPower: options.glowPower,
  })
  const routePositions: Cesium.Cartesian3[][] = []
  const totalSegments = routes.reduce(
    (sum, route) => sum + Math.max(1, route.coordinates.length - 1),
    0,
  )
  const segmentSamples = Math.max(
    1,
    Math.min(36, Math.floor(MAX_FLOW_RENDER_VERTICES / Math.max(1, totalSegments))),
  )

  for (const route of routes) {
    const positions = interpolateRoute(route, options.arcHeight, segmentSamples)
    if (positions.length < 2) continue
    routePositions.push(positions)
    lines.add({
      positions,
      width: options.width,
      material,
    })
  }

  const moverCount = Math.min(routePositions.length, MAX_FLOW_MOVERS)
  const moverRouteIndices: number[] = []
  if (moverCount > 0) {
    const stride = routePositions.length / moverCount
    for (let index = 0; index < moverCount; index++) {
      const routeIndex = Math.min(
        routePositions.length - 1,
        Math.floor(index * stride),
      )
      const positions = routePositions[routeIndex]!
      moverRouteIndices.push(routeIndex)
      movers.add({
        position: positions[0],
        pixelSize: options.pointSize,
        color,
        outlineColor: Cesium.Color.WHITE.withAlpha(0.8),
        outlineWidth: 1,
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
      })
    }
  }

  const startedAt = animationClock()
  let lastFrame = -Infinity
  const scratchPosition = new Cesium.Cartesian3()
  const removePreRender = options.speed > 0 && moverCount > 0
    ? viewer.scene.preRender.addEventListener(() => {
        const now = animationClock()
        if (now - lastFrame < ANIMATION_FRAME_INTERVAL_MS) return
        lastFrame = now
        const elapsedSeconds = (now - startedAt) / 1000
        for (let index = 0; index < moverCount; index++) {
          const positions = routePositions[moverRouteIndices[index]!]!
          const phase = (elapsedSeconds * options.speed + index / Math.max(1, moverCount)) % 1
          const scaled = phase * (positions.length - 1)
          const startIndex = Math.floor(scaled)
          const endIndex = Math.min(positions.length - 1, startIndex + 1)
          const localT = scaled - startIndex
          const point = movers.get(index)
          point.position = Cesium.Cartesian3.lerp(
            positions[startIndex]!,
            positions[endIndex]!,
            localT,
            scratchPosition,
          )
        }
        viewer.scene.requestRender?.()
      })
    : undefined

  return {
    primitive: root,
    bounds: boundsFromRoutes(routes),
    featureCount: routes.length,
    cleanup: removePreRender,
  }
}

export function renderBarChartLayer(
  data: Record<string, unknown>,
  options: BarRenderOptions,
): ThematicRenderResult {
  const points = prepareHeatmapPoints(data, options.valueField)
  if (!points.length) throw new Error('3D bar layer requires at least one Point feature')
  if (points.length > MAX_BAR_POINTS) {
    throw new Error(`3D bar point limit exceeded (${MAX_BAR_POINTS})`)
  }

  let maxWeight = 1e-9
  for (const point of points) maxWeight = Math.max(maxWeight, point.weight)
  const width = Math.max(1, options.width)
  const maxHeight = Math.max(1, options.maxHeight)
  const color = parseColor(options.color).withAlpha(options.opacity)
  const instances: Cesium.GeometryInstance[] = []

  for (const point of points) {
    const normalized = Math.max(0.02, point.weight / maxWeight)
    const height = Math.max(1, maxHeight * normalized)
    const origin = Cesium.Cartesian3.fromDegrees(
      point.longitude,
      point.latitude,
      height / 2,
    )
    const modelMatrix = Cesium.Transforms.eastNorthUpToFixedFrame(origin)
    instances.push(new Cesium.GeometryInstance({
      geometry: Cesium.BoxGeometry.fromDimensions({
        dimensions: new Cesium.Cartesian3(width, width, height),
        vertexFormat: Cesium.PerInstanceColorAppearance.VERTEX_FORMAT,
      }),
      modelMatrix,
      attributes: {
        color: Cesium.ColorGeometryInstanceAttribute.fromColor(color),
      },
    }))
  }

  const root = new Cesium.PrimitiveCollection()
  root.add(new Cesium.Primitive({
    geometryInstances: instances,
    appearance: new Cesium.PerInstanceColorAppearance({
      closed: true,
      flat: true,
      translucent: options.opacity < 1,
    }),
    asynchronous: true,
  }))

  return {
    primitive: root,
    bounds: computeHeatmapBounds(points),
    featureCount: points.length,
  }
}

export function renderPulsePointLayer(
  viewer: Cesium.Viewer,
  data: Record<string, unknown>,
  options: PulseRenderOptions,
): ThematicRenderResult {
  const points = prepareHeatmapPoints(data, options.valueField)
  if (!points.length) throw new Error('Pulse point layer requires at least one Point feature')
  if (points.length > MAX_PULSE_POINTS) {
    throw new Error(`Pulse point limit exceeded (${MAX_PULSE_POINTS})`)
  }

  let maxWeight = 1e-9
  for (const point of points) maxWeight = Math.max(maxWeight, point.weight)
  const root = new Cesium.PrimitiveCollection()
  const baseCollection = root.add(new Cesium.PointPrimitiveCollection())
  const pulseCollection = root.add(new Cesium.PointPrimitiveCollection())
  const baseColor = parseColor(options.color)
  const baseSizes: number[] = []

  for (const point of points) {
    const normalized = Math.max(0.2, point.weight / maxWeight)
    const size = options.pointSize * (0.75 + normalized * 0.5)
    baseSizes.push(size)
    baseCollection.add({
      position: Cesium.Cartesian3.fromDegrees(point.longitude, point.latitude, 5),
      pixelSize: size,
      color: baseColor.withAlpha(options.opacity),
      outlineColor: Cesium.Color.WHITE.withAlpha(Math.min(1, options.opacity * 0.75)),
      outlineWidth: 2,
      disableDepthTestDistance: Number.POSITIVE_INFINITY,
    })
  }

  const animatedCount = Math.min(points.length, MAX_ANIMATED_PULSE_POINTS)
  const animatedIndices = Array.from({ length: animatedCount }, (_, index) => Math.min(
    points.length - 1,
    Math.floor(index * points.length / animatedCount),
  ))
  for (const pointIndex of animatedIndices) {
    const point = points[pointIndex]!
    pulseCollection.add({
      position: Cesium.Cartesian3.fromDegrees(point.longitude, point.latitude, 6),
      pixelSize: baseSizes[pointIndex]!,
      color: baseColor.withAlpha(options.opacity * 0.08),
      outlineColor: baseColor.withAlpha(options.opacity),
      outlineWidth: 2,
      disableDepthTestDistance: Number.POSITIVE_INFINITY,
    })
  }
  const startedAt = animationClock()
  let lastFrame = -Infinity
  const removePreRender = options.speed > 0 && animatedCount > 0
    ? viewer.scene.preRender.addEventListener(() => {
        const now = animationClock()
        if (now - lastFrame < ANIMATION_FRAME_INTERVAL_MS) return
        lastFrame = now
        const elapsedSeconds = (now - startedAt) / 1000
        for (let animatedIndex = 0; animatedIndex < animatedIndices.length; animatedIndex++) {
          const pointIndex = animatedIndices[animatedIndex]!
          const phase = (
            elapsedSeconds * options.speed
            + animatedIndex / Math.max(1, animatedIndices.length)
          ) % 1
          const primitive = pulseCollection.get(animatedIndex)
          primitive.pixelSize = baseSizes[pointIndex]! * (1 + options.pulseScale * phase)
          primitive.color = baseColor.withAlpha(options.opacity * 0.08 * (1 - phase))
          primitive.outlineColor = baseColor.withAlpha(
            options.opacity * Math.max(0.05, 1 - phase),
          )
        }
        viewer.scene.requestRender?.()
      })
    : undefined

  return {
    primitive: root,
    bounds: computeHeatmapBounds(points),
    featureCount: points.length,
    cleanup: removePreRender,
  }
}

export function renderProportionalSymbolLayer(
  data: Record<string, unknown>,
  options: ProportionalSymbolRenderOptions,
): ThematicRenderResult {
  const points = prepareHeatmapPoints(data, options.valueField)
  if (!points.length) throw new Error('Proportional symbol layer requires at least one Point feature')
  if (points.length > MAX_SYMBOL_POINTS) {
    throw new Error(`Proportional symbol point limit exceeded (${MAX_SYMBOL_POINTS})`)
  }
  if (options.minPointSize > options.maxPointSize) {
    throw new Error('Proportional symbol minPointSize must be less than or equal to maxPointSize')
  }

  let maxWeight = 0
  for (const point of points) maxWeight = Math.max(maxWeight, point.weight)
  const minPointSize = Math.max(1, options.minPointSize)
  const maxPointSize = Math.max(minPointSize, options.maxPointSize)
  const color = parseColor(options.color)
  const root = new Cesium.PrimitiveCollection()
  const symbols = root.add(new Cesium.PointPrimitiveCollection())

  for (const point of points) {
    const normalized = maxWeight > 0 ? Math.sqrt(Math.max(0, point.weight) / maxWeight) : 0
    const pointSize = minPointSize + (maxPointSize - minPointSize) * normalized
    symbols.add({
      position: Cesium.Cartesian3.fromDegrees(point.longitude, point.latitude, 5),
      pixelSize: pointSize,
      color: color.withAlpha(options.opacity),
      outlineColor: Cesium.Color.WHITE.withAlpha(Math.min(1, options.opacity)),
      outlineWidth: options.outlineWidth,
      disableDepthTestDistance: Number.POSITIVE_INFINITY,
    })
  }

  return {
    primitive: root,
    bounds: computeHeatmapBounds(points),
    featureCount: points.length,
  }
}

function polygonValue(properties: unknown, valueField?: string): number {
  if (!properties || typeof properties !== 'object' || Array.isArray(properties)) return 1
  const record = properties as Record<string, unknown>
  const raw = valueField ? record[valueField] : record.weight ?? record.value ?? record.density
  if (raw === undefined) return 1
  return typeof raw === 'number' && Number.isFinite(raw) ? Math.max(0, raw) : 1
}

function parsePolygonRing(coordinates: unknown, vertices: HeatmapPoint[]): Cesium.Cartesian3[] | undefined {
  if (!Array.isArray(coordinates)) return undefined
  const positions: Cesium.Cartesian3[] = []
  for (const coordinate of coordinates) {
    if (!Array.isArray(coordinate)) continue
    const longitude = finiteCoordinate(coordinate[0])
    const latitude = finiteCoordinate(coordinate[1])
    if (longitude === undefined || latitude === undefined || !validLonLat(longitude, latitude)) continue
    positions.push(Cesium.Cartesian3.fromDegrees(longitude, latitude, 0))
    vertices.push({ longitude, latitude, weight: 1 })
    if (vertices.length > MAX_EXTRUDED_VERTICES) {
      throw new Error(`Extruded polygon vertex limit exceeded (${MAX_EXTRUDED_VERTICES})`)
    }
  }
  if (positions.length >= 4) {
    const first = coordinates[0]
    const last = coordinates[coordinates.length - 1]
    if (
      Array.isArray(first)
      && Array.isArray(last)
      && Number(first[0]) === Number(last[0])
      && Number(first[1]) === Number(last[1])
    ) positions.pop()
  }
  return positions.length >= 3 ? positions : undefined
}

function polygonHierarchy(coordinates: unknown, vertices: HeatmapPoint[]): Cesium.PolygonHierarchy | undefined {
  if (!Array.isArray(coordinates) || !coordinates.length) return undefined
  const outer = parsePolygonRing(coordinates[0], vertices)
  if (!outer) return undefined
  const holes: Cesium.PolygonHierarchy[] = []
  for (let index = 1; index < coordinates.length; index++) {
    const ring = parsePolygonRing(coordinates[index], vertices)
    if (ring) holes.push(new Cesium.PolygonHierarchy(ring))
  }
  return new Cesium.PolygonHierarchy(outer, holes)
}

export function renderExtrudedPolygonLayer(
  data: Record<string, unknown>,
  options: ExtrudedPolygonRenderOptions,
): ThematicRenderResult {
  const features = Array.isArray(data.features) ? data.features : []
  const parsed: Array<{ hierarchy: Cesium.PolygonHierarchy, value: number }> = []
  const vertices: HeatmapPoint[] = []
  let featureCount = 0

  for (const feature of features) {
    if (!feature || typeof feature !== 'object' || Array.isArray(feature)) continue
    const record = feature as Record<string, unknown>
    const geometry = record.geometry
    if (!geometry || typeof geometry !== 'object' || Array.isArray(geometry)) continue
    const geom = geometry as Record<string, unknown>
    const value = polygonValue(record.properties, options.valueField)
    let added = false
    if (geom.type === 'Polygon') {
      const hierarchy = polygonHierarchy(geom.coordinates, vertices)
      if (hierarchy) {
        parsed.push({ hierarchy, value })
        added = true
      }
    } else if (geom.type === 'MultiPolygon' && Array.isArray(geom.coordinates)) {
      for (const polygon of geom.coordinates) {
        const hierarchy = polygonHierarchy(polygon, vertices)
        if (!hierarchy) continue
        parsed.push({ hierarchy, value })
        added = true
      }
    }
    if (added) featureCount++
    if (parsed.length > MAX_EXTRUDED_POLYGONS) {
      throw new Error(`Extruded polygon limit exceeded (${MAX_EXTRUDED_POLYGONS})`)
    }
  }

  if (!parsed.length || !vertices.length) {
    throw new Error('Extruded polygon layer requires at least one Polygon feature')
  }
  if (options.minHeight > options.maxHeight) {
    throw new Error('Extruded polygon minHeight must be less than or equal to maxHeight')
  }

  let maxValue = 0
  for (const polygon of parsed) maxValue = Math.max(maxValue, polygon.value)
  const minHeight = Math.max(0, options.minHeight)
  const maxHeight = Math.max(minHeight, options.maxHeight)
  const color = parseColor(options.color).withAlpha(options.opacity)
  const instances = parsed.map(polygon => {
    const normalized = maxValue > 0 ? polygon.value / maxValue : 0
    const height = Math.max(1, minHeight + (maxHeight - minHeight) * normalized)
    return new Cesium.GeometryInstance({
      geometry: new Cesium.PolygonGeometry({
        polygonHierarchy: polygon.hierarchy,
        height: 0,
        extrudedHeight: height,
        vertexFormat: Cesium.PerInstanceColorAppearance.VERTEX_FORMAT,
      }),
      attributes: {
        color: Cesium.ColorGeometryInstanceAttribute.fromColor(color),
      },
    })
  })

  const root = new Cesium.PrimitiveCollection()
  root.add(new Cesium.Primitive({
    geometryInstances: instances,
    appearance: new Cesium.PerInstanceColorAppearance({
      closed: true,
      translucent: options.opacity < 1,
    }),
    asynchronous: true,
  }))

  return {
    primitive: root,
    bounds: computeHeatmapBounds(vertices),
    featureCount,
  }
}
