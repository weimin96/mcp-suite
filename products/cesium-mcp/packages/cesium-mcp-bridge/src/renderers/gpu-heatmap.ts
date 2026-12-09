import { parseColor } from '../utils'

export interface HeatmapPoint {
  longitude: number
  latitude: number
  weight: number
}

export interface HeatmapBounds {
  west: number
  south: number
  east: number
  north: number
  westUnwrapped: number
  eastUnwrapped: number
}

export interface GpuHeatmapOptions {
  mode?: 'kernel' | 'grid' | 'hex'
  radius?: number
  cellSize?: number
  gradient?: Record<number, string>
  blur?: number
  maxOpacity?: number
  minOpacity?: number
  resolution?: number
  intensity?: number
  weightField?: string
}

export interface GpuHeatmapTexture {
  canvas: HTMLCanvasElement
  bounds: HeatmapBounds
  pointCount: number
  width: number
  height: number
}

const MAX_HEATMAP_POINTS = 250_000
const DEFAULT_GRADIENT: Record<number, string> = {
  0: '#2563eb',
  0.25: '#06b6d4',
  0.5: '#22c55e',
  0.75: '#facc15',
  1: '#ef4444',
}

function normalizeLongitude360(longitude: number): number {
  return ((longitude % 360) + 360) % 360
}

function normalizeLongitude180(longitude: number): number {
  const normalized = ((longitude + 180) % 360 + 360) % 360 - 180
  return Math.abs(normalized) < 1e-10 ? 0 : normalized
}

function pointWeight(properties: unknown, weightField?: string): number {
  if (!properties || typeof properties !== 'object' || Array.isArray(properties)) return 1
  const record = properties as Record<string, unknown>
  const raw = weightField
    ? record[weightField]
    : record.weight ?? record.value ?? record.density
  if (raw === undefined) return 1
  return typeof raw === 'number' && Number.isFinite(raw) ? Math.max(0, raw) : 1
}

export function prepareHeatmapPoints(
  data: Record<string, unknown>,
  weightField?: string,
): HeatmapPoint[] {
  const features = Array.isArray(data.features) ? data.features : []
  const points: HeatmapPoint[] = []

  for (const feature of features) {
    if (!feature || typeof feature !== 'object' || Array.isArray(feature)) continue
    const record = feature as Record<string, unknown>
    const geometry = record.geometry
    if (!geometry || typeof geometry !== 'object' || Array.isArray(geometry)) continue
    const geom = geometry as Record<string, unknown>
    const weight = pointWeight(record.properties, weightField)

    if (geom.type === 'Point' && Array.isArray(geom.coordinates)) {
      const longitude = Number(geom.coordinates[0])
      const latitude = Number(geom.coordinates[1])
      if (
        Number.isFinite(longitude)
        && Number.isFinite(latitude)
        && latitude >= -90
        && latitude <= 90
      ) {
        points.push({ longitude, latitude, weight })
      }
    } else if (geom.type === 'MultiPoint' && Array.isArray(geom.coordinates)) {
      for (const coordinate of geom.coordinates) {
        if (!Array.isArray(coordinate)) continue
        const longitude = Number(coordinate[0])
        const latitude = Number(coordinate[1])
        if (
          Number.isFinite(longitude)
          && Number.isFinite(latitude)
          && latitude >= -90
          && latitude <= 90
        ) {
          points.push({ longitude, latitude, weight })
        }
      }
    }

    if (points.length > MAX_HEATMAP_POINTS) {
      throw new Error(`Heatmap point limit exceeded (${MAX_HEATMAP_POINTS})`)
    }
  }

  return points
}

