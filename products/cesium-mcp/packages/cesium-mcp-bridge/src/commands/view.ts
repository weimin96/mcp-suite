import * as Cesium from 'cesium'
import type {
  FlyToParams,
  SetViewParams,
  ViewState,
  ZoomToExtentParams,
  SaveViewpointParams,
  LoadViewpointParams,
  SetSceneModeParams,
  SceneModeState,
} from '../types'
import { validateCoordinate } from '../utils'

/**
 * 将用户期望的相机高度(height)转换为 HeadingPitchRange 的 range（斜距）。
 * pitch=-90 时 range=height（正上方），pitch 越浅 range 越大。
 */
function _heightToRange(height: number, pitchDeg: number): number {
  const absSin = Math.abs(Math.sin(Cesium.Math.toRadians(pitchDeg)))
  // 接近水平时(sin→0)限制最大 range 为 height*10，避免极端值
  return absSin > 0.05 ? height / absSin : height * 10
}

const activeFlights = new WeakMap<Cesium.Viewer, symbol>()
const DEFAULT_3D_PITCH = Cesium.Math.toRadians(-45)
const MIN_PERSPECTIVE_PITCH = Cesium.Math.toRadians(-70)
const MAX_PERSPECTIVE_PITCH = Cesium.Math.toRadians(-35)

interface SceneModeMemory {
  heading: number
  pitch: number
}

const sceneModeMemory = new WeakMap<Cesium.Viewer, SceneModeMemory>()

function normalizeUnsignedDegrees(value: number): number {
  const normalized = ((value % 360) + 360) % 360
  return Math.abs(normalized) < 1e-10 ? 0 : normalized
}

function normalizeSignedDegrees(value: number): number {
  const normalized = ((value + 180) % 360 + 360) % 360 - 180
  return Math.abs(normalized) < 1e-10 ? 0 : normalized
}

function perspectivePitch(pitch: number): number {
  if (!Number.isFinite(pitch) || pitch < MIN_PERSPECTIVE_PITCH || pitch > MAX_PERSPECTIVE_PITCH) {
    return DEFAULT_3D_PITCH
  }
  return pitch
}

function remember3DOrientation(viewer: Cesium.Viewer): void {
  sceneModeMemory.set(viewer, {
    heading: Number.isFinite(viewer.camera.heading) ? viewer.camera.heading : 0,
    pitch: perspectivePitch(viewer.camera.pitch),
  })
}

function setRectangleView(viewer: Cesium.Viewer, rectangle: Cesium.Rectangle, mode: '2D' | '3D'): void {
  viewer.camera.setView({ destination: rectangle })
  if (mode === '2D') return

  const fitHeight = Math.max(1_000, viewer.camera.positionCartographic.height)
  const memory = sceneModeMemory.get(viewer)
  const heading = memory?.heading ?? 0
  const pitch = memory?.pitch ?? DEFAULT_3D_PITCH
  const center = Cesium.Rectangle.center(rectangle)
  const target = Cesium.Cartesian3.fromRadians(center.longitude, center.latitude, 0)
  // Cesium's rectangle fit height is calibrated for a top-down camera.  Using
  // the raw slant range at an oblique pitch makes the visible area roughly
  // 2–3× wider, which feels like a large zoom-out during 2D → 3D.  Keep the
  // vertical component near half of the fitted height so the apparent scale
  // stays close while still giving the 3D view useful perspective.
  const range = fitHeight * 0.48 / Math.max(0.2, Math.abs(Math.sin(pitch)))

  viewer.camera.lookAt(target, new Cesium.HeadingPitchRange(heading, pitch, range))
  viewer.camera.lookAtTransform(Cesium.Matrix4.IDENTITY)
}

function cameraFlight(
  viewer: Cesium.Viewer,
  duration: number,
  start: (done: () => void) => void,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const id = Symbol('flight')
    let settled = false
    const cleanup = () => {
      clearTimeout(fallback)
      signal?.removeEventListener('abort', abort)
      if (activeFlights.get(viewer) === id) activeFlights.delete(viewer)
    }
    const done = () => {
      if (settled) return
      settled = true
      cleanup()
      resolve()
    }
    const abort = () => {
      if (settled) return
      settled = true
      const ownsFlight = activeFlights.get(viewer) === id
      cleanup()
      if (ownsFlight) viewer.camera.cancelFlight()
      reject(signal?.reason)
    }
    // Some Cesium flights do not call complete/cancel when already at the destination.
    const fallback = setTimeout(done, (duration + 1) * 1000)
    activeFlights.set(viewer, id)
    signal?.addEventListener('abort', abort, { once: true })
    try { start(done) } catch (error) {
      settled = true
      cleanup()
      reject(error)
    }
  })
}

