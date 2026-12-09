import { z } from 'zod'

// One feature type, not an expression, filter, sort clause or comma-separated list.
export const wfsTypeNameSchema = z.string().min(1).max(200)
  .regex(/^(?:[\p{L}_][\p{L}\p{M}\p{N}_.-]*:)?[\p{L}_][\p{L}\p{M}\p{N}_.-]*$/u)

/** Only the operator catalog supplies this value, never an MCP command or a saved document. */
export function resolveWfsEndpoint(value: string, base: string): URL {
  const absolute = /^https?:\/\/([^/]+)/i.exec(value)
  const relative = value.startsWith('/') && !value.startsWith('//')
  if (value.length > 2048 || (!absolute && !relative) ||
      /[?#\\{}\u0000-\u0020\u007f]/.test(value) || absolute?.[1]?.includes('@'))
    throw new TypeError('WFS requires a fixed HTTP(S) endpoint without credentials, query or fragment')
  let url: URL
  try { url = new URL(value, base) } catch { throw new TypeError('Invalid WFS endpoint') }
  if (!/^https?:$/.test(url.protocol) || !url.hostname || url.username || url.password)
    throw new TypeError('Invalid WFS endpoint')
  return url
}

export const wfsBusinessSourceSchema = z.strictObject({
  kind: z.literal('wfs'),
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/),
  name: z.string().trim().min(1).max(200),
  url: z.string().min(1).max(2048).refine(raw => {
    try { resolveWfsEndpoint(raw, 'https://catalog.invalid'); return true } catch { return false }
  }, 'Invalid fixed WFS endpoint'),
  typeName: wfsTypeNameSchema,
  profile: z.literal('geoserver').optional(),
})
export type WfsBusinessSource = z.infer<typeof wfsBusinessSourceSchema>
