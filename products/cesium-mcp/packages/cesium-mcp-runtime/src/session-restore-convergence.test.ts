import { describe, expect, it, vi } from 'vitest'

import type { MapSessionRestorePayload } from './map-session-recovery.js'
import { convergeSessionRestoration } from './session-restore-convergence.js'

function payload(revision = 1): MapSessionRestorePayload {
  return { revision, notes: [], layers: [] }
}

describe('convergeSessionRestoration', () => {
  it('does not issue an unnecessary restore when the Viewer has no durable state', async () => {
    const restore = vi.fn()
    await expect(convergeSessionRestoration(() => undefined, restore))
      .resolves.toEqual({ attempts: 0, revision: undefined })
    expect(restore).not.toHaveBeenCalled()
  })

  it('acknowledges an unchanged snapshot with one restore', async () => {
    const state = payload(7)
    const restore = vi.fn(async () => {})
    await expect(convergeSessionRestoration(() => state, restore))
      .resolves.toEqual({ attempts: 1, revision: 7 })
    expect(restore).toHaveBeenCalledTimes(1)
  })

  it('replays a newly staged layer even when the session revision did not change', async () => {
    let current = payload(3)
    const applied: MapSessionRestorePayload[] = []
    const restore = vi.fn(async (candidate: MapSessionRestorePayload) => {
      applied.push(structuredClone(candidate))
      if (applied.length === 1) {
        current = {
          ...current,
          layers: [{ id: 'new-layer', assetId: 'asset-1', assetPath: '/api/assets/asset-1/data.geojson' }],
        }
      }
    })
    await expect(convergeSessionRestoration(() => current, restore))
      .resolves.toEqual({ attempts: 2, revision: 3 })
    expect(applied[0]?.layers).toHaveLength(0)
    expect(applied[1]?.layers.map(layer => layer.id)).toEqual(['new-layer'])
  })

  it('does not release readiness if every restore is invalidated or state is deleted', async () => {
    let revision = 0
    const restore = vi.fn(async () => { revision++ })
    await expect(convergeSessionRestoration(() => payload(revision), restore, 3))
      .rejects.toThrow('changed during browser restoration (3 attempts)')
    expect(restore).toHaveBeenCalledTimes(3)
    await expect(convergeSessionRestoration(
      (() => {
        let calls = 0
        return () => (++calls > 1 ? undefined : payload())
      })(),
      async () => {},
    )).rejects.toThrow('disappeared')
  })

  it('rejects an invalid retry cap', async () => {
    await expect(convergeSessionRestoration(() => payload(), async () => {}, 0))
      .rejects.toThrow('positive safe integer')
  })
})
