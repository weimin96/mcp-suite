import { describe, expect, it, vi } from 'vitest'

import { VIEWER_SELECTION_SCRIPT } from './viewer-script-selection.js'
import { VIEWER_IDENTIFY_CLUSTER_SCRIPT } from './viewer-script-identify-cluster.js'

type Feature = { id: string; name: string }
type Response = { success: boolean; data?: { name: string; properties: Record<string, string> } }
type Deferred = { resolve: (value: Response) => void; promise: Promise<Response> }

function deferred(): Deferred {
  let resolve!: (value: Response) => void
  const promise = new Promise<Response>(complete => { resolve = complete })
  return { resolve, promise }
}

function harness(responses?: (id: string) => Promise<Response>) {
  const cameraControls = {
    enableRotate: true, enableTranslate: true, enableTilt: true,
    enableLook: true, enableZoom: true,
  }
  const canvas = { style: { cursor: '' } }
  const picked: Record<number, Feature | null> = {
    10: { id: 'feature-a', name: '项目甲' },
    20: { id: 'feature-b', name: '项目乙' },
    30: null,
  }
  const overlapping = [
    { id: 'overlap-a', name: '南山区项目甲', billboard: {} },
    { id: 'overlap-b', name: '南山区项目乙', billboard: {} },
  ]
  const viewer = {
    scene: {
      canvas,
      globe: { ellipsoid: {} },
      screenSpaceCameraController: cameraControls,
      pick: (position: { x: number }) => {
        const feature = position.x === 40 ? overlapping[0] : picked[position.x]
        return feature ? { id: feature } : undefined
      },
      drillPick: (position: { x: number }) => position.x === 40
        ? [{ id: overlapping[0] }, { id: overlapping[1] }, { id: overlapping[0] }]
        : [],
    },
    camera: {
      pickEllipsoid: () => null,
      changed: { addEventListener: vi.fn() },
      moveEnd: { addEventListener: vi.fn() },
    },
    dataSources: { length: 0 },
  }
  const attrs: Record<string, string> = { 'aria-pressed': 'false' }
  let active = false
  const button = {
    classList: { toggle: vi.fn((_className: string, value: boolean) => { active = value }) },
    setAttribute: vi.fn((name: string, value: string) => { attrs[name] = value }),
  }
  const document = {
    querySelectorAll: () => [],
    querySelector: (selector: string) => selector === '[data-quick="identify-note"]' ? button : null,
  }
  const handlers: Array<{ actions: Record<string, (event: { position: { x: number; y: number } }) => void>; destroyed: boolean }> = []
  class ScreenSpaceEventHandler {
    actions: Record<string, (event: { position: { x: number; y: number } }) => void> = {}
    destroyed = false
    constructor(_canvas: unknown) { handlers.push(this) }
    setInputAction(action: (event: { position: { x: number; y: number } }) => void, type: string) {
      this.actions[type] = action
    }
    destroy() { this.destroyed = true }
  }
  const Cesium = {
    ScreenSpaceEventHandler,
    ScreenSpaceEventType: { LEFT_CLICK: 'LEFT_CLICK' },
    Cartesian2: class { constructor(public x: number, public y: number) {} },
    Cartographic: { fromCartesian: () => null },
    Math: { toDegrees: (value: number) => value },
  }
  const execute = vi.fn(async ({ params }: { params: { entityId: string } }) =>
    responses ? responses(params.entityId) : {
      success: true,
      data: { name: params.entityId === 'feature-a' ? '项目甲' : '项目乙', properties: { level: 'A' } },
    },
  )
  const showAnnotationBar = vi.fn()
  const revealAttributeEntity = vi.fn()
  const setHint = vi.fn()
  const factory = new Function(
    'viewer', 'Cesium', 'document', 'window', '$', 'finishBtn', 'updateDrawingControls',
    'drawingSaving', 'resetDrawingDraft', 'rectEl', 'svgEl', 'setHint',
    'bridge', 'showAnnotationBar', 'hideAnnotationBar', 'compactFeatureProperties', 'log', 'revealAttributeEntity',
    VIEWER_SELECTION_SCRIPT + VIEWER_IDENTIFY_CLUSTER_SCRIPT + `
      return {
        setMode: setMode,
        exitMode: exitMode,
        mode: function () { return selMode },
        clusterMembers: function () { return identifyClusterMembers },
      }
    `,
  ) as (...args: unknown[]) => {
    setMode: (mode: string) => void
    exitMode: () => void
    mode: () => string
    clusterMembers: () => Array<{ entity: Feature }>
  }
  const app = factory(viewer, Cesium, document, { addEventListener: vi.fn() }, () => null, null, vi.fn(),
    false, vi.fn(), null, null, setHint, { execute }, showAnnotationBar, vi.fn(),
    (properties: Record<string, string>) => ({ properties, truncated: false }), vi.fn(), revealAttributeEntity)
  const click = (x: number) => {
    const handler = handlers.at(-1)
    if (!handler) throw new Error('No map interaction handler')
    handler.actions.LEFT_CLICK!({ position: { x, y: 50 } })
  }
  return { app, click, button, isActive: () => active, attrs, cameraControls,
    canvas, handlers, execute, showAnnotationBar, setHint, revealAttributeEntity }
}

