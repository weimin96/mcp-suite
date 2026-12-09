import { describe, expect, it, vi } from 'vitest'

import { VIEWER_RESTORATION_SCRIPT } from './viewer-script-restoration.js'

type ViewerLayer = { id: string; dataRefId?: string }
type BrowserCommand = { action: string; params: { id?: string } }

function createViewerHarness(initial: ViewerLayer[] = []) {
  let layers = initial.map(layer => ({ ...layer }))
  let removeFailure: Error | undefined
  let invalidList = false
  const bridge = {
    execute: vi.fn(async (command: BrowserCommand) => {
      if (command.action === 'listLayers') {
        return invalidList ? { success: false } : { success: true, data: { layers: layers.slice() } }
      }
      if (command.action === 'removeLayer') {
        if (removeFailure) throw removeFailure
        layers = layers.filter(layer => layer.id !== command.params.id)
        return { success: true }
      }
      throw new Error('Unexpected Viewer command ' + command.action)
    }),
  }
  const layerUiStyles: Record<string, unknown> = { old: { color: 'red' } }
  const hideMapLegend = vi.fn()
  const make = new Function('bridge', 'layerUiStyles', 'hideMapLegend', [
    VIEWER_RESTORATION_SCRIPT,
    'return { rememberRestoredRuntimeLayer, forgetRestoredRuntimeLayer, clearRestoredRuntimeLayers, pruneObsoleteRestoredRuntimeLayers, canReuseRestoredRuntimeLayer, tracked: () => ({ ...restoredRuntimeLayers }) }',
  ].join('\n')) as (
    bridgeApi: typeof bridge,
    styles: typeof layerUiStyles,
    hideLegend: typeof hideMapLegend,
  ) => {
    rememberRestoredRuntimeLayer: (desired: string, actual: string, assetId?: string) => void
    forgetRestoredRuntimeLayer: (id: string) => void
    clearRestoredRuntimeLayers: () => void
    pruneObsoleteRestoredRuntimeLayers: (desired: Array<{ id: string }> | undefined) => Promise<string[]>
    canReuseRestoredRuntimeLayer: (desired: { id: string; assetId: string }, current: ViewerLayer | null) => boolean
    tracked: () => Record<string, { id: string; assetId: string | null }>
  }
  const manager = make(bridge, layerUiStyles, hideMapLegend)
  return {
    bridge, manager, hideMapLegend, layerUiStyles,
    layers: () => layers,
    failRemove: (error?: Error) => { removeFailure = error },
    invalidList: (invalid: boolean) => { invalidList = invalid },
  }
}