export function flyTo(viewer: Cesium.Viewer, params: FlyToParams, signal?: AbortSignal): Promise<void> {
  const {
    longitude,
    latitude,
    height = 50000,
    heading = 0,
    pitch = -45,
    duration = 2,
  } = params

  validateCoordinate(longitude, latitude, height)

  const target = Cesium.Cartesian3.fromDegrees(longitude, latitude, 0)
  const range = _heightToRange(height, pitch)

  return cameraFlight(viewer, duration, done => {
    viewer.camera.flyToBoundingSphere(new Cesium.BoundingSphere(target, 0), {
      duration,
      offset: new Cesium.HeadingPitchRange(
        Cesium.Math.toRadians(heading),
        Cesium.Math.toRadians(pitch),
        range,
      ),
      complete: done,
      cancel: done,
    })
  }, signal)
}

export function setView(viewer: Cesium.Viewer, params: SetViewParams): void {
  const { longitude, latitude, height = 50000, heading = 0, pitch = -45, roll } = params
  validateCoordinate(longitude, latitude, height)

  viewer.camera.cancelFlight()
  viewer.camera.setView({
    destination: Cesium.Cartesian3.fromDegrees(longitude, latitude, height),
    orientation: {
      heading: Cesium.Math.toRadians(heading),
      pitch: Cesium.Math.toRadians(pitch),
      roll: Cesium.Math.toRadians(roll ?? 0),
    },
  })
}

function computeVisibleRectangle(viewer: Cesium.Viewer): Cesium.Rectangle | undefined {
  if (viewer.scene.mode === Cesium.SceneMode.SCENE2D) {
    const projection = viewer.scene.mapProjection
    const frustum = viewer.camera.frustum as Cesium.OrthographicOffCenterFrustum | undefined
    const position = viewer.camera.position
    const left = frustum?.left
    const right = frustum?.right
    const bottom = frustum?.bottom
    const top = frustum?.top
    if (
      projection
      && frustum
      && position
      && typeof left === 'number'
      && typeof right === 'number'
      && typeof bottom === 'number'
      && typeof top === 'number'
      && Number.isFinite(left)
      && Number.isFinite(right)
      && Number.isFinite(bottom)
      && Number.isFinite(top)
      && Number.isFinite(position.x)
      && Number.isFinite(position.y)
    ) {
      const southwest = projection.unproject(new Cesium.Cartesian3(
        position.x + left,
        position.y + bottom,
        0,
      ))
      const northeast = projection.unproject(new Cesium.Cartesian3(
        position.x + right,
        position.y + top,
        0,
      ))
      if (southwest && northeast) {
        return new Cesium.Rectangle(
          Math.max(-Math.PI, Math.min(Math.PI, southwest.longitude)),
          Math.max(-Math.PI / 2, Math.min(Math.PI / 2, southwest.latitude)),
          Math.max(-Math.PI, Math.min(Math.PI, northeast.longitude)),
          Math.max(-Math.PI / 2, Math.min(Math.PI / 2, northeast.latitude)),
        )
      }
    }
  }
  return viewer.camera.computeViewRectangle(viewer.scene.globe.ellipsoid)
}

function computeTransitionRectangle(viewer: Cesium.Viewer): Cesium.Rectangle | undefined {
  if (
    viewer.scene.mode !== Cesium.SceneMode.SCENE3D
    || typeof viewer.camera.pickEllipsoid !== 'function'
  ) {
    return computeVisibleRectangle(viewer)
  }

  const canvas = viewer.scene.canvas
  const width = canvas.clientWidth
  const height = canvas.clientHeight
  if (!(width > 0) || !(height > 0)) return computeVisibleRectangle(viewer)

  const ellipsoid = viewer.scene.globe.ellipsoid
  const samples: Cesium.Cartographic[] = []
  const xs = [0.15, 0.5, 0.85]
  const ys = [0.3, 0.5, 0.75]
  for (const x of xs) {
    for (const y of ys) {
      const hit = viewer.camera.pickEllipsoid(
        new Cesium.Cartesian2(width * x, height * y),
        ellipsoid,
      )
      if (!hit) continue
      samples.push(Cesium.Cartographic.fromCartesian(hit, ellipsoid))
    }
  }
  return samples.length >= 3
    ? Cesium.Rectangle.fromCartographicArray(samples)
    : computeVisibleRectangle(viewer)
}

