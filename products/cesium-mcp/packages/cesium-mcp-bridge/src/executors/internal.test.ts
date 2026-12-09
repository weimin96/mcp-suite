import { describe, expect, it, vi } from 'vitest'
import { internalBridgeExecutors } from './internal.js'

describe('internal stable scene entity restoration', () => {
  it('passes the original validated geometry plus stable ID to direct bridge methods', () => {
    const addModel = vi.fn((params: { entityId: string }) => ({ id: params.entityId }))
    const addMarker = vi.fn((params: { entityId: string }) => ({ id: params.entityId }))
    const bridge = { addModel, addMarker }
    expect(internalBridgeExecutors['session.restoreEntity']({
      action: 'addModel', entityId: 'scene-model', longitude: 114, latitude: 22,
      height: 10, url: 'https://example.com/house.glb', scale: 1.5,
    }, bridge as never)).toEqual({ success: true, data: { entityId: 'scene-model' } })
    expect(addModel).toHaveBeenCalledWith(expect.objectContaining({ entityId: 'scene-model', scale: 1.5 }))
    expect(internalBridgeExecutors['session.restoreEntity']({
      action: 'addMarker', entityId: 'scene-point', longitude: 114, latitude: 22,
    }, bridge as never)).toMatchObject({ success: true, data: { entityId: 'scene-point' } })
    expect(addMarker).toHaveBeenCalledWith(expect.objectContaining({ entityId: 'scene-point' }))
  })
  it('rejects non-restorable commands, collisions and invalid geometries', () => {
    const bridge = { addModel: vi.fn(), addMarker: vi.fn() }
    expect(internalBridgeExecutors['session.restoreEntity']({
      action: 'removeEntity', entityId: 'some-id',
    }, bridge as never)).toMatchObject({ success: false })
    expect(internalBridgeExecutors['session.restoreEntity']({
      action: 'addModel', entityId: '', longitude: 114, latitude: 22, url: 'https://example.com/a.glb',
    }, bridge as never)).toMatchObject({ success: false })
    expect(internalBridgeExecutors['session.restoreEntity']({
      action: 'addModel', entityId: 'scene-model', longitude: 200, latitude: 22, url: 'https://example.com/a.glb',
    }, bridge as never)).toMatchObject({ success: false })
    expect(bridge.addModel).not.toHaveBeenCalled()
  })
})