export function computeHeatmapBounds(points: readonly HeatmapPoint[]): HeatmapBounds {
  if (!points.length) throw new Error('Heatmap requires at least one point')

  const longitudes = points
    .map(point => normalizeLongitude360(point.longitude))
    .sort((a, b) => a - b)
  let largestGap = -1
  let intervalStart = longitudes[0]!
  for (let index = 0; index < longitudes.length; index++) {
    const current = longitudes[index]!
    const next = index === longitudes.length - 1
      ? longitudes[0]! + 360
      : longitudes[index + 1]!
    const gap = next - current
    if (gap > largestGap) {
      largestGap = gap
      intervalStart = index === longitudes.length - 1 ? longitudes[0]! : next
    }
  }

  let intervalEnd = intervalStart
  for (const longitude of longitudes) {
    const unwrapped = longitude < intervalStart ? longitude + 360 : longitude
    intervalEnd = Math.max(intervalEnd, unwrapped)
  }

  let south = Infinity
  let north = -Infinity
  for (const point of points) {
    south = Math.min(south, point.latitude)
    north = Math.max(north, point.latitude)
  }

  const longitudeSpan = intervalEnd - intervalStart
  const latitudeSpan = north - south
  const longitudePadding = longitudeSpan > 0 ? Math.max(longitudeSpan * 0.04, 0.001) : 0.02
  const latitudePadding = latitudeSpan > 0 ? Math.max(latitudeSpan * 0.04, 0.001) : 0.02

  let westUnwrapped = intervalStart - longitudePadding
  let eastUnwrapped = intervalEnd + longitudePadding
  south = Math.max(-90, south - latitudePadding)
  north = Math.min(90, north + latitudePadding)

  if (eastUnwrapped - westUnwrapped >= 359.999) {
    westUnwrapped = -180
    eastUnwrapped = 180
  }

  return {
    west: normalizeLongitude180(westUnwrapped),
    south,
    east: normalizeLongitude180(eastUnwrapped),
    north,
    westUnwrapped,
    eastUnwrapped,
  }
}

function unwrapLongitude(longitude: number, bounds: HeatmapBounds): number {
  if (bounds.westUnwrapped === -180 && bounds.eastUnwrapped === 180) {
    return normalizeLongitude180(longitude)
  }
  let value = normalizeLongitude360(longitude)
  while (value < bounds.westUnwrapped) value += 360
  while (
    value > bounds.eastUnwrapped
    && value - 360 >= bounds.westUnwrapped
  ) value -= 360
  return value
}

function chooseTextureSize(
  pointCount: number,
  bounds: HeatmapBounds,
  requestedResolution?: number,
): { width: number, height: number, maxDimension: number } {
  const maxDimension = Math.round(requestedResolution ?? (
    pointCount <= 5_000 ? 512 : pointCount <= 30_000 ? 1024 : 2048
  ))
  const longitudeSpan = Math.max(1e-6, bounds.eastUnwrapped - bounds.westUnwrapped)
  const latitudeSpan = Math.max(1e-6, bounds.north - bounds.south)
  const midLatitude = (bounds.north + bounds.south) / 2
  const aspect = Math.max(
    0.125,
    Math.min(8, longitudeSpan * Math.max(0.1, Math.cos(midLatitude * Math.PI / 180)) / latitudeSpan),
  )

  if (aspect >= 1) {
    return {
      width: maxDimension,
      height: Math.max(64, Math.round(maxDimension / aspect)),
      maxDimension,
    }
  }
  return {
    width: Math.max(64, Math.round(maxDimension * aspect)),
    height: maxDimension,
    maxDimension,
  }
}

function createShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type)
  if (!shader) throw new Error('Could not allocate heatmap shader')
  gl.shaderSource(shader, source)
  gl.compileShader(shader)
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const detail = gl.getShaderInfoLog(shader) || 'unknown shader compile error'
    gl.deleteShader(shader)
    throw new Error(`Heatmap shader compilation failed: ${detail}`)
  }
  return shader
}

function createProgram(
  gl: WebGL2RenderingContext,
  vertexSource: string,
  fragmentSource: string,
): WebGLProgram {
  const vertex = createShader(gl, gl.VERTEX_SHADER, vertexSource)
  const fragment = createShader(gl, gl.FRAGMENT_SHADER, fragmentSource)
  const program = gl.createProgram()
  if (!program) {
    gl.deleteShader(vertex)
    gl.deleteShader(fragment)
    throw new Error('Could not allocate heatmap shader program')
  }
  gl.attachShader(program, vertex)
  gl.attachShader(program, fragment)
  gl.linkProgram(program)
  gl.deleteShader(vertex)
  gl.deleteShader(fragment)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const detail = gl.getProgramInfoLog(program) || 'unknown program link error'
    gl.deleteProgram(program)
    throw new Error(`Heatmap shader linking failed: ${detail}`)
  }
  return program
}

