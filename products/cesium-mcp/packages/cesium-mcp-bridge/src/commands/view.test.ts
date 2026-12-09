import { describe, it, expect, vi } from 'vitest'

vi.mock('cesium', () => ({
  Math: {
    toDegrees: (r: number) => r * (180 / Math.PI),
    toRadians: (d: number) => d * (Math.PI / 180),
  },
  Cartesian3: {
    fromDegrees: (lon: number, lat: number, h?: number) => ({ _lon: lon, _lat: lat, _h: h ?? 0 }),
    fromRadians: (lon: number, lat: number, h?: number) => ({ _lon: lon, _lat: lat, _h: h ?? 0 }),
  },
  Rectangle: {
    fromDegrees: (w: number, s: number, e: number, n: number) => ({ west: w, south: s, east: e, north: n }),
    center: (rectangle: any) => ({
      longitude: (rectangle.west + rectangle.east) / 2,
      latitude: (rectangle.south + rectangle.north) / 2,
    }),
  },
  BoundingSphere: class { center: any; radius: number; constructor(c: any, r: number) { this.center = c; this.radius = r } },
  HeadingPitchRange: class { heading: number; pitch: number; range: number; constructor(h: number, p: number, r: number) { this.heading = h; this.pitch = p; this.range = r } },
  SceneMode: {
    MORPHING: 0,
    COLUMBUS_VIEW: 1,
    SCENE2D: 2,
    SCENE3D: 3,
  },
  Matrix4: { IDENTITY: 'IDENTITY' },
  default: {},
}))

import {
  saveViewpoint,
  loadViewpoint,
  listViewpoints,
  setView,
  flyTo,
  zoomToExtent,
  getView,
  getSceneMode,
  setSceneMode,
} from './view.js'
import { MAX_VIEWPOINT_BOOKMARKS } from './view.js'

function makeViewer(pos = { lon: 116.4, lat: 39.9, height: 5000, heading: 0, pitch: -45, roll: 0 }) {
  const lonRad = pos.lon * (Math.PI / 180)
  const latRad = pos.lat * (Math.PI / 180)
  const headingRad = pos.heading * (Math.PI / 180)
  const pitchRad = pos.pitch * (Math.PI / 180)
  const rollRad = pos.roll * (Math.PI / 180)

  let flyToCalled = false
  let setViewCalled = false
  let setViewOptions: any
  const viewRectangle = {
    west: 113.7 * (Math.PI / 180),
    south: 22.4 * (Math.PI / 180),
    east: 114.6 * (Math.PI / 180),
    north: 22.9 * (Math.PI / 180),
  }
  const morphListeners = new Set<() => void>()
  const scene = {
    mode: 3,
    globe: { ellipsoid: {} },
    morphComplete: {
      addEventListener: (listener: () => void) => {
        morphListeners.add(listener)
        return () => morphListeners.delete(listener)
      },
    },
    morphTo2D: (_duration: number) => {
      scene.mode = 2
      for (const listener of [...morphListeners]) listener()
    },
    morphTo3D: (_duration: number) => {
      scene.mode = 3
      for (const listener of [...morphListeners]) listener()
    },
  }

  return {
    camera: {
      positionCartographic: { longitude: lonRad, latitude: latRad, height: pos.height },
      heading: headingRad,
      pitch: pitchRad,
      roll: rollRad,
      flyTo: (opts: any) => { flyToCalled = true; opts.complete?.() },
      flyToBoundingSphere: (_bs: any, opts: any) => { flyToCalled = true; opts.complete?.() },
      setView: (options: any) => { setViewCalled = true; setViewOptions = options },
      computeViewRectangle: () => viewRectangle,
      lookAt: vi.fn(),
      lookAtTransform: vi.fn(),
      cancelFlight: vi.fn(),
    },
    scene,
    get _flyToCalled() { return flyToCalled },
    get _setViewCalled() { return setViewCalled },
    get _setViewOptions() { return setViewOptions },
  } as any
}

