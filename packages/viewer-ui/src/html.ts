/** Escape a value for use in HTML text content or a quoted attribute. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function escapeAttr(value: string): string {
  return escapeHtml(value)
}

/** Render `data-*` attributes without letting callers inject arbitrary attributes. */
export function dataAttributes(data?: Record<string, string>): string {
  if (!data) return ''
  return Object.entries(data)
    .map(([key, value]) => {
      if (!/^[a-zA-Z0-9_-]+$/.test(key)) {
        throw new Error(`Invalid data attribute name: ${key}`)
      }
      return ` data-${key}="${escapeAttr(value)}"`
    })
    .join('')
}
