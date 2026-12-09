import { describe, expect, it, vi } from 'vitest'
import { VIEWER_DRAWING_SCRIPT } from './viewer-script-drawing.js'
import { VIEWER_DRAWING_EDIT_SCRIPT } from './viewer-script-drawing-edit.js'

interface Pos { x: number; y: number }

function fixture(options: { saveConflict?: boolean; renderFails?: boolean; geometryType?: 'LineString' | 'Polygon' | 'Point' } = {}) {
  const geometryType = options.geometryType ?? 'LineString'
  const base = [[100, 30], [110, 30], [120, 30]]
  const geometry = geometryType === 'Point'
    ? { type: 'Point', coordinates: base[0] }
    : geometryType === 'Polygon'
      ? { type: 'Polygon', coordinates: [base.concat([base[0]!])] }
      : { type: 'LineString', coordinates: base }
  const saved = {
    layerId: 'drawing_1234567890', assetId: 'asset-old', name: '线路 1', color: '#2255AA', geometry,
  }
  const responses = {
    read: { ok: true, status: 200, json: async () => saved },
    save: options.saveConflict
      ? { ok: false, status: 409, json: async () => ({ error: 'conflict' }) }
      : { ok: true, status: 200, json: async () => ({
          layerId: saved.layerId, assetId: 'asset-new', name: saved.name,
          assetPath: '/api/assets/asset-new/data.geojson?session=edit-test',
          style: { color: '#2255AA' },
        }) },
  }
  const fetcher = vi.fn(async (_url: string, opts?: { method?: string; body?: string }) =>
    opts?.method === 'PUT' ? responses.save : responses.read)
  const loadAssetLayer = vi.fn(async () => {
    if (options.renderFails) throw new Error('render failed')
    return { success: true }
  })
  const handlers = new Map<string, (event: { position: Pos; endPosition: Pos }) => void>()
  const selHandler = { setInputAction: (fn: (event: { position: Pos; endPosition: Pos }) => void, kind: string) => {
    handlers.set(kind, fn)
  } }
  const controls = {
    drawingActions: { classList: { toggle: vi.fn() } },
    drawingUndo: { disabled: true, textContent: '' },
    drawingFinish: { disabled: true, textContent: '' },
    drawingCancel: { disabled: false },
    drawName: { value: '' }, drawColor: { value: '#2255AA' },
    layerPopover: { classList: { remove: vi.fn() } },
    layerToggle: { classList: { remove: vi.fn() } },
    drawingEditOps: {
      classList: { toggle: vi.fn() },
      querySelectorAll: () => [
        { disabled: false, getAttribute: () => 'move', classList: { toggle: vi.fn() } },
        { disabled: false, getAttribute: () => 'insert', classList: { toggle: vi.fn() } },
        { disabled: false, getAttribute: () => 'delete', classList: { toggle: vi.fn() } },
      ],
    },
  }
  const setHint = vi.fn()
  const exitMock = vi.fn()
  const Cesium = {
    Cartesian3: { fromDegrees: (lon: number, lat: number) => ({ x: lon * 10, y: lat * 10 }) },
    Cartographic: { fromCartesian: (point: Pos) => ({ longitude: point.x / 10, latitude: point.y / 10 }) },
    Math: { toDegrees: (n: number) => n },
    ScreenSpaceEventType: {
      LEFT_DOWN: 'LEFT_DOWN', LEFT_UP: 'LEFT_UP', LEFT_CLICK: 'LEFT_CLICK', MOUSE_MOVE: 'MOUSE_MOVE',
    },
  }
  const code = `
    var selMode = 'none';
    function setMode(mode) {
      selMode = mode;
      resetDrawingDraft();
      if (mode === 'draw-edit') bindDrawingEditMode();
    }
    function exitMode() { selMode = 'none'; resetDrawingDraft(); exitMock(); }
    ${VIEWER_DRAWING_SCRIPT}
    ${VIEWER_DRAWING_EDIT_SCRIPT}
    return {
      open: openDrawingEditor, setTool: setDrawingEditTool, undo: undoEditedDrawing,
      save: saveEditedDrawing, geometry: drawingEditGeometry,
      count: function () { return drawCartesians.length },
      mode: function () { return selMode },
      history: function () { return drawingEditHistory.length },
      current: function () { return editingDrawing },
    };
  `
  const make = new Function(
    'Cesium', 'fetch', '$', 'projectToWindow', 'pickAt', 'selHandler', 'svgEl', 'setHint',
    'runtimeHttpHeaders', 'SESSION', 'loadAssetLayerFromRuntime', 'log', 'exitMock', code,
  ) as (...args: unknown[]) => {
    open: (layerId: string) => Promise<void>
    setTool: (tool: string) => void
    undo: () => void
    save: () => Promise<void>
    geometry: () => { type: string; coordinates: unknown }
    count: () => number
    mode: () => string
    history: () => number
    current: () => { assetId: string } | null
  }
  const editor = make(Cesium, fetcher, (id: string) => (controls as Record<string, unknown>)[id],
    (cartesian: Pos) => cartesian, (position: Pos) => position, selHandler,
    { innerHTML: '' }, setHint, () => ({ 'X-Cesium-Session-Id': 'edit-test' }),
    'edit-test', loadAssetLayer, vi.fn(), exitMock)
  return { editor, saved, handlers, fetcher, loadAssetLayer, setHint, exitMock }
}

function event(position: Pos) { return { position, endPosition: position } }