describe('persistent Viewer feature identification', () => {
  it('keeps identify active across multiple clicks without locking map navigation', async () => {
    const fixture = harness()
    fixture.app.setMode('identify')
    expect(fixture.app.mode()).toBe('identify')
    expect(fixture.isActive()).toBe(true)
    expect(fixture.attrs['aria-pressed']).toBe('true')
    expect(fixture.canvas.style.cursor).toBe('crosshair')
    expect(Object.values(fixture.cameraControls)).toEqual([true, true, true, true, true])

    fixture.click(10)
    await vi.waitFor(() => expect(fixture.showAnnotationBar).toHaveBeenCalledTimes(1))
    fixture.click(20)
    await vi.waitFor(() => expect(fixture.showAnnotationBar).toHaveBeenCalledTimes(2))
    expect(fixture.execute).toHaveBeenCalledTimes(2)
    expect(fixture.revealAttributeEntity.mock.calls.map(([entity]) => entity.id)).toEqual(['feature-a', 'feature-b'])
    expect(fixture.showAnnotationBar).toHaveBeenLastCalledWith(
      { x: 20, y: 50 }, null, null, null,
      expect.objectContaining({ entityId: 'feature-b', name: '项目乙', properties: { level: 'A' } }),
      null,
    )
    expect(fixture.app.mode()).toBe('identify')
    expect(fixture.isActive()).toBe(true)

    fixture.app.setMode('identify')
    expect(fixture.app.mode()).toBe('none')
    expect(fixture.isActive()).toBe(false)
    expect(fixture.attrs['aria-pressed']).toBe('false')
    expect(fixture.canvas.style.cursor).toBe('')
  })

  it('does not let an older asynchronous lookup overwrite a newer selection', async () => {
    const first = deferred()
    const second = deferred()
    const fixture = harness(id => id === 'feature-a' ? first.promise : second.promise)
    fixture.app.setMode('identify')
    fixture.click(10)
    fixture.click(20)
    second.resolve({ success: true, data: { name: '项目乙', properties: { level: 'B' } } })
    await vi.waitFor(() => expect(fixture.showAnnotationBar).toHaveBeenCalledTimes(1))
    first.resolve({ success: true, data: { name: '项目甲', properties: { level: 'A' } } })
    await Promise.resolve()
    await Promise.resolve()
    expect(fixture.showAnnotationBar).toHaveBeenCalledTimes(1)
    expect(fixture.showAnnotationBar.mock.calls[0]?.[4]).toMatchObject({ entityId: 'feature-b' })
  })

  it('invalidates pending results on blank clicks and when exiting identify', async () => {
    const first = deferred()
    const fixture = harness(() => first.promise)
    fixture.app.setMode('identify')
    fixture.click(10)
    fixture.click(30)
    first.resolve({ success: true, data: { name: '项目甲', properties: {} } })
    await Promise.resolve()
    await Promise.resolve()
    expect(fixture.showAnnotationBar).not.toHaveBeenCalled()
    expect(fixture.app.mode()).toBe('identify')
    expect(fixture.setHint).toHaveBeenCalledWith('未识别到可分析要素')

    const next = deferred()
    const fresh = harness(() => next.promise)
    fresh.app.setMode('identify')
    fresh.click(10)
    fresh.app.exitMode()
    next.resolve({ success: true, data: { name: '项目甲', properties: {} } })
    await Promise.resolve()
    await Promise.resolve()
    expect(fresh.showAnnotationBar).not.toHaveBeenCalled()
    expect(fresh.attrs['aria-pressed']).toBe('false')
  })

  it('switching from identify to a selection mode restores exclusive drawing camera controls', () => {
    const fixture = harness()
    fixture.app.setMode('identify')
    fixture.app.setMode('point')
    expect(fixture.app.mode()).toBe('point')
    expect(fixture.isActive()).toBe(false)
    expect(fixture.cameraControls.enableRotate).toBe(false)
    expect(fixture.cameraControls.enableZoom).toBe(false)
    fixture.app.exitMode()
    expect(fixture.cameraControls.enableRotate).toBe(true)
    expect(fixture.cameraControls.enableZoom).toBe(true)
  })

  it('collects overlapping but unclustered colored points once, without issuing a single-feature lookup', () => {
    const fixture = harness()
    fixture.app.setMode('identify')
    fixture.click(40)
    expect(fixture.app.clusterMembers().map(item => item.entity.id)).toEqual(['overlap-a', 'overlap-b'])
    expect(fixture.execute).not.toHaveBeenCalled()
    expect(fixture.app.mode()).toBe('identify')
  })
})
