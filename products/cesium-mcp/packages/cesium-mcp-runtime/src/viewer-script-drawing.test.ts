import { describe, expect, it, vi } from 'vitest'

import { VIEWER_DRAWING_SCRIPT } from './viewer-script-drawing.js'
import { VIEWER_DRAWING_EDIT_SCRIPT } from './viewer-script-drawing-edit.js'

function harness(options: { mode?: string; saveStatus?: number; failRender?: boolean } = {}) {
  const controls = {
    drawingActions: { classList: { toggle: vi.fn() } },
    drawingUndo: { disabled: true },
    drawingFinish: { disabled: true },
    drawingCancel: { disabled: false },
    drawName: { value: '勘测路线' },
    drawColor: { value: '#123456' },
  }
  const get = (id: string) => (controls as Record<string, unknown>)[id]
  const geometry = {
    type: 'LineString', coordinates: [[116.3, 39.8], [116.4, 39.9]],
  }
  const response = {
    ok: options.saveStatus === undefined || options.saveStatus < 400,
    status: options.saveStatus ?? 201,
    json: async () => ({
      ...(options.saveStatus && options.saveStatus >= 400 ? { error: '被拒绝' } : {
        assetId: 'asset-1', assetPath: '/api/assets/asset-1/data.geojson?session=test',
        layerId: 'drawing-1', name: '勘测路线', style: { color: '#123456' },
      }),
    }),
  }
  const fetcher = vi.fn(async (_url: string, _request: { method: string; body: string }) => response)
  const loadAssetLayer = vi.fn(async () => {
    if (options.failRender) throw new Error('Cesium load failed')
    return { success: true }
  })
  const exitMode = vi.fn()
  const setHint = vi.fn()
  const Cesium = {
    Cartographic: { fromCartesian: (value: number[]) => ({ longitude: value[0], latitude: value[1] }) },
    Math: { toDegrees: (value: number) => value },
  }
  const factory = new Function(
    'Cesium', 'selMode', '$', 'svgEl', 'projectToWindow', 'setHint',
    'fetch', 'runtimeHttpHeaders', 'SESSION', 'loadAssetLayerFromRuntime', 'exitMode', 'log',
    VIEWER_DRAWING_SCRIPT + VIEWER_DRAWING_EDIT_SCRIPT + `
      return {
        geometry: drawingGeoJsonGeometry,
        draft: function (points) { drawCartesians = points },
        count: function () { return drawCartesians.length },
        finish: finishDrawGeometry,
        undo: undoDrawingVertex,
        saving: function () { return drawingSaving },
      }
    `,
  ) as (...args: unknown[]) => {
    geometry: (mode: string, points: number[][]) => Record<string, unknown>
    draft: (points: number[][]) => void
    count: () => number
    finish: () => Promise<void>
    undo: () => void
    saving: () => boolean
  }
  const drawing = factory(Cesium, options.mode ?? 'draw-line', get, null, vi.fn(), setHint,
    fetcher, () => ({ 'X-Cesium-Session-Id': 'test' }), 'test', loadAssetLayer, exitMode, vi.fn())
  drawing.draft(geometry.coordinates)
  return { drawing, fetcher, loadAssetLayer, exitMode, setHint, controls }
}

describe('embedded Viewer mouse drawing persistence', () => {
  it('builds correct open lines, closed polygon rings, and points', () => {
    const { drawing } = harness()
    const points = [[116.3, 39.8], [116.4, 39.9], [116.5, 40]]
    expect(drawing.geometry('draw-line', points)).toEqual({ type: 'LineString', coordinates: points })
    expect(drawing.geometry('draw-polygon', points)).toEqual({
      type: 'Polygon', coordinates: [[...points, points[0]]],
    })
    expect(drawing.geometry('draw-point', points)).toEqual({ type: 'Point', coordinates: points[0] })
  })

  it('posts a canonical geometry and only renders an already-registered asset once', async () => {
    const { drawing, fetcher, loadAssetLayer, exitMode } = harness()
    await drawing.finish()
    expect(fetcher).toHaveBeenCalledOnce()
    const [url, request] = fetcher.mock.calls[0]!
    expect(url).toBe('/api/sessions/test/drawings')
    expect(request).toMatchObject({ method: 'POST' })
    expect(JSON.parse(request.body)).toMatchObject({
      geometry: { type: 'LineString', coordinates: [[116.3, 39.8], [116.4, 39.9]] },
      name: '勘测路线', color: '#123456',
    })
    expect(loadAssetLayer).toHaveBeenCalledWith(expect.objectContaining({
      assetId: 'asset-1', layerId: 'drawing-1', autoFlyTo: false, reportEvent: false,
    }))
    expect(exitMode).toHaveBeenCalledOnce()
    expect(drawing.saving()).toBe(false)
  })

  it('leaves the draft editable on server rejection', async () => {
    const { drawing, loadAssetLayer, exitMode, setHint } = harness({ saveStatus: 400 })
    await drawing.finish()
    expect(exitMode).not.toHaveBeenCalled()
    expect(loadAssetLayer).not.toHaveBeenCalled()
    expect(drawing.count()).toBe(2)
    expect(drawing.saving()).toBe(false)
    expect(setHint).toHaveBeenCalledWith('保存失败：被拒绝')
    drawing.undo()
    expect(drawing.count()).toBe(1)
  })

  it('reports persisted state without retrying the POST if rendering fails', async () => {
    const { drawing, fetcher, exitMode, setHint } = harness({ failRender: true })
    await drawing.finish()
    expect(fetcher).toHaveBeenCalledOnce()
    expect(exitMode).toHaveBeenCalledOnce()
    expect(setHint).toHaveBeenCalledWith('图层已保存，地图显示失败；重新连接可恢复')
  })

  it('does not send an incomplete line to the server', async () => {
    const { drawing, fetcher, setHint } = harness()
    drawing.draft([[116.3, 39.8]])
    await drawing.finish()
    expect(fetcher).not.toHaveBeenCalled()
    expect(setHint).toHaveBeenCalledWith('至少需要 2 个顶点才能保存')
  })
})
