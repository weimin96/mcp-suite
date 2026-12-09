import { resolveWfsEndpoint, wfsTypeNameSchema, type GeoJsonFeatureCollection, type WfsBusinessSource } from '@openlayers-mcp/contracts'
import { parseFeatureCollection } from '@openlayers-mcp/core'

export const WFS_CRS84 = 'urn:ogc:def:crs:OGC:1.3:CRS84'
export const WFS_LIMITS = Object.freeze({
  pageSize: 250, maxFeatures: 2000, maxPages: 12, maxBytes: 4 * 1024 * 1024, timeoutMs: 12000,
})
type Limits = { [K in keyof typeof WFS_LIMITS]: number }
type Bbox = readonly [number, number, number, number]
type Source = Pick<WfsBusinessSource, 'url' | 'typeName' | 'profile'>
type Options = { signal: AbortSignal; limits?: Partial<Limits> }
type Reason = 'feature-limit' | 'page-limit' | 'byte-limit' | 'time-limit'
export type WfsViewportResult = { data: GeoJsonFeatureCollection; pages: number } &
  ({ status: 'complete' } | { status: 'partial'; reason: Reason })

function limitsOf(input: Options['limits']): Limits {
  const limits: Limits = { ...WFS_LIMITS, ...input }
  for (const k of Object.keys(WFS_LIMITS) as (keyof Limits)[]) {
    if (!Number.isSafeInteger(limits[k]) || limits[k] < 1 || limits[k] > WFS_LIMITS[k])
      throw new RangeError('Invalid WFS resource limit: ' + k)
  }
  return limits
}

/** Same fixed endpoint for every page. Never resolve links/hrefs from a WFS response. */
export function buildWfsGetFeatureUrl(source: Source, bbox: Bbox, startIndex: number, count: number): URL {
  const [west, south, east, north] = bbox
  if (bbox.length !== 4 || ![west, south, east, north].every(Number.isFinite) || west < -180 || east > 180 ||
      south < -90 || north > 90 || west >= east || south >= north)
    throw new RangeError('Expected an ordered non-wrapping WGS84 viewport')
  if (!Number.isSafeInteger(startIndex) || startIndex < 0 || startIndex >= WFS_LIMITS.maxFeatures ||
      !Number.isSafeInteger(count) || count < 1 || count > WFS_LIMITS.pageSize)
    throw new RangeError('Invalid WFS page window')
  if (!wfsTypeNameSchema.safeParse(source.typeName).success) throw new TypeError('Invalid WFS feature type name')
  if (source.url.startsWith('/') && !globalThis.location?.origin) throw new Error('A same-origin WFS path requires a Viewer origin')
  const url = resolveWfsEndpoint(source.url, globalThis.location?.origin ?? 'https://catalog.invalid')
  url.search = new URLSearchParams({
    service: 'WFS', version: '2.0.0', request: 'GetFeature', typeNames: source.typeName,
    outputFormat: 'application/json', srsName: WFS_CRS84, bbox: [...bbox, WFS_CRS84].join(','),
    startIndex: String(startIndex), count: String(count),
  }).toString()
  return url
}

class ByteLimit extends Error { constructor() { super('WFS viewport exceeded its byte limit; zoom in') } }
class TimeLimit extends Error { constructor() { super('WFS viewport timed out; zoom in or retry') } }

/** Bound actual decoded bytes even when Content-Length is missing or the response is compressed. */
async function readPage(response: Response, remaining: number, checkDeadline: () => void) {
  if (response.status !== 200) throw new Error('WFS returned HTTP ' + response.status)
  const mime = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
  if (mime !== 'application/json' && mime !== 'application/geo+json') throw new Error('WFS did not return GeoJSON')
  const declared = response.headers.get('content-length')
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > remaining) throw new ByteLimit()
  if (!response.body) throw new Error('WFS response has no body')
  const reader = response.body.getReader()
  let buffer = new Uint8Array(0), bytes = 0
  try {
    while (true) {
      checkDeadline()
      const { value, done } = await reader.read()
      checkDeadline()
      if (done) break
      const end = bytes + value.byteLength
      if (end > remaining) throw new ByteLimit()
      // Retain no arbitrary backing buffer and no unbounded array of tiny chunks.
      if (end > buffer.length) {
        const grown = new Uint8Array(Math.min(remaining, Math.max(end, buffer.length * 2, 1024)))
        grown.set(buffer); buffer = grown
      }
      buffer.set(value, bytes); bytes = end
    }
  } catch (error) {
    void reader.cancel().catch(() => {})
    if (error instanceof ByteLimit || error instanceof TimeLimit) throw error
    checkDeadline()
    throw new Error('WFS response stream failed')
  } finally { reader.releaseLock() }
  let page: unknown
  try { page = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytes))) as unknown }
  catch { throw new TypeError('WFS returned invalid UTF-8 JSON') }
  return { page, bytes }
}

function countField(raw: unknown, unknownAllowed: boolean): number | undefined {
  if (raw === undefined || (unknownAllowed && raw === 'unknown')) return undefined
  const n = (typeof raw === 'string' && /^\d+$/.test(raw)) ? Number(raw) : raw
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) throw new Error('Invalid WFS result count')
  return n
}

