import * as Cesium from 'cesium'
import { describe, expect, it, vi } from 'vitest'

import { CesiumBridge } from './bridge.js'
import type { BridgeExecutor, CesiumBridgeOptions } from './bridge.js'

function withImageryLayers<T extends object>(viewer: T): T & {
  imageryLayers: { length: number; get: (index: number) => undefined }
} {
  return {
    imageryLayers: { length: 0, get: () => undefined },
    ...viewer,
  }
}

function makeBridge(options: CesiumBridgeOptions = {}) {
  return new CesiumBridge(withImageryLayers({}) as never, options)
}

describe('CesiumBridge command boundary', () => {
  it('does not dispatch a cancelled execution', async () => {
    const execute = vi.fn().mockResolvedValue({ success: true })
    const bridge = makeBridge({ executors: { getView: execute } })
    const controller = new AbortController()
    controller.abort()
    const result = await bridge.execute({ action: 'getView', params: {} }, { signal: controller.signal })
    expect(result.success).toBe(false)
    expect(execute).not.toHaveBeenCalled()
  })

  it('rejects invalid shared-contract input before dispatch', async () => {
    const bridge = makeBridge()
    const result = await bridge.execute({
      action: 'flyTo',
      params: { longitude: 181 },
    })

    expect(result.success).toBe(false)
    expect(result.error).toContain('Invalid parameters for "flyTo"')
    expect(result.error).toContain('$.latitude')
    expect(result.error).toContain('$.longitude')
  })

  it('allows validation to be disabled as a compatibility escape hatch', async () => {
    const executor = vi.fn<BridgeExecutor>().mockResolvedValue({ success: true })
    const bridge = makeBridge({
      validateInputs: false,
      executors: { flyTo: executor },
    })

    const result = await bridge.execute({
      action: 'flyTo',
      params: { longitude: 181 },
    })

    expect(result.success).toBe(true)
    expect(executor).toHaveBeenCalledOnce()
  })

  it('supports one-command executor overrides without replacing the dispatcher', async () => {
    const executor = vi.fn<BridgeExecutor>().mockResolvedValue({
      success: true,
      message: 'Custom camera flight completed',
    })
    const bridge = makeBridge({ executors: { flyTo: executor } })

    const result = await bridge.execute({
      action: 'flyTo',
      params: { longitude: 116.4, latitude: 39.9 },
    })

    expect(result).toEqual({ success: true, message: 'Custom camera flight completed' })
    expect(executor).toHaveBeenCalledWith(
      { longitude: 116.4, latitude: 39.9 },
      bridge,
      { signal: expect.any(AbortSignal) },
    )
  })

  it('rejects invalid shared-contract output after dispatch', async () => {
    const executor = vi.fn<BridgeExecutor>().mockResolvedValue({
      success: true,
      data: { source: 'unexpected' },
    })
    const bridge = makeBridge({ executors: { flyTo: executor } })

    const result = await bridge.execute({
      action: 'flyTo',
      params: { longitude: 116.4, latitude: 39.9 },
    })

    expect(result.success).toBe(false)
    expect(result.error).toContain('Invalid result for "flyTo"')
    expect(result.error).toContain('$.data')
  })

  it('allows output validation to be disabled as a compatibility escape hatch', async () => {
    const executor = vi.fn<BridgeExecutor>().mockResolvedValue({
      success: true,
      data: { source: 'custom' },
    })
    const bridge = makeBridge({
      validateOutputs: false,
      executors: { flyTo: executor },
    })

    await expect(bridge.execute({
      action: 'flyTo',
      params: { longitude: 116.4, latitude: 39.9 },
    })).resolves.toEqual({
      success: true,
      data: { source: 'custom' },
    })
  })

  it('dispatches built-in view commands through the default registry', async () => {
    const bridge = makeBridge()
    const setView = vi.spyOn(bridge, 'setView').mockImplementation(() => {})

    const result = await bridge.execute({
      action: 'setView',
      params: { longitude: 116.4, latitude: 39.9 },
    })

    expect(setView).toHaveBeenCalledWith({
      longitude: 116.4,
      latitude: 39.9,
    })
    expect(result).toEqual({ success: true, message: 'Camera view set' })
  })

  it('keeps the internal Ion token command outside shared tool contracts', async () => {
    const bridge = makeBridge()
    const previous = Cesium.Ion.defaultAccessToken

    try {
      const result = await bridge.execute({
        action: 'setIonToken',
        params: { token: 'test-token' },
      })

      expect(result).toEqual({
        success: true,
        message: 'Cesium Ion access token updated',
      })
      expect(Cesium.Ion.defaultAccessToken).toBe('test-token')
    } finally {
      Cesium.Ion.defaultAccessToken = previous
    }
  })

  it('returns the existing error shape for unknown commands', async () => {
    const bridge = makeBridge()

    const result = await bridge.execute({
      action: 'customUnknownCommand',
      params: {},
    })

    expect(result).toEqual({
      success: false,
      error: '未知指令: customUnknownCommand',
    })
  })

  it('disposes bridge-managed handlers idempotently', () => {
    const bridge = makeBridge()
    const handler = vi.fn()
    bridge.on('layerAdded', handler)

    bridge.dispose()
    bridge.dispose()
    ;(bridge as unknown as { _emit: (event: 'layerAdded', data: unknown) => void })
      ._emit('layerAdded', {})

    expect(handler).not.toHaveBeenCalled()
  })

  it('cancels viewer activity and rejects commands after disposal', async () => {
    const cancelFlight = vi.fn()
    const viewer = {
      camera: { cancelFlight },
      dataSources: { length: 0 },
      entities: { values: [] },
    }
    const executor = vi.fn<BridgeExecutor>().mockResolvedValue({ success: true })
    const bridge = new CesiumBridge(withImageryLayers(viewer) as never, {
      executors: { flyTo: executor },
    })

    bridge.dispose()
    bridge.dispose()
    const result = await bridge.execute({
      action: 'flyTo',
      params: { longitude: 116.4, latitude: 39.9 },
    })

    expect(cancelFlight).toHaveBeenCalledOnce()
    expect(executor).not.toHaveBeenCalled()
    expect(result).toEqual({
      success: false,
      error: 'CesiumBridge has been disposed',
    })
  })

  it('aborts a pending screenshot when disposed', async () => {
    const removeListener = vi.fn()
    const viewer = {
      camera: { cancelFlight: vi.fn() },
      dataSources: { length: 0 },
      entities: { values: [] },
      scene: {
        requestRender: vi.fn(),
        canvas: {
          toDataURL: () => 'data:image/png;base64,abc',
          width: 800,
          height: 600,
        },
        postRender: {
          addEventListener: vi.fn(() => removeListener),
        },
      },
    }
    const bridge = new CesiumBridge(withImageryLayers(viewer) as never)

    const pendingScreenshot = bridge.screenshot()
    bridge.dispose()

    await expect(pendingScreenshot).rejects.toThrow('Screenshot cancelled')
    expect(removeListener).toHaveBeenCalledOnce()
  })

  it('isolates managed camera activity between Viewer instances', () => {
    const stopA = vi.fn()
    const stopB = vi.fn()
    const viewerA = {
      camera: { cancelFlight: vi.fn(), rotateRight: vi.fn() },
      clock: { onTick: { addEventListener: vi.fn(() => stopA) } },
    }
    const viewerB = {
      camera: { cancelFlight: vi.fn(), rotateRight: vi.fn() },
      clock: { onTick: { addEventListener: vi.fn(() => stopB) } },
    }
    const bridgeA = new CesiumBridge(withImageryLayers(viewerA) as never)
    const bridgeB = new CesiumBridge(withImageryLayers(viewerB) as never)

    bridgeA.startOrbit({ speed: 0.01 })
    bridgeB.startOrbit({ speed: 0.02 })
    bridgeA.dispose()

    expect(stopA).toHaveBeenCalledOnce()
    expect(stopB).not.toHaveBeenCalled()
    expect(viewerA.camera.cancelFlight).toHaveBeenCalledOnce()
    expect(viewerB.camera.cancelFlight).not.toHaveBeenCalled()

    bridgeB.stopOrbit()
    expect(stopB).toHaveBeenCalledOnce()
  })

  it('releases LayerManager bookkeeping without removing scene content', () => {
    const viewer = { camera: { cancelFlight: vi.fn() } }
    const bridge = new CesiumBridge(withImageryLayers(viewer) as never)
    const entity = { id: 'marker-1' }
    bridge.layerManager.layers.push({
      id: 'marker_marker-1',
      name: 'Marker',
      type: 'marker',
      visible: true,
      color: '#3B82F6',
    })
    bridge.layerManager.setCesiumRefs('marker_marker-1', { entity } as never)

    bridge.dispose()

    expect(bridge.layerManager.layers).toEqual([])
    expect(bridge.layerManager.getCesiumRefs('marker_marker-1')).toBeUndefined()
  })

  it('removes trajectory control state together with its layer', () => {
    const stop = vi.fn()
    const movingEntity = { id: 'route-1' }
    const trailEntity = { id: 'route-1_trail' }
    const viewer = {
      entities: { remove: vi.fn() },
    }
    const bridge = new CesiumBridge(withImageryLayers(viewer) as never)
    bridge.layerManager.layers.push({
      id: 'trajectory_route-1',
      name: 'Route',
      type: '轨迹',
      visible: true,
      color: '#F59E0B',
    })
    bridge.layerManager.setCesiumRefs('trajectory_route-1', {
      movingEntity,
      trailEntity,
      trajectoryId: 'route-1',
    } as never)
    ;(bridge as unknown as {
      _activeTrajectories: Map<string, {
        stop: () => void
        pause: () => void
        resume: () => void
        isPlaying: () => boolean
      }>
    })._activeTrajectories.set('route-1', {
      stop,
      pause: vi.fn(),
      resume: vi.fn(),
      isPlaying: () => true,
    })

    bridge.removeLayer('trajectory_route-1')

    expect(stop).toHaveBeenCalledOnce()
    expect(bridge.layerManager.layers).toEqual([])
    expect(bridge.layerManager.getCesiumRefs('trajectory_route-1')).toBeUndefined()
    expect((bridge as unknown as { _activeTrajectories: Map<string, unknown> })
      ._activeTrajectories.has('route-1')).toBe(false)
  })

  it('stopping a trajectory also removes the tracked layer and emits one removal', () => {
    const stop = vi.fn()
    const handler = vi.fn()
    const viewer = {
      entities: { remove: vi.fn() },
    }
    const bridge = new CesiumBridge(withImageryLayers(viewer) as never)
    bridge.on('layerRemoved', handler)
    bridge.layerManager.layers.push({
      id: 'trajectory_route-2',
      name: 'Route',
      type: '轨迹',
      visible: true,
      color: '#F59E0B',
    })
    bridge.layerManager.setCesiumRefs('trajectory_route-2', {
      movingEntity: { id: 'route-2' },
      trailEntity: { id: 'route-2_trail' },
      trajectoryId: 'route-2',
    } as never)
    ;(bridge as unknown as {
      _activeTrajectories: Map<string, {
        stop: () => void
        pause: () => void
        resume: () => void
        isPlaying: () => boolean
      }>
    })._activeTrajectories.set('route-2', {
      stop,
      pause: vi.fn(),
      resume: vi.fn(),
      isPlaying: () => true,
    })

    bridge.stopTrajectory('route-2')

    expect(stop).toHaveBeenCalledOnce()
    expect(bridge.layerManager.layers).toEqual([])
    expect(handler).toHaveBeenCalledOnce()
    expect(handler).toHaveBeenCalledWith({
      type: 'layerRemoved',
      data: { id: 'trajectory_route-2' },
    })
  })

  it('replaying the same trajectory id replaces its layer instead of duplicating it', () => {
    let generatedId = 0
    const remove = vi.fn()
    const viewer = {
      entities: {
        add: vi.fn((input: Record<string, unknown>) => ({
          ...input,
          id: typeof input.id === 'string' ? input.id : `entity-${++generatedId}`,
        })),
        remove,
      },
      clock: {
        startTime: undefined,
        stopTime: undefined,
        currentTime: undefined,
        clockRange: undefined,
        multiplier: 1,
        shouldAnimate: false,
      },
      camera: { flyTo: vi.fn() },
    }
    const bridge = new CesiumBridge(withImageryLayers(viewer) as never)
    const params = {
      id: 'route-replay',
      coordinates: [[116.4, 39.9], [116.5, 40]] as [number, number][],
      durationSeconds: 1,
    }

    bridge.playTrajectory(params)
    bridge.playTrajectory(params)

    expect(bridge.layerManager.layers.filter(layer => layer.id === 'trajectory_route-replay'))
      .toHaveLength(1)
    expect((bridge as unknown as { _activeTrajectories: Map<string, unknown> })
      ._activeTrajectories.size).toBe(1)
    expect(remove).toHaveBeenCalled()
  })

  it('removing an animation through the generic entity API clears animation bookkeeping', () => {
    const entity = { id: 'animation-1' }
    const viewer = {
      entities: {
        getById: vi.fn(() => entity),
        remove: vi.fn(() => true),
      },
    }
    const bridge = new CesiumBridge(withImageryLayers(viewer) as never)
    bridge.layerManager.layers.push({
      id: 'animation_animation-1',
      name: 'Animation',
      type: 'animation',
      visible: true,
      color: '#00FF00',
    })
    bridge.layerManager.setCesiumRefs('animation_animation-1', { entity } as never)
    ;(bridge as unknown as { _animations: Map<string, unknown> })
      ._animations.set('animation-1', {})

    expect(bridge.removeEntity('animation-1')).toBe(true)
    expect((bridge as unknown as { _animations: Map<string, unknown> })
      ._animations.has('animation-1')).toBe(false)
    expect(bridge.layerManager.layers).toEqual([])
    expect(bridge.layerManager.getCesiumRefs('animation_animation-1')).toBeUndefined()
  })

  it('removing an animation through the animation API clears its layer refs', () => {
    const entity = { id: 'animation-2' }
    const viewer = {
      entities: {
        getById: vi.fn(() => entity),
        remove: vi.fn(() => true),
      },
    }
    const bridge = new CesiumBridge(withImageryLayers(viewer) as never)
    bridge.layerManager.layers.push({
      id: 'animation_animation-2',
      name: 'Animation',
      type: 'animation',
      visible: true,
      color: '#00FF00',
    })
    bridge.layerManager.setCesiumRefs('animation_animation-2', { entity } as never)
    ;(bridge as unknown as { _animations: Map<string, unknown> })
      ._animations.set('animation-2', {})

    expect(bridge.removeAnimation('animation-2')).toBe(true)
    expect(bridge.layerManager.layers).toEqual([])
    expect(bridge.layerManager.getCesiumRefs('animation_animation-2')).toBeUndefined()
  })

  it('rejects new animations before scene allocation when the active animation limit is reached', () => {
    const viewer = { entities: { add: vi.fn() } }
    const bridge = new CesiumBridge(withImageryLayers(viewer) as never)
    const animations = (bridge as unknown as { _animations: Map<string, unknown> })._animations
    for (let index = 0; index < 256; index++) animations.set(`animation-${index}`, {})

    expect(() => bridge.createAnimation({
      waypoints: [
        { longitude: 0, latitude: 0, time: '2026-01-01T00:00:00.000Z' },
        { longitude: 1, latitude: 1, time: '2026-01-01T00:01:00.000Z' },
      ],
    })).toThrow('Active animation limit reached (256)')
    expect(viewer.entities.add).not.toHaveBeenCalled()
  })

  it('rejects entity-backed layers before creating Cesium entities when the layer limit is reached', () => {
    const viewer = { entities: { add: vi.fn() } }
    const bridge = new CesiumBridge(withImageryLayers(viewer) as never)
    for (let index = 0; index < 256; index++) {
      bridge.layerManager.registerLayer({
        id: `layer-${index}`,
        name: `Layer ${index}`,
        type: 'test',
        visible: true,
        color: '#000000',
      })
    }

    expect(() => bridge.addMarker({ longitude: 0, latitude: 0 }))
      .toThrow('Managed layer limit reached (256)')
    expect(viewer.entities.add).not.toHaveBeenCalled()
  })
})
