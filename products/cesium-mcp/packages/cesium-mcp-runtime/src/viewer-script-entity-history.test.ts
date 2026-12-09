import { describe, expect, it, vi } from 'vitest'
import { VIEWER_RESTORATION_SCRIPT } from './viewer-script-restoration.js'

interface SceneIntent {
  entityId: string
  layerId: string
  action: 'addMarker' | 'addPolyline' | 'addPolygon' | 'addModel'
  createParams: Record<string, unknown>
  updateParams?: Record<string, unknown>
}

function harness() {
  const entities = new Map<string, { id: string }>()
  const actions: Array<{ action: string; params: Record<string, unknown> }> = []
  const viewer = { entities: { getById: (id: string) => entities.get(id) } }
  const bridge = {
    execute: vi.fn(async ({ action, params }: { action: string; params: Record<string, unknown> }) => {
      actions.push({ action, params })
      if (action === 'removeEntity') {
        const existed = entities.delete(params.entityId as string)
        return { success: existed }
      }
      if (action === 'updateEntity') {
        return { success: entities.has(params.entityId as string) }
      }
      if (action === 'session.restoreEntity') {
        const id = params.entityId as string
        if (!id || entities.has(id)) return { success: false, error: 'duplicate' }
        entities.set(id, { id })
        return { success: true, data: { entityId: id } }
      }
      throw new Error('Unexpected command ' + action)
    }),
  }
  const make = new Function('viewer', 'bridge', VIEWER_RESTORATION_SCRIPT + `
    return { remember: rememberRestoredRuntimeEntity,
      forget: forgetRestoredRuntimeEntity, clear: clearRestoredRuntimeEntities,
      reconcile: reconcileRestoredRuntimeEntities,
      tracked: function () { return Object.assign({}, restoredRuntimeEntities) } }
  `) as (view: { entities: { getById: (id: string) => { id: string } | undefined } }, executor: typeof bridge) => {
    remember: (id: string, fingerprint: string) => void
    forget: (id: string) => void
    clear: () => void
    reconcile: (intents: SceneIntent[]) => Promise<void>
    tracked: () => Record<string, string | null>
  }
  return { manager: make(viewer, bridge), viewer, bridge, actions, entities }
}

describe('Viewer 3D/entity checkpoint reconciliation', () => {
  const point: SceneIntent = {
    entityId: 'stable-marker', layerId: 'marker_stable-marker', action: 'addMarker',
    createParams: { longitude: 114.1, latitude: 22.5, label: 'A' },
  }
  const model: SceneIntent = {
    entityId: 'stable-model', layerId: 'model_stable-model', action: 'addModel',
    createParams: { longitude: 114.2, latitude: 22.6, height: 60, url: '/models/building.glb' },
    updateParams: { scale: 3, position: { longitude: 114.25, latitude: 22.65, height: 90 } },
  }
  it('restores a model with stable ID and merges its final edits', async () => {
    const app = harness()
    await app.manager.reconcile([point, model])
    expect([...app.entities.keys()]).toEqual(['stable-marker', 'stable-model'])
    expect(app.actions).toEqual([
      { action: 'session.restoreEntity', params: { action: 'addMarker', ...point.createParams, entityId: point.entityId } },
      { action: 'session.restoreEntity', params: { action: 'addModel', ...model.createParams, entityId: model.entityId } },
      { action: 'updateEntity', params: { entityId: model.entityId, ...model.updateParams } },
    ])
    const callCount = app.actions.length
    await app.manager.reconcile([point, model])
    expect(app.actions).toHaveLength(callCount)
  })

  it('removes stale objects and replays earlier model shape without duplicating entities', async () => {
    const app = harness()
    await app.manager.reconcile([point, model])
    const oldModel: SceneIntent = { ...model, updateParams: { scale: 1 } }
    await app.manager.reconcile([oldModel])
    expect([...app.entities.keys()]).toEqual(['stable-model'])
    expect(app.actions.slice(-4)).toEqual([
      { action: 'removeEntity', params: { entityId: point.entityId } },
      { action: 'removeEntity', params: { entityId: model.entityId } },
      { action: 'session.restoreEntity', params: { action: 'addModel', ...model.createParams, entityId: model.entityId } },
      { action: 'updateEntity', params: { entityId: model.entityId, scale: 1 } },
    ])
    await app.manager.reconcile([])
    expect(app.entities.size).toBe(0)
    expect(app.manager.tracked()).toEqual({})
  })

  it('does not remove a Viewer-owned entity with an untracked collision', async () => {
    const app = harness()
    app.entities.set('stable-marker', { id: 'stable-marker' })
    await expect(app.manager.reconcile([point])).rejects.toThrow('非托管对象冲突')
    expect(app.entities.has('stable-marker')).toBe(true)
    expect(app.actions).toEqual([])
  })

  it('keeps failed cleanup intent until it can be retried', async () => {
    const app = harness()
    await app.manager.reconcile([point])
    app.entities.delete('stable-marker')
    // External disappearance is safe and clears the orphaned ownership record.
    await app.manager.reconcile([])
    expect(app.manager.tracked()).toEqual({})
    await app.manager.reconcile([point])
    expect(app.entities.has('stable-marker')).toBe(true)
  })
})
