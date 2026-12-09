import { describe, expect, it, vi } from 'vitest'
import { validateCesiumToolOutput } from 'cesium-mcp-contracts'
import { entityExecutors } from './entity.js'

describe('entity executor result contracts', () => {
  const fakeBridge = (ok: boolean) => ({
    updateEntity: vi.fn(() => ok),
    removeEntity: vi.fn(() => ok),
  })
  it('does not emit undefined optional output properties on successful mutations', () => {
    const b = fakeBridge(true)
    const updated = entityExecutors.updateEntity({ entityId: 'stable-model', scale: 2.3 }, b as never)
    const removed = entityExecutors.removeEntity({ entityId: 'stable-model' }, b as never)
    expect(updated).toEqual({ success: true, message: 'Entity updated' })
    expect(removed).toEqual({ success: true, message: 'Entity removed' })
    expect(validateCesiumToolOutput('updateEntity', updated)).toMatchObject({ valid: true })
    expect(validateCesiumToolOutput('removeEntity', removed)).toMatchObject({ valid: true })
  })
  it('returns valid string errors on failed mutations', () => {
    const b = fakeBridge(false)
    const updated = entityExecutors.updateEntity({ entityId: 'missing' }, b as never)
    const removed = entityExecutors.removeEntity({ entityId: 'missing' }, b as never)
    expect(updated).toEqual({ success: false, error: 'Entity not found: missing' })
    expect(removed).toEqual({ success: false, error: 'Entity not found: missing' })
    expect(validateCesiumToolOutput('updateEntity', updated)).toMatchObject({ valid: true })
    expect(validateCesiumToolOutput('removeEntity', removed)).toMatchObject({ valid: true })
  })
})