function createGradientTexture(
  gl: WebGL2RenderingContext,
  gradient: Record<number, string> | undefined,
): WebGLTexture {
  const stops = Object.entries(gradient ?? DEFAULT_GRADIENT)
    .map(([offset, color]) => ({ offset: Number(offset), color: parseColor(color) }))
    .filter(stop => Number.isFinite(stop.offset) && stop.offset >= 0 && stop.offset <= 1)
    .sort((a, b) => a.offset - b.offset)
  if (!stops.length) throw new Error('Heatmap gradient must contain at least one valid color stop')
  if (stops[0]!.offset > 0) stops.unshift({ offset: 0, color: stops[0]!.color })
  if (stops[stops.length - 1]!.offset < 1) {
    stops.push({ offset: 1, color: stops[stops.length - 1]!.color })
  }

  const bytes = new Uint8Array(256 * 4)
  let stopIndex = 0
  for (let index = 0; index < 256; index++) {
    const t = index / 255
    while (stopIndex < stops.length - 2 && t > stops[stopIndex + 1]!.offset) stopIndex++
    const left = stops[stopIndex]!
    const right = stops[Math.min(stopIndex + 1, stops.length - 1)]!
    const span = Math.max(1e-9, right.offset - left.offset)
    const local = Math.max(0, Math.min(1, (t - left.offset) / span))
    bytes[index * 4] = Math.round((left.color.red + (right.color.red - left.color.red) * local) * 255)
    bytes[index * 4 + 1] = Math.round((left.color.green + (right.color.green - left.color.green) * local) * 255)
    bytes[index * 4 + 2] = Math.round((left.color.blue + (right.color.blue - left.color.blue) * local) * 255)
    bytes[index * 4 + 3] = 255
  }

  const texture = gl.createTexture()
  if (!texture) throw new Error('Could not allocate heatmap gradient texture')
  gl.bindTexture(gl.TEXTURE_2D, texture)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, bytes)
  return texture
}

const ACCUMULATION_VERTEX = `#version 300 es
layout(location=0) in vec2 aCorner;
layout(location=1) in vec3 aPoint;
uniform vec2 uResolution;
uniform vec2 uRadius;
out vec2 vCorner;
out float vWeight;
void main() {
  vec2 center = aPoint.xy * 2.0 - 1.0;
  vec2 offset = aCorner * uRadius * 2.0 / uResolution;
  gl_Position = vec4(center + offset, 0.0, 1.0);
  vCorner = aCorner;
  vWeight = aPoint.z;
}`

const ACCUMULATION_FRAGMENT = `#version 300 es
precision highp float;
in vec2 vCorner;
in float vWeight;
uniform float uBlur;
uniform float uDensityScale;
uniform int uShape;
out vec4 outColor;
void main() {
  float kernel = 1.0;
  if (uShape == 0) {
    float distanceFromCenter = length(vCorner);
    if (distanceFromCenter > 1.0) discard;
    float sigma = mix(0.18, 0.48, clamp(uBlur, 0.0, 1.0));
    kernel = exp(-0.5 * distanceFromCenter * distanceFromCenter / (sigma * sigma));
    kernel *= 1.0 - smoothstep(0.88, 1.0, distanceFromCenter);
  } else if (uShape == 2) {
    if (abs(vCorner.x) > 1.0 - 0.5 * abs(vCorner.y)) discard;
  }
  outColor = vec4(vWeight * kernel / uDensityScale, 0.0, 0.0, 0.0);
}`

const COLOR_VERTEX = `#version 300 es
layout(location=0) in vec2 aPosition;
out vec2 vUv;
void main() {
  gl_Position = vec4(aPosition, 0.0, 1.0);
  vUv = aPosition * 0.5 + 0.5;
}`

