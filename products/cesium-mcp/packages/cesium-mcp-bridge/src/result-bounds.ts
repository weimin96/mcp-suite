export interface InspectableValueLimits {
  maxDepth?: number
  maxObjectKeys?: number
  maxArrayItems?: number
  maxStringLength?: number
}

export interface BoundedInspectableValue {
  value: unknown
  truncated: boolean
}

const DEFAULT_LIMITS = {
  maxDepth: 4,
  maxObjectKeys: 64,
  maxArrayItems: 256,
  maxStringLength: 4096,
}

export function boundInspectableValue(
  value: unknown,
  limits: InspectableValueLimits = {},
): BoundedInspectableValue {
  const resolved = { ...DEFAULT_LIMITS, ...limits }
  const active = new WeakSet<object>()

  const visit = (input: unknown, depth: number): BoundedInspectableValue => {
    if (input === null || typeof input === 'number' || typeof input === 'boolean') {
      return { value: input, truncated: false }
    }
    if (typeof input === 'string') {
      if (input.length <= resolved.maxStringLength) return { value: input, truncated: false }
      return {
        value: input.slice(0, resolved.maxStringLength),
        truncated: true,
      }
    }
    if (typeof input === 'bigint') {
      return { value: input.toString(), truncated: true }
    }
    if (input === undefined) return { value: undefined, truncated: false }
    if (typeof input === 'function' || typeof input === 'symbol') {
      return { value: String(input), truncated: true }
    }
    if (typeof input !== 'object') return { value: input, truncated: false }

    if (depth >= resolved.maxDepth) {
      return { value: '[MaxDepth]', truncated: true }
    }
    if (active.has(input)) {
      return { value: '[Circular]', truncated: true }
    }
    active.add(input)

    if (Array.isArray(input) || ArrayBuffer.isView(input)) {
      const values = input as unknown as ArrayLike<unknown>
      const output: unknown[] = []
      let truncated = values.length > resolved.maxArrayItems
      const length = Math.min(values.length, resolved.maxArrayItems)
      for (let index = 0; index < length; index++) {
        const item = values[index]
        const bounded = visit(item, depth + 1)
        output.push(bounded.value)
        truncated ||= bounded.truncated
      }
      active.delete(input)
      return { value: output, truncated }
    }

    const output: Record<string, unknown> = {}
    let truncated = false
    let count = 0
    for (const key in input as Record<string, unknown>) {
      if (!Object.prototype.hasOwnProperty.call(input, key)) continue
      if (count >= resolved.maxObjectKeys) {
        truncated = true
        break
      }
      count++
      let child: unknown
      try {
        child = (input as Record<string, unknown>)[key]
      } catch {
        output[key] = '[Unserializable]'
        truncated = true
        continue
      }
      const bounded = visit(child, depth + 1)
      output[key] = bounded.value
      truncated ||= bounded.truncated
    }
    active.delete(input)
    return { value: output, truncated }
  }

  return visit(value, 0)
}