export function getView(viewer: Cesium.Viewer): ViewState {
  const carto = viewer.camera.positionCartographic
  const sceneMode = viewer.scene.mode === Cesium.SceneMode.SCENE2D
    ? '2D'
    : viewer.scene.mode === Cesium.SceneMode.SCENE3D
      ? '3D'
      : undefined
  const rectangle = computeVisibleRectangle(viewer)
  const bounds = rectangle
    ? [
        Cesium.Math.toDegrees(rectangle.west),
        Cesium.Math.toDegrees(rectangle.south),
        Cesium.Math.toDegrees(rectangle.east),
        Cesium.Math.toDegrees(rectangle.north),
      ] as [number, number, number, number]
    : undefined
  return {
    longitude: Cesium.Math.toDegrees(carto.longitude),
    latitude: Cesium.Math.toDegrees(carto.latitude),
    height: carto.height,
    heading: normalizeUnsignedDegrees(Cesium.Math.toDegrees(viewer.camera.heading)),
    pitch: Cesium.Math.toDegrees(viewer.camera.pitch),
    roll: normalizeSignedDegrees(Cesium.Math.toDegrees(viewer.camera.roll)),
    ...(sceneMode ? { sceneMode } : {}),
    ...(bounds ? { bounds } : {}),
  }
}

export function zoomToExtent(viewer: Cesium.Viewer, params: ZoomToExtentParams, signal?: AbortSignal): Promise<void> {
  const { bbox, duration = 1.5 } = params
  const [west, south, east, north] = bbox

  return cameraFlight(viewer, duration, done => {
    viewer.camera.flyTo({
      destination: Cesium.Rectangle.fromDegrees(west, south, east, north),
      duration,
      complete: done,
      cancel: done,
    })
  }, signal)
}

export function getSceneMode(viewer: Cesium.Viewer): SceneModeState {
  if (viewer.scene.mode === Cesium.SceneMode.SCENE2D) return { mode: '2D' }
  if (viewer.scene.mode === Cesium.SceneMode.SCENE3D) return { mode: '3D' }
  if (viewer.scene.mode === Cesium.SceneMode.COLUMBUS_VIEW) return { mode: 'COLUMBUS' }
  return { mode: 'MORPHING' }
}

export function setSceneMode(viewer: Cesium.Viewer, params: SetSceneModeParams): Promise<SceneModeState> {
  const duration = params.duration ?? 0.8
  const current = getSceneMode(viewer)
  if (current.mode === params.mode) return Promise.resolve(current)
  const visibleRectangle = computeTransitionRectangle(viewer)
  if (current.mode === '3D') remember3DOrientation(viewer)

  return new Promise((resolve, reject) => {
    let settled = false
    let removeListener: (() => void) | undefined
    const fallback = setTimeout(done, (duration + 1) * 1000)

    function cleanup() {
      clearTimeout(fallback)
      removeListener?.()
    }

    function done() {
      if (settled) return
      settled = true
      cleanup()
      if (visibleRectangle) {
        setRectangleView(viewer, visibleRectangle, params.mode)
      }
      resolve(getSceneMode(viewer))
    }

    try {
      removeListener = viewer.scene.morphComplete.addEventListener(done)
      if (params.mode === '2D') viewer.scene.morphTo2D(duration)
      else viewer.scene.morphTo3D(duration)
      if (duration === 0) queueMicrotask(done)
    } catch (error) {
      settled = true
      cleanup()
      reject(error)
    }
  })
}

// ==================== Viewpoint Bookmarks ====================

const _viewpoints = new WeakMap<Cesium.Viewer, Map<string, ViewState>>()
export const MAX_VIEWPOINT_BOOKMARKS = 128

function viewpointsFor(viewer: Cesium.Viewer): Map<string, ViewState> {
  let viewpoints = _viewpoints.get(viewer)
  if (!viewpoints) {
    viewpoints = new Map()
    _viewpoints.set(viewer, viewpoints)
  }
  return viewpoints
}

export function saveViewpoint(viewer: Cesium.Viewer, params: SaveViewpointParams): ViewState {
  const state = getView(viewer)
  const viewpoints = viewpointsFor(viewer)
  if (!viewpoints.has(params.name) && viewpoints.size >= MAX_VIEWPOINT_BOOKMARKS) {
    throw new Error(`Viewpoint bookmark limit reached (${MAX_VIEWPOINT_BOOKMARKS})`)
  }
  viewpoints.set(params.name, state)
  return state
}

export function loadViewpoint(viewer: Cesium.Viewer, params: LoadViewpointParams): ViewState | null {
  const state = viewpointsFor(viewer).get(params.name)
  if (!state) return null
  const duration = params.duration ?? 2
  if (duration > 0) {
    flyTo(viewer, { ...state, duration })
  } else {
    setView(viewer, state)
  }
  return state
}

export function listViewpoints(viewer: Cesium.Viewer): { name: string; state: ViewState }[] {
  return Array.from(viewpointsFor(viewer).entries()).map(([name, state]) => ({ name, state }))
}

export function clearViewpoints(viewer: Cesium.Viewer): void {
  _viewpoints.delete(viewer)
}