describe('scene mode', () => {
  it('switches between Cesium 2D and 3D modes and reports the current mode', async () => {
    const viewer = makeViewer()
    expect(getSceneMode(viewer)).toEqual({ mode: '3D' })

    await expect(setSceneMode(viewer, { mode: '2D', duration: 0.2 }))
      .resolves.toEqual({ mode: '2D' })
    expect(viewer._setViewOptions.destination.west).toBeCloseTo(113.7 * Math.PI / 180)
    await expect(setSceneMode(viewer, { mode: '3D', duration: 0.2 }))
      .resolves.toEqual({ mode: '3D' })
    expect(viewer._setViewOptions.destination.west).toBeCloseTo(113.7 * Math.PI / 180)
    expect(viewer.camera.lookAt).toHaveBeenCalledOnce()
    expect(viewer.camera.lookAt.mock.calls[0][1].pitch).toBeCloseTo(-45 * Math.PI / 180)
    expect(viewer.camera.lookAtTransform).toHaveBeenCalledWith('IDENTITY')
  })

  it('normalizes a near-horizon 3D pitch before returning from 2D', async () => {
    const viewer = makeViewer({
      lon: 114.1,
      lat: 22.6,
      height: 80000,
      heading: 12,
      pitch: -20,
      roll: 0,
    })

    await setSceneMode(viewer, { mode: '2D', duration: 0 })
    await setSceneMode(viewer, { mode: '3D', duration: 0 })

    expect(viewer.camera.lookAt).toHaveBeenCalledOnce()
    expect(viewer.camera.lookAt.mock.calls[0][1].heading).toBeCloseTo(12 * Math.PI / 180)
    expect(viewer.camera.lookAt.mock.calls[0][1].pitch).toBeCloseTo(-45 * Math.PI / 180)
  })
})

describe('setView', () => {
  it('cancels camera motion and settles the pending flight', async () => {
    const controller = new AbortController()
    const viewer = makeViewer()
    viewer.camera.flyToBoundingSphere = vi.fn()
    viewer.camera.cancelFlight = vi.fn()
    const pending = flyTo(viewer, { longitude: 0, latitude: 0 }, controller.signal)
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(viewer.camera.cancelFlight).toHaveBeenCalledOnce()
  })

  it('does not let an older cancellation stop a newer camera flight', async () => {
    const controller = new AbortController()
    const viewer = makeViewer()
    let finish!: () => void
    viewer.camera.flyToBoundingSphere = vi.fn()
    viewer.camera.flyTo = (options: any) => { finish = options.complete }
    viewer.camera.cancelFlight = vi.fn()
    const older = flyTo(viewer, { longitude: 0, latitude: 0 }, controller.signal)
    const newer = zoomToExtent(viewer, { bbox: [0, 0, 1, 1] })
    controller.abort()
    await expect(older).rejects.toMatchObject({ name: 'AbortError' })
    expect(viewer.camera.cancelFlight).not.toHaveBeenCalled()
    finish()
    await newer
  })

  it('sets the camera position and orientation directly so getView state can round-trip', () => {
    const viewer = makeViewer()
    setView(viewer, {
      longitude: 116.4,
      latitude: 39.9,
      height: 12345,
      heading: 12,
      pitch: -33,
      roll: 30,
    })

    expect(viewer.camera.cancelFlight).toHaveBeenCalledOnce()
    expect(viewer._setViewOptions.destination).toEqual({ _lon: 116.4, _lat: 39.9, _h: 12345 })
    expect(viewer._setViewOptions.orientation.heading).toBeCloseTo(12 * Math.PI / 180)
    expect(viewer._setViewOptions.orientation.pitch).toBeCloseTo(-33 * Math.PI / 180)
    expect(viewer._setViewOptions.orientation.roll).toBeCloseTo(Math.PI / 6)
  })
})

describe('getView', () => {
  it('normalizes heading and roll so the returned state can be passed back to setView', () => {
    const viewer = makeViewer({
      lon: 121.5,
      lat: 31.2,
      height: 1750000,
      heading: 360,
      pitch: -52,
      roll: 359.99999999999994,
    })

    const state = getView(viewer)

    expect(state.heading).toBe(0)
    expect(state.roll).toBe(0)
    expect(state.pitch).toBeCloseTo(-52)
    expect(state.sceneMode).toBe('3D')
    expect(state.bounds?.[0]).toBeCloseTo(113.7)
    expect(state.bounds?.[1]).toBeCloseTo(22.4)
    expect(state.bounds?.[2]).toBeCloseTo(114.6)
    expect(state.bounds?.[3]).toBeCloseTo(22.9)
    expect(() => setView(viewer, state)).not.toThrow()
  })
})