const COLOR_FRAGMENT = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uDensity;
uniform sampler2D uGradient;
uniform float uIntensity;
uniform float uMinOpacity;
uniform float uMaxOpacity;
out vec4 outColor;
void main() {
  float density = texture(uDensity, vUv).r;
  if (density <= 0.0001) {
    outColor = vec4(0.0);
    return;
  }
  float mapped = 1.0 - exp(-density * max(0.01, uIntensity) * 2.0);
  vec3 color = texture(uGradient, vec2(clamp(mapped, 0.0, 1.0), 0.5)).rgb;
  float alpha = mix(uMinOpacity, uMaxOpacity, clamp(mapped, 0.0, 1.0));
  outColor = vec4(color, alpha);
}`

function location(gl: WebGL2RenderingContext, program: WebGLProgram, name: string): WebGLUniformLocation {
  const value = gl.getUniformLocation(program, name)
  if (!value) throw new Error(`Heatmap shader uniform not found: ${name}`)
  return value
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function buildTexturePointData(
  points: readonly HeatmapPoint[],
  bounds: HeatmapBounds,
  width: number,
  height: number,
  mode: 'kernel' | 'grid' | 'hex',
  radius: number,
  cellSize: number,
  blur: number,
): {
  data: Float32Array
  instanceCount: number
  radiusX: number
  radiusY: number
  densityScale: number
  shapeMode: number
} {
  const longitudeSpan = Math.max(1e-9, bounds.eastUnwrapped - bounds.westUnwrapped)
  const latitudeSpan = Math.max(1e-9, bounds.north - bounds.south)

  if (mode === 'kernel') {
    let maxWeight = 1e-9
    for (const point of points) maxWeight = Math.max(maxWeight, point.weight)
    const data = new Float32Array(points.length * 3)
    let normalizedWeightSum = 0
    for (let index = 0; index < points.length; index++) {
      const point = points[index]!
      const normalizedWeight = point.weight / maxWeight
      normalizedWeightSum += normalizedWeight
      data[index * 3] = (unwrapLongitude(point.longitude, bounds) - bounds.westUnwrapped) / longitudeSpan
      data[index * 3 + 1] = (point.latitude - bounds.south) / latitudeSpan
      data[index * 3 + 2] = normalizedWeight
    }
    const sigma = 0.18 + (0.48 - 0.18) * blur
    const effectiveKernelArea = 2 * Math.PI * sigma * sigma * radius * radius
    const expectedOverlap = normalizedWeightSum * effectiveKernelArea / (width * height)
    return {
      data,
      instanceCount: points.length,
      radiusX: radius,
      radiusY: radius,
      densityScale: Math.max(1, expectedOverlap * 1.6),
      shapeMode: 0,
    }
  }

  const bins = new Map<string, { x: number; y: number; weight: number }>()
  const size = clamp(cellSize, 6, 256)
  const hexHeight = size * Math.sqrt(3) / 2
  const hexXStep = size * 0.75
  let maxBinWeight = 1e-9

  for (const point of points) {
    const x = (unwrapLongitude(point.longitude, bounds) - bounds.westUnwrapped) / longitudeSpan * width
    const y = (point.latitude - bounds.south) / latitudeSpan * height
    let centerX: number
    let centerY: number
    let key: string
    if (mode === 'grid') {
      const col = Math.floor(x / size)
      const row = Math.floor(y / size)
      centerX = (col + 0.5) * size
      centerY = (row + 0.5) * size
      key = `${col}:${row}`
    } else {
      const col = Math.round(x / hexXStep)
      const yOffset = Math.abs(col % 2) * hexHeight / 2
      const row = Math.round((y - yOffset) / hexHeight)
      centerX = col * hexXStep
      centerY = row * hexHeight + yOffset
      key = `${col}:${row}`
    }
    const current = bins.get(key)
    if (current) {
      current.weight += point.weight
      maxBinWeight = Math.max(maxBinWeight, current.weight)
    } else {
      const entry = { x: centerX, y: centerY, weight: point.weight }
      bins.set(key, entry)
      maxBinWeight = Math.max(maxBinWeight, entry.weight)
    }
  }

  const data = new Float32Array(bins.size * 3)
  let index = 0
  for (const bin of bins.values()) {
    data[index * 3] = clamp(bin.x / width, 0, 1)
    data[index * 3 + 1] = clamp(bin.y / height, 0, 1)
    data[index * 3 + 2] = bin.weight / maxBinWeight
    index++
  }
  return {
    data,
    instanceCount: bins.size,
    radiusX: mode === 'grid' ? size * 0.47 : size * 0.49,
    radiusY: mode === 'grid' ? size * 0.47 : hexHeight * 0.49,
    densityScale: 1,
    shapeMode: mode === 'grid' ? 1 : 2,
  }
}

export function renderGpuHeatmapTexture(
  data: Record<string, unknown>,
  options: GpuHeatmapOptions = {},
): GpuHeatmapTexture | null {
  const points = prepareHeatmapPoints(data, options.weightField)
  if (!points.length) return null
  const bounds = computeHeatmapBounds(points)
  const requestedSize = chooseTextureSize(points.length, bounds, options.resolution)

  const gpuCanvas = document.createElement('canvas')
  const gl = gpuCanvas.getContext('webgl2', {
    alpha: true,
    antialias: false,
    depth: false,
    stencil: false,
    premultipliedAlpha: false,
    preserveDrawingBuffer: true,
  })
  if (!gl) {
    throw new Error('GPU heatmap requires WebGL2 support')
  }

  const maxTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number
  const width = Math.min(requestedSize.width, maxTextureSize)
  const height = Math.min(requestedSize.height, maxTextureSize)
  gpuCanvas.width = width
  gpuCanvas.height = height

  const mode = options.mode ?? 'kernel'
  const radius = Math.max(1, Math.min(options.radius ?? 30, Math.max(width, height) / 2))
  const cellSize = Math.max(6, Math.min(options.cellSize ?? 36, 256))
  const blur = Math.max(0, Math.min(1, options.blur ?? 0.85))
  const intensity = Math.max(0.01, options.intensity ?? 1)
  const minOpacity = Math.max(0, Math.min(1, options.minOpacity ?? 0))
  const maxOpacity = Math.max(minOpacity, Math.min(1, options.maxOpacity ?? 0.8))
  const pointRenderData = buildTexturePointData(
    points,
    bounds,
    width,
    height,
    mode,
    radius,
    cellSize,
    blur,
  )

  const accumulationProgram = createProgram(gl, ACCUMULATION_VERTEX, ACCUMULATION_FRAGMENT)
  const colorProgram = createProgram(gl, COLOR_VERTEX, COLOR_FRAGMENT)
  const densityTexture = gl.createTexture()
  const framebuffer = gl.createFramebuffer()
  const cornerBuffer = gl.createBuffer()
  const pointBuffer = gl.createBuffer()
  const fullscreenBuffer = gl.createBuffer()
  const gradientTexture = createGradientTexture(gl, options.gradient)

  if (!densityTexture || !framebuffer || !cornerBuffer || !pointBuffer || !fullscreenBuffer) {
    throw new Error('Could not allocate GPU heatmap resources')
  }

  try {
    gl.bindTexture(gl.TEXTURE_2D, densityTexture)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)

    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer)
    gl.framebufferTexture2D(
      gl.FRAMEBUFFER,
      gl.COLOR_ATTACHMENT0,
      gl.TEXTURE_2D,
      densityTexture,
      0,
    )
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      throw new Error('GPU heatmap framebuffer is incomplete')
    }

    gl.viewport(0, 0, width, height)
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)
    gl.colorMask(true, false, false, false)
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.ONE, gl.ONE)
    gl.useProgram(accumulationProgram)

    gl.bindBuffer(gl.ARRAY_BUFFER, cornerBuffer)
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
      -1, -1, 1, -1, -1, 1,
      -1, 1, 1, -1, 1, 1,
    ]), gl.STATIC_DRAW)
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)
    gl.vertexAttribDivisor(0, 0)

    gl.bindBuffer(gl.ARRAY_BUFFER, pointBuffer)
    gl.bufferData(gl.ARRAY_BUFFER, pointRenderData.data, gl.STATIC_DRAW)
    gl.enableVertexAttribArray(1)
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 0, 0)
    gl.vertexAttribDivisor(1, 1)

    gl.uniform2f(location(gl, accumulationProgram, 'uResolution'), width, height)
    gl.uniform2f(
      location(gl, accumulationProgram, 'uRadius'),
      pointRenderData.radiusX,
      pointRenderData.radiusY,
    )
    gl.uniform1f(location(gl, accumulationProgram, 'uBlur'), blur)
    gl.uniform1f(location(gl, accumulationProgram, 'uDensityScale'), pointRenderData.densityScale)
    gl.uniform1i(location(gl, accumulationProgram, 'uShape'), pointRenderData.shapeMode)
    gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, pointRenderData.instanceCount)

    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.disable(gl.BLEND)
    gl.colorMask(true, true, true, true)
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)
    gl.useProgram(colorProgram)

    gl.bindBuffer(gl.ARRAY_BUFFER, fullscreenBuffer)
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
      -1, -1,
      3, -1,
      -1, 3,
    ]), gl.STATIC_DRAW)
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)
    gl.vertexAttribDivisor(0, 0)

    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, densityTexture)
    gl.uniform1i(location(gl, colorProgram, 'uDensity'), 0)
    gl.activeTexture(gl.TEXTURE1)
    gl.bindTexture(gl.TEXTURE_2D, gradientTexture)
    gl.uniform1i(location(gl, colorProgram, 'uGradient'), 1)
    gl.uniform1f(location(gl, colorProgram, 'uIntensity'), intensity)
    gl.uniform1f(location(gl, colorProgram, 'uMinOpacity'), minOpacity)
    gl.uniform1f(location(gl, colorProgram, 'uMaxOpacity'), maxOpacity)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
    gl.finish()

    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const context = canvas.getContext('2d')
    if (!context) throw new Error('Could not allocate heatmap output canvas')
    context.drawImage(gpuCanvas, 0, 0)
    return { canvas, bounds, pointCount: points.length, width, height }
  } finally {
    gl.deleteBuffer(cornerBuffer)
    gl.deleteBuffer(pointBuffer)
    gl.deleteBuffer(fullscreenBuffer)
    gl.deleteFramebuffer(framebuffer)
    gl.deleteTexture(densityTexture)
    gl.deleteTexture(gradientTexture)
    gl.deleteProgram(accumulationProgram)
    gl.deleteProgram(colorProgram)
    gl.getExtension('WEBGL_lose_context')?.loseContext()
  }
}