describe('embedded Viewer Runtime-managed layer cleanup', () => {
  it('reloads a same-ID layer if its immutable asset changed', () => {
    const app = createViewerHarness()
    const layer = { id: 'drawing-1', dataRefId: 'asset-1' }
    app.manager.rememberRestoredRuntimeLayer('drawing-1', 'drawing-1', 'asset-1')
    expect(app.manager.canReuseRestoredRuntimeLayer({ id: 'drawing-1', assetId: 'asset-1' }, layer)).toBe(true)
    expect(app.manager.canReuseRestoredRuntimeLayer({ id: 'drawing-1', assetId: 'asset-2' }, layer)).toBe(false)
    expect(app.manager.canReuseRestoredRuntimeLayer({ id: 'drawing-1', assetId: 'asset-1' }, { id: 'drawing-1' })).toBe(true)
    expect(app.manager.canReuseRestoredRuntimeLayer({ id: 'drawing-1', assetId: 'asset-2' }, { id: 'drawing-1' })).toBe(false)
    expect(app.manager.canReuseRestoredRuntimeLayer({ id: 'drawing-1', assetId: 'asset-1' }, { id: 'unmanaged' })).toBe(false)
    expect(app.manager.canReuseRestoredRuntimeLayer({ id: 'drawing-1', assetId: 'asset-2' }, null)).toBe(false)
  })

  it('prunes only stale Runtime-owned layers and leaves unmanaged Viewer layers untouched', async () => {
    const app = createViewerHarness([
      { id: 'old', dataRefId: 'asset-old' },
      { id: 'current', dataRefId: 'asset-current' },
      { id: 'manual-layer' },
    ])
    app.manager.rememberRestoredRuntimeLayer('old', 'old', 'asset-old')
    app.manager.rememberRestoredRuntimeLayer('current', 'current', 'asset-current')

    await expect(app.manager.pruneObsoleteRestoredRuntimeLayers([{ id: 'current' }]))
      .resolves.toEqual(['old'])
    expect(app.layers()).toEqual([
      { id: 'current', dataRefId: 'asset-current' },
      { id: 'manual-layer' },
    ])
    expect(app.layerUiStyles.old).toBeUndefined()
    expect(app.hideMapLegend).toHaveBeenCalledWith('old')
    expect(app.manager.tracked()).toEqual({ current: { id: 'current', assetId: 'asset-current' } })
    await expect(app.manager.pruneObsoleteRestoredRuntimeLayers([{ id: 'current' }])).resolves.toEqual([])
    expect(app.bridge.execute.mock.calls.filter(([command]) => command.action === 'removeLayer')).toHaveLength(1)
  })

  it('protects an existing resource still referenced by a new desired logical layer', async () => {
    const app = createViewerHarness([{ id: 'physical-layer', dataRefId: 'asset-same' }])
    app.manager.rememberRestoredRuntimeLayer('old-name', 'physical-layer', 'asset-same')
    app.manager.rememberRestoredRuntimeLayer('new-name', 'physical-layer', 'asset-same')
    await expect(app.manager.pruneObsoleteRestoredRuntimeLayers([{ id: 'new-name' }]))
      .resolves.toEqual([])
    expect(app.layers()).toHaveLength(1)
    expect(app.manager.tracked()).toEqual({ 'new-name': { id: 'physical-layer', assetId: 'asset-same' } })
  })

  it('does not remove a layer ID that was reused by another asset or has already vanished', async () => {
    const app = createViewerHarness([{ id: 'old', dataRefId: 'asset-other' }])
    app.manager.rememberRestoredRuntimeLayer('old', 'old', 'asset-owned')
    app.manager.rememberRestoredRuntimeLayer('missing', 'missing', 'asset-missing')
    await expect(app.manager.pruneObsoleteRestoredRuntimeLayers([])).resolves.toEqual([])
    expect(app.layers()).toEqual([{ id: 'old', dataRefId: 'asset-other' }])
    expect(app.manager.tracked()).toEqual({})
  })

  it('preserves cleanup intent on bridge errors so reconnect can retry safely', async () => {
    const app = createViewerHarness([{ id: 'old', dataRefId: 'asset-old' }])
    app.manager.rememberRestoredRuntimeLayer('old', 'old', 'asset-old')
    app.invalidList(true)
    await expect(app.manager.pruneObsoleteRestoredRuntimeLayers([]))
      .rejects.toThrow('无法核对旧图层')
    expect(app.manager.tracked()).toHaveProperty('old')
    app.invalidList(false)
    app.failRemove(new Error('Cesium disposal failed'))
    await expect(app.manager.pruneObsoleteRestoredRuntimeLayers([]))
      .rejects.toThrow('Cesium disposal failed')
    expect(app.manager.tracked()).toHaveProperty('old')
    app.failRemove()
    await expect(app.manager.pruneObsoleteRestoredRuntimeLayers([])).resolves.toEqual(['old'])
    expect(app.layers()).toEqual([])
  })

  it('does not treat a missing layers field as an authoritative empty snapshot', async () => {
    const app = createViewerHarness([{ id: 'old' }])
    app.manager.rememberRestoredRuntimeLayer('old', 'old')
    await expect(app.manager.pruneObsoleteRestoredRuntimeLayers(undefined)).resolves.toEqual([])
    expect(app.bridge.execute).not.toHaveBeenCalled()
    app.manager.forgetRestoredRuntimeLayer('old')
    expect(app.manager.tracked()).toEqual({})
    app.manager.rememberRestoredRuntimeLayer('old', 'old')
    app.manager.clearRestoredRuntimeLayers()
    expect(app.manager.tracked()).toEqual({})
  })
})