describe('viewpoint bookmarks', () => {
  it('saveViewpoint should save camera state and return it', () => {
    const viewer = makeViewer()
    const state = saveViewpoint(viewer, { name: 'test-save-1' })
    expect(state.longitude).toBeCloseTo(116.4, 1)
    expect(state.latitude).toBeCloseTo(39.9, 1)
    expect(state.height).toBe(5000)
  })

  it('loadViewpoint should return saved state', () => {
    const viewer = makeViewer({ lon: 120, lat: 30, height: 1000, heading: 10, pitch: -30, roll: 0 })
    saveViewpoint(viewer, { name: 'test-load-1' })

    const state = loadViewpoint(viewer, { name: 'test-load-1' })
    expect(state).not.toBeNull()
    expect(state!.longitude).toBeCloseTo(120, 1)
    expect(state!.latitude).toBeCloseTo(30, 1)
  })

  it('loadViewpoint should return null for non-existent viewpoint', () => {
    const viewer = makeViewer()
    const state = loadViewpoint(viewer, { name: 'non-existent-abc' })
    expect(state).toBeNull()
  })

  it('loadViewpoint with duration=0 should use setView (instant)', () => {
    const viewer = makeViewer()
    saveViewpoint(viewer, { name: 'test-instant-1' })
    loadViewpoint(viewer, { name: 'test-instant-1', duration: 0 })
    expect(viewer._setViewCalled).toBe(true)
  })

  it('loadViewpoint with duration>0 should use flyTo', () => {
    const viewer = makeViewer()
    saveViewpoint(viewer, { name: 'test-fly-1' })
    loadViewpoint(viewer, { name: 'test-fly-1', duration: 3 })
    expect(viewer._flyToCalled).toBe(true)
  })

  it('listViewpoints should include saved viewpoints', () => {
    const viewer = makeViewer()
    saveViewpoint(viewer, { name: 'test-list-a' })
    saveViewpoint(viewer, { name: 'test-list-b' })

    const list = listViewpoints(viewer)
    const names = list.map(v => v.name)
    expect(names).toContain('test-list-a')
    expect(names).toContain('test-list-b')
  })

  it('saveViewpoint should overwrite existing viewpoint', () => {
    const viewer = makeViewer({ lon: 100, lat: 20, height: 500, heading: 0, pitch: -45, roll: 0 })
    saveViewpoint(viewer, { name: 'test-overwrite-1' })
    viewer.camera.positionCartographic.longitude = 110 * (Math.PI / 180)
    viewer.camera.positionCartographic.latitude = 25 * (Math.PI / 180)
    viewer.camera.positionCartographic.height = 800
    saveViewpoint(viewer, { name: 'test-overwrite-1' })

    const state = loadViewpoint(viewer, { name: 'test-overwrite-1', duration: 0 })
    expect(state!.longitude).toBeCloseTo(110, 1)
  })

  it('isolates viewpoints with the same name between viewers', () => {
    const viewer1 = makeViewer({ lon: 100, lat: 20, height: 500, heading: 0, pitch: -45, roll: 0 })
    const viewer2 = makeViewer({ lon: 110, lat: 25, height: 800, heading: 0, pitch: -45, roll: 0 })

    saveViewpoint(viewer1, { name: 'shared-name' })
    saveViewpoint(viewer2, { name: 'shared-name' })

    expect(loadViewpoint(viewer1, { name: 'shared-name', duration: 0 })!.longitude).toBeCloseTo(100, 1)
    expect(loadViewpoint(viewer2, { name: 'shared-name', duration: 0 })!.longitude).toBeCloseTo(110, 1)
    expect(listViewpoints(viewer1)).toHaveLength(1)
    expect(listViewpoints(viewer2)).toHaveLength(1)
  })

  it('bounds page-local viewpoint bookmarks while still allowing overwrites', () => {
    const viewer = makeViewer()
    for (let index = 0; index < MAX_VIEWPOINT_BOOKMARKS; index++) {
      saveViewpoint(viewer, { name: `bookmark-${index}` })
    }

    expect(() => saveViewpoint(viewer, { name: 'overflow' }))
      .toThrow(`Viewpoint bookmark limit reached (${MAX_VIEWPOINT_BOOKMARKS})`)
    expect(() => saveViewpoint(viewer, { name: 'bookmark-0' })).not.toThrow()
    expect(listViewpoints(viewer)).toHaveLength(MAX_VIEWPOINT_BOOKMARKS)
  })
})