describe('Viewer saved drawing vertex editor', () => {
  it('loads an existing line and drags a vertex, then undo restores the original shape', async () => {
    const app = fixture()
    await app.editor.open(app.saved.layerId)
    expect(app.editor.mode()).toBe('draw-edit')
    expect(app.editor.current()?.assetId).toBe('asset-old')
    app.handlers.get('LEFT_DOWN')!(event({ x: 1000, y: 300 }))
    app.handlers.get('MOUSE_MOVE')!(event({ x: 1020, y: 320 }))
    app.handlers.get('LEFT_UP')!(event({ x: 1020, y: 320 }))
    expect(app.editor.geometry()).toEqual({
      type: 'LineString', coordinates: [[102, 32], [110, 30], [120, 30]],
    })
    expect(app.editor.history()).toBe(1)
    app.editor.undo()
    expect(app.editor.geometry()).toEqual(app.saved.geometry)
    expect(app.editor.history()).toBe(0)
  })

  it('inserts a point on the closest line segment and deletes the selected vertex', async () => {
    const app = fixture()
    await app.editor.open(app.saved.layerId)
    app.editor.setTool('insert')
    app.handlers.get('LEFT_CLICK')!(event({ x: 1050, y: 300 }))
    expect(app.editor.geometry()).toEqual({
      type: 'LineString', coordinates: [[100, 30], [105, 30], [110, 30], [120, 30]],
    })
    app.editor.setTool('delete')
    app.handlers.get('LEFT_CLICK')!(event({ x: 1050, y: 300 }))
    expect(app.editor.geometry()).toEqual(app.saved.geometry)
    expect(app.editor.history()).toBe(2)
    app.editor.undo()
    expect(app.editor.count()).toBe(4)
  })

  it('handles a polygon closing edge and refuses to delete below three vertices', async () => {
    const app = fixture({ geometryType: 'Polygon' })
    await app.editor.open(app.saved.layerId)
    expect(app.editor.count()).toBe(3)
    app.editor.setTool('insert')
    app.handlers.get('LEFT_CLICK')!(event({ x: 1100, y: 300 }))
    expect(app.editor.count()).toBe(4)
    app.editor.setTool('delete')
    app.handlers.get('LEFT_CLICK')!(event({ x: 1100, y: 300 }))
    expect(app.editor.count()).toBe(3)
    app.handlers.get('LEFT_CLICK')!(event({ x: 1000, y: 300 }))
    expect(app.editor.count()).toBe(3)
    expect(app.setHint).toHaveBeenCalledWith('至少保留 3 个顶点')
    const polygon = app.editor.geometry()
    const ring = (polygon.coordinates as number[][][])[0]!
    expect(ring[0]).toEqual(ring[ring.length - 1])
  })

  it('keeps editing a Point limited to moving its single vertex', async () => {
    const app = fixture({ geometryType: 'Point' })
    await app.editor.open(app.saved.layerId)
    app.editor.setTool('insert')
    app.editor.setTool('delete')
    app.handlers.get('LEFT_CLICK')!(event({ x: 1000, y: 300 }))
    expect(app.editor.count()).toBe(1)
    app.handlers.get('LEFT_DOWN')!(event({ x: 1000, y: 300 }))
    app.handlers.get('MOUSE_MOVE')!(event({ x: 1020, y: 300 }))
    app.handlers.get('LEFT_UP')!(event({ x: 1020, y: 300 }))
    expect(app.editor.geometry()).toEqual({ type: 'Point', coordinates: [102, 30] })
  })

  it('finishes without creating a new asset if no vertex changed', async () => {
    const app = fixture()
    await app.editor.open(app.saved.layerId)
    await app.editor.save()
    expect(app.editor.mode()).toBe('none')
    expect(app.fetcher.mock.calls.filter(([, args]) => args?.method === 'PUT')).toHaveLength(0)
    expect(app.loadAssetLayer).not.toHaveBeenCalled()
    expect(app.setHint).toHaveBeenCalledWith('几何没有变化，已结束编辑')
  })

  it('sends versioned PUT and renders the updated asset without another layer event', async () => {
    const app = fixture()
    await app.editor.open(app.saved.layerId)
    app.editor.setTool('insert')
    app.handlers.get('LEFT_CLICK')!(event({ x: 1050, y: 300 }))
    await app.editor.save()
    const update = app.fetcher.mock.calls.find(([, opts]) => opts?.method === 'PUT')!
    expect(update[0]).toContain(`/drawings/${app.saved.layerId}`)
    expect(JSON.parse(update[1]!.body!)).toMatchObject({
      expectedAssetId: 'asset-old',
      requestId: expect.any(String),
      geometry: { type: 'LineString', coordinates: [[100, 30], [105, 30], [110, 30], [120, 30]] },
    })
    expect(app.loadAssetLayer).toHaveBeenCalledWith(expect.objectContaining({
      assetId: 'asset-new', layerId: app.saved.layerId, reportEvent: false,
    }))
    expect(app.exitMock).toHaveBeenCalledOnce()
    expect(app.editor.mode()).toBe('none')
  })

  it('fails closed on version conflict and retains local edits for user review', async () => {
    const app = fixture({ saveConflict: true })
    await app.editor.open(app.saved.layerId)
    app.editor.setTool('insert')
    app.handlers.get('LEFT_CLICK')!(event({ x: 1050, y: 300 }))
    await app.editor.save()
    expect(app.editor.mode()).toBe('draw-edit')
    expect(app.editor.count()).toBe(4)
    expect(app.loadAssetLayer).not.toHaveBeenCalled()
    expect(app.exitMock).not.toHaveBeenCalled()
    expect(app.setHint).toHaveBeenCalledWith(expect.stringContaining('当前修改未覆盖他人的版本'))
  })
})