function assertCrs(record: Record<string, unknown>, profile?: Source['profile']) {
  if (record.crs == null) return
  const crs = record.crs as { type?: unknown; properties?: { name?: unknown } }
  // GeoServer's GeoJSON encoder may identify the explicitly requested CRS84
  // result as EPSG:4326 at collection level, while serializing positions as x/y.
  // Only the catalog operator can enable this profile. Never infer/swap axes.
  if (profile === 'geoserver' && crs.type === 'name' && crs.properties?.name === 'urn:ogc:def:crs:EPSG::4326') return
  if (crs.type !== 'name' || (crs.properties?.name !== WFS_CRS84 && crs.properties?.name !== 'OGC:CRS84'))
    throw new Error('WFS GeoJSON must use longitude-first CRS84')
}
function checkGeometryCrs(geometry: NonNullable<GeoJsonFeatureCollection['features'][number]['geometry']>) {
  assertCrs(geometry)
  if (geometry.type === 'GeometryCollection')
    for (const child of geometry.geometries ?? []) checkGeometryCrs(child as typeof geometry)
}

function checkedPage(value: unknown, count: number, profile?: Source['profile']) {
  let collection: GeoJsonFeatureCollection
  try {
    collection = parseFeatureCollection(value, { maxFeatures: count, maxSerializedBytes: WFS_LIMITS.maxBytes })
  } catch {
    throw new TypeError('WFS returned invalid WGS84 GeoJSON or exceeded the requested page size')
  }
  assertCrs(collection, profile)
  for (const f of collection.features) {
    assertCrs(f)
    if ((typeof f.id !== 'string' || !f.id.trim() || f.id.length > 1024) && !Number.isSafeInteger(f.id))
      throw new TypeError('WFS features require a stable string or safe-integer GeoJSON ID')
    if (!f.geometry) throw new TypeError('WFS map features require a geometry')
    checkGeometryCrs(f.geometry)
  }
  const returned = countField(collection.numberReturned, false)
  if (returned !== undefined && returned !== collection.features.length) throw new Error('WFS numberReturned disagrees with page size')
  return { rows: collection.features, matched: countField(collection.numberMatched ?? collection.totalFeatures, true) }
}

/** Callers cancel AND generation-check results before publishing. Remote rows never enter session storage. */
export async function loadWfsViewport(source: Source, bbox: Bbox, options: Options): Promise<WfsViewportResult> {
  const limits = limitsOf(options.limits)
  const controller = new AbortController(), outer = options.signal
  const start = performance.now()
  const abortError = () => new DOMException('WFS viewport request cancelled', 'AbortError')
  const cancel = () => controller.abort(abortError())
  let timedOut = false
  const timeout = () => { timedOut = true; controller.abort(new TimeLimit()) }
  const checkDeadline = () => {
    if (outer.aborted) throw abortError()
    if (timedOut || performance.now() - start >= limits.timeoutMs) throw new TimeLimit()
  }
  if (outer.aborted) throw abortError()
  outer.addEventListener('abort', cancel, { once: true })
  const timer = setTimeout(timeout, limits.timeoutMs)
  const data: GeoJsonFeatureCollection = { type: 'FeatureCollection', features: [] }
  const seen = new Set<string | number>()
  let bytes = 0, pages = 0, matched: number | undefined
  const partial = (reason: Reason): WfsViewportResult => ({ data, pages, status: 'partial', reason })
  try {
    while (true) {
      checkDeadline()
      const offset = data.features.length, count = Math.min(limits.pageSize, limits.maxFeatures - offset)
      const url = buildWfsGetFeatureUrl(source, bbox, offset, count)
      let response: Response
      try {
        response = await fetch(url, { signal: controller.signal, method: 'GET', mode: 'cors',
          credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', cache: 'no-store',
          headers: { Accept: 'application/geo+json, application/json' } })
      } catch {
        checkDeadline()
        throw new Error('WFS request failed (network, CORS or redirect)')
      }
      const result = await readPage(response, limits.maxBytes - bytes, checkDeadline)
      const page = checkedPage(result.page, count, source.profile)
      if (page.matched !== undefined) {
        if (matched !== undefined && matched !== page.matched) throw new Error('WFS result count changed during paging; retry')
        matched = page.matched
      }
      if (matched !== undefined &&
          (offset + page.rows.length > matched || (!page.rows.length && offset !== matched)))
        throw new Error('WFS page disagrees with numberMatched')
      for (const f of page.rows) {
        const id = f.id!
        if (seen.has(id)) throw new Error('Duplicate WFS feature ID; a stable paged source is required')
        seen.add(id)
      }
      checkDeadline()
      data.features.push(...page.rows); pages++; bytes += result.bytes
      if (matched === data.features.length || page.rows.length === 0) return { data, pages, status: 'complete' }
      // Short pages may just reflect a server COUNT cap; with unknown total require an empty page to establish completion.
      if (data.features.length >= limits.maxFeatures) return partial('feature-limit')
      if (pages >= limits.maxPages) return partial('page-limit')
      if (bytes >= limits.maxBytes) return partial('byte-limit')
    }
  } catch (error) {
    if (outer.aborted) throw abortError()
    if (timedOut || error instanceof TimeLimit) {
      if (pages) return partial('time-limit')
      throw new TimeLimit()
    }
    if (error instanceof ByteLimit && pages) return partial('byte-limit')
    throw error
  } finally {
    clearTimeout(timer); outer.removeEventListener('abort', cancel)
    controller.abort() // release any rejected response whose body was never read
  }
}
