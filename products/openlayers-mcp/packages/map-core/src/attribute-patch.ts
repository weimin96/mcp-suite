// One authoritative implementation of the literal attribute patch semantics
// shared by the live Viewer edit and the Runtime feature patch. Keeping it in
// one place is what makes a batch commit by the Runtime identical to the batch
// the Viewer already displayed.
type Attributes = Record<string, unknown>

const bytes = (text: string) => new TextEncoder().encode(text).byteLength

export function plainAttributes(value: unknown): value is Attributes {
  return value !== null && typeof value === 'object' &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
}

/** Attribute values must be JSON so the committed document stays portable. */
export function checkAttributeValues(value: unknown, depth = 0): void {
  if (depth > 64) throw new RangeError('Attribute value exceeds 64 nested levels')
  if (value === null || typeof value === 'string' || typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))) return
  if (Array.isArray(value)) {
    for (const item of value) checkAttributeValues(item, depth + 1)
    return
  }
  if (plainAttributes(value)) {
    for (const item of Object.values(value)) checkAttributeValues(item, depth + 1)
    return
  }
  throw new TypeError('Attribute values must be JSON values')
}

/** Deep JSON equality independent of object key order. */
export function sameAttributeValue(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((value, index) => sameAttributeValue(value, b[index]))
  if (!plainAttributes(a) || !plainAttributes(b)) return false
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && sameAttributeValue(a[key], b[key]))
}

export interface AttributePatch {
  set: Attributes
  unset: string[]
}

/** Validate (never coerce) the literal set/unset delta before it can be applied. */
export function parseAttributePatch(set: unknown, unset: unknown): AttributePatch {
  if (set !== undefined && !plainAttributes(set))
    throw new TypeError('set must be an object of literal attribute names and JSON values')
  if (unset !== undefined && (!Array.isArray(unset) || !unset.every(field => typeof field === 'string')))
    throw new TypeError('unset must be an array of attribute names')
  const values: Attributes = set === undefined ? {} : set
  const removed = unset === undefined ? [] : unset as string[]
  const fields = [...Object.keys(values), ...removed]
  if (!fields.length || fields.length > 64 || new Set(fields).size !== fields.length || fields.some(key => key.length > 1024))
    throw new TypeError('Supply 1–64 distinct fields for set/unset, each at most 1024 characters')
  checkAttributeValues(values)
  if (bytes(JSON.stringify(values)) > 64 * 1024) throw new RangeError('Attribute patch exceeds 64 KiB')
  return { set: values, unset: removed }
}

/** Apply one validated delta to a copy of the current attributes. `modified`
 * lists only the fields whose value actually changes, in patch order. */
export function patchAttributes(
  current: Attributes | null,
  patch: AttributePatch,
): { properties: Attributes; modified: string[] } {
  const properties: Attributes = { ...current }
  const modified: string[] = []
  for (const field of [...Object.keys(patch.set), ...patch.unset]) {
    if (Object.hasOwn(patch.set, field)) {
      if (current && Object.hasOwn(current, field) && sameAttributeValue(current[field], patch.set[field])) continue
      // Define a data member; "__proto__" is a legitimate literal attribute.
      Object.defineProperty(properties, field, { value: patch.set[field], configurable: true, writable: true, enumerable: true })
    } else {
      if (!Object.hasOwn(properties, field)) continue
      delete properties[field]
    }
    modified.push(field)
  }
  return { properties, modified }
}
