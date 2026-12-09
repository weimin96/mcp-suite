import { describe, expect, it } from 'vitest'

import { boundInspectableValue } from './result-bounds'

describe('boundInspectableValue', () => {
  it('bounds strings, arrays, objects, and nesting while preserving simple values', () => {
    const result = boundInspectableValue({
      label: 'abcdef',
      values: [1, 2, 3, 4],
      nested: { a: { b: { c: 1 } } },
    }, {
      maxStringLength: 3,
      maxArrayItems: 2,
      maxDepth: 3,
    })

    expect(result.truncated).toBe(true)
    expect(result.value).toEqual({
      label: 'abc',
      values: [1, 2],
      nested: { a: { b: '[MaxDepth]' } },
    })
  })

  it('handles cyclic objects without throwing during later JSON serialization', () => {
    const value: Record<string, unknown> = {}
    value.self = value

    const result = boundInspectableValue(value)

    expect(result).toEqual({ value: { self: '[Circular]' }, truncated: true })
    expect(() => JSON.stringify(result.value)).not.toThrow()
  })

  it('does not treat repeated non-cyclic references as circular', () => {
    const shared = { value: 1 }

    const result = boundInspectableValue({ first: shared, second: shared })

    expect(result).toEqual({
      value: { first: { value: 1 }, second: { value: 1 } },
      truncated: false,
    })
  })

  it('contains property getters that throw', () => {
    const value = Object.defineProperty({}, 'danger', {
      enumerable: true,
      get() { throw new Error('boom') },
    })

    expect(boundInspectableValue(value)).toEqual({
      value: { danger: '[Unserializable]' },
      truncated: true,
    })
  })
})
