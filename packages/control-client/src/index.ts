import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'

import {
  CATALOG_EPOCH_HEADER, controlRecord, hasControlKeyPrefix, isCatalogEpoch, isControlProduct, isControlUuid, isMapProduct,
  MAX_DEFAULT_LAYER_BYTES, readControlGrantReply, readRuntimeHeartbeat, runtimeCounterNames, validateDefaultLayerTree,
  type ControlGrantReply, type ControlProduct, type MapProduct, type PublishedDefaultLayerTree, type RuntimeCounters,
  type RuntimeHeartbeatRequest,
} from '@mcp-suite/control-contracts'
import {
  MAX_SNAPSHOT_REF_LENGTH, ShareContractError, isShareProduct, isShareToken, validateShareCreateRequest,
  validateShareIntrospectionRequest, validateShareLinkRecord, type ShareCreateRequest, type ShareCreatedResult,
  type ShareIntrospectionResult, type ShareLinkRecord, type ShareProduct,
} from '@mcp-suite/share-contracts'
export { isControlKey } from '@mcp-suite/control-contracts'
export interface ControlConfig { readonly url: string; readonly adapterToken: string }
/** Why a control call failed. `status` is what the calling Runtime exposes to its own
 * caller; a rejected Runtime adapter identity is an operator fault (503), never a
 * verdict about the user's API key (401/403). */
export type ControlErrorKind =
  'invalid-request' | 'user-credential' | 'runtime-credential' | 'unavailable' | 'not-configured'
export class ControlError extends Error {
  readonly status: 400 | 401 | 403 | 404 | 503
  readonly kind: ControlErrorKind
  constructor(status: 400 | 401 | 403 | 404 | 503, message: string, kind: ControlErrorKind = controlErrorKind(status)) {
    super(message); this.name = 'ControlError'; this.status = status; this.kind = kind
  }
}
function controlErrorKind(status: 400 | 401 | 403 | 404 | 503): ControlErrorKind {
  return status === 400 ? 'invalid-request' : status === 401 || status === 403 ? 'user-credential'
    : status === 404 ? 'not-configured' : 'unavailable'
}
const asciiToken = /^[\x21-\x7e]+$/
const validToken = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 4096 && asciiToken.test(value)
// Read only the two configured values; no ambient credentials or default authority.
export function readControlConfig(env: Readonly<Record<string,string | undefined>>): ControlConfig | null {
  const url = env.MCP_CONTROL_URL
  const adapterToken = env.MCP_CONTROL_ADAPTER_TOKEN
  if (url === undefined && adapterToken === undefined) return null
  if (!url || !validToken(adapterToken)) throw new Error('Configure both MCP_CONTROL_URL and MCP_CONTROL_ADAPTER_TOKEN')
  let parsed: URL
  try { parsed = new URL(url) } catch { throw new Error('Invalid MCP_CONTROL_URL') }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.hash || parsed.search) throw new Error('Invalid MCP_CONTROL_URL')
  return Object.freeze({url: parsed.href.replace(/\/+$/, ''), adapterToken})
}
function equalSecret(a: string, b: string): boolean {
  return timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest())
}
export function isAdapterAuthorized(config: ControlConfig | null, auth: unknown): boolean {
  const token = typeof auth === 'string' && /^Bearer /i.test(auth) ? auth.slice(7) : undefined
  return !!config && validToken(token) && equalSecret(token, config.adapterToken)
}
async function readSmallJson(response: Response, maxResponse = 4096): Promise<unknown> {
  if (!response.body || Number(response.headers.get('content-length')) > maxResponse) {
    await response.body?.cancel()
    throw new Error('Invalid control reply')
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const {done, value} = await reader.read()
      if (done) break
      size += value.length
      if (size > maxResponse) { await reader.cancel(); throw new Error('Invalid control reply') }
      chunks.push(value)
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } finally { reader.releaseLock() }
}

async function post(config: ControlConfig | null, product: ControlProduct, operation: string, payload: object): Promise<unknown> {
  if (!config || !isControlProduct(product)) throw new ControlError(503, 'MCP control unavailable')
  try {
    const response = await fetch(config.url + '/api/control/v1/' + operation, {
      method: 'POST', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(3000),
      headers: { authorization: 'Bearer ' + config.adapterToken, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ product, ...payload }),
    })
    if (response.status !== 200) {
      await response.body?.cancel()
      // The control plane reserves 401 for its Runtime adapter bearer and 403 for the user's Key.
      // Collapsing them made a deployment misconfiguration look like a revoked user credential.
      if (response.status === 401) throw new ControlError(503, 'MCP runtime credential rejected', 'runtime-credential')
      if (response.status === 403) throw new ControlError(403, 'MCP user credential rejected', 'user-credential')
      throw new Error('Invalid control reply')
    }
    return await readSmallJson(response)
  } catch (error) {
    if (error instanceof ControlError) throw error
    throw new ControlError(503, 'MCP control unavailable')
  }
}

function record(body: unknown): Record<string, unknown> {
  const value = controlRecord(body)
  if (!value) throw new ControlError(503, 'Invalid control reply')
  return value
}

export async function authorizeControlKey(config: ControlConfig | null, product: ControlProduct, apiKey: string): Promise<ControlGrantReply> {
  if (!config || !isControlProduct(product)) throw new ControlError(503, 'MCP control unavailable')
  if (!validToken(apiKey) || !hasControlKeyPrefix(apiKey, product))
    throw new ControlError(401, 'Invalid MCP credential')
  const grant = readControlGrantReply(await post(config, product, 'authorize', {apiKey}))
  if (!grant) throw new ControlError(503, 'Invalid control reply')
  return grant
}

export async function introspectControlKey(config: ControlConfig | null, product: ControlProduct, keyId: string, spaceId: string): Promise<boolean> {
  if (!isControlUuid(keyId) || !isControlUuid(spaceId)) return false
  try {
    const reply = record(await post(config, product, 'introspect', {keyId, spaceId}))
    if (typeof reply.active !== 'boolean') throw new ControlError(503, 'Invalid control reply')
    return reply.active
  } catch (error) {
    // Only a rejected user Key is a definitive "inactive" verdict. An unavailable
    // authority or a rejected Runtime identity must stay distinguishable, not become a revocation.
    if (error instanceof ControlError && error.kind === 'user-credential') return false
    throw error
  }
}

/** At most one heartbeat in flight. Failed telemetry never blocks a Runtime request. */
export function createRuntimeHeartbeat(
  config: ControlConfig | null, product: ControlProduct, snapshot: () => RuntimeCounters,
  options: { intervalMs?: number; onError?: (error: unknown) => void } = {},
): () => void {
  if (!config) return () => {}
  const instanceId = randomUUID()
  const intervalMs = options.intervalMs ?? 10_000
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 20 || intervalMs > 2_147_483_647)
    throw new RangeError('Invalid heartbeat interval')
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const tick = async () => {
    try {
      const counters = snapshot()
      const validated = readRuntimeHeartbeat({instanceId, ...Object.fromEntries(runtimeCounterNames.map(key => [key, counters[key]]))})
      if ('error' in validated) throw new ControlError(503, 'Invalid heartbeat report')
      const body: RuntimeHeartbeatRequest = {product, ...validated.heartbeat}
      const reply = record(await post(config, product, 'heartbeat', body))
      if (reply.ok !== true) throw new ControlError(503, 'Invalid heartbeat reply')
    } catch (error) {
      if (!stopped && options.onError) {
        try { options.onError(error) } catch { /* Logging must not stop the lease. */ }
      }
    } finally {
      if (!stopped) {
        timer = setTimeout(() => { void tick() }, intervalMs)
        timer.unref()
      }
    }
  }
  void tick()
  return () => { stopped = true; clearTimeout(timer) }
}

/** One reader per Runtime and product. Local files are deliberately outside this transport.
 * Only transient connection failures / 5xx may use its last known publication.
 * A successful withdrawal or rejection clears that snapshot, including for subsequent retries.
 * A published revision is immutable and must move forward within one catalog generation, so a
 * smaller revision is rejected as a rollback. A different generation is authoritative: the
 * operator restored an older database and rotated the generation, so any revision it reports is
 * current. Control planes without the generation header keep the revision-only behaviour.
 * Never follow redirects or expose the service bearer to the browser. */
export function createDefaultLayerReader(config:ControlConfig, product:MapProduct):()=>Promise<PublishedDefaultLayerTree|null> {
  if (!isMapProduct(product)) throw new ControlError(400,'Invalid map product')
  const authority=readControlConfig({MCP_CONTROL_URL:config?.url,MCP_CONTROL_ADAPTER_TOKEN:config?.adapterToken})
  if (!authority) throw new ControlError(503,'MCP control unavailable')
  const endpoint=authority.url+'/api/control/v1/default-layers/'+product
  const headers={authorization:'Bearer '+authority.adapterToken,accept:'application/json'}
  let last:PublishedDefaultLayerTree|null=null
  let generation:string|undefined
  let loading:Promise<PublishedDefaultLayerTree|null>|undefined
  const unavailable=()=>new ControlError(503,'MCP default layer publication unavailable')
  const transient=():PublishedDefaultLayerTree=>{
    if (!last) throw unavailable()
    return last
  }
  async function refresh():Promise<PublishedDefaultLayerTree|null> {
    let response:Response
    try {
      response=await fetch(endpoint,{method:'GET',headers,redirect:'manual',cache:'no-store',signal:AbortSignal.timeout(3000)})
    } catch {return transient()}
    if (response.status!==200) {
      try {await response.body?.cancel()} catch { /* The HTTP status still applies. */ }
      if (response.status===204) {last=null;return null}
      if (response.status>=500 && response.status<=599) return transient()
      last=null
      if (response.status===404) throw new ControlError(404,'MCP default layer publication not configured')
      if (response.status===401) throw new ControlError(503,'MCP runtime credential rejected','runtime-credential')
      if (response.status===403) throw new ControlError(403,'MCP user credential rejected','user-credential')
      throw unavailable()
    }
    let raw:unknown
    try {
      raw=await readSmallJson(response,MAX_DEFAULT_LAYER_BYTES+4096)
    } catch (error) {
      if (error instanceof TypeError || (error instanceof DOMException && /^(TimeoutError|AbortError)$/.test(error.name))) return transient()
      throw unavailable()
    }
    let snapshot:PublishedDefaultLayerTree
    try {
      const body=record(raw)
      if (Object.keys(body).length!==2 || !Object.hasOwn(body,'tree') || typeof body.revision!=='number' ||
          !Number.isSafeInteger(body.revision) || body.revision<1) throw unavailable()
      snapshot={revision:body.revision,tree:validateDefaultLayerTree(body.tree,product)}
    } catch {throw unavailable()}
    const reported=response.headers.get(CATALOG_EPOCH_HEADER)
    // An absent or malformed generation header means an older control plane: keep revision-only
    // protection. An invalid value is never treated as a reset.
    const nextGeneration=isCatalogEpoch(reported)?reported:undefined
    const reset=last!==null&&nextGeneration!==undefined&&generation!==undefined&&nextGeneration!==generation
    if (!reset && last && snapshot.revision<last.revision) throw unavailable()
    if (nextGeneration!==undefined) generation=nextGeneration
    if (reset || !last || snapshot.revision!==last.revision) last=snapshot
    return last
  }
  return async()=>{
    loading??=refresh().finally(()=>{loading=undefined})
    // Consumers cannot accidentally mutate another Viewer's copy, including on a cache hit.
    return structuredClone(await loading)
  }
}

// Runtime-facing re-exports; the browser must import the contracts, not this Node client.
export {validateDefaultLayerTree, MAX_DEFAULT_LAYER_BYTES} from '@mcp-suite/control-contracts'
export type {DefaultLayerTree, DefaultLayerNode, DefaultLayerSource, PublishedDefaultLayerTree} from '@mcp-suite/control-contracts'
export type {
  ShareCapability, ShareCreatedResult, ShareCreateRequest, ShareIntrospectionRequest, ShareIntrospectionResult,
  ShareLinkRecord, ShareProduct, ShareStatus, WorkDescriptor, WorkVersionDescriptor,
} from '@mcp-suite/share-contracts'

/** Share calls use the control-plane adapter identity. Unlike the default-layer reader they never
 * reuse a cached publication or authorization decision: every failure stays fail-closed. */
const SHARE_RESPONSE_LIMIT = 8192
const shareSnapshotRefPattern = /^[A-Za-z0-9][A-Za-z0-9._~:/@+=%,-]*$/

function shareControlError(status: number, operation: 'create' | 'introspect'): ControlError {
  if (status === 400 || status === 409 || status === 413) return new ControlError(400, 'Invalid share request', 'invalid-request')
  if (status === 401) return new ControlError(503, 'MCP runtime credential rejected', 'runtime-credential')
  if (status === 403) return new ControlError(403, 'MCP user credential rejected', 'user-credential')
  if (status === 404) return new ControlError(404, operation === 'create' ? 'MCP share service not configured' : 'MCP share link not found', 'not-configured')
  return new ControlError(503, 'MCP control unavailable')
}

async function postShare(config: ControlConfig | null, operation: 'shares' | 'shares/introspect', payload: object): Promise<unknown> {
  if (!config) throw new ControlError(503, 'MCP control unavailable')
  let response: Response
  try {
    response = await fetch(config.url + '/api/control/v1/' + operation, {
      method: 'POST', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(3000),
      headers: {authorization: 'Bearer ' + config.adapterToken, 'content-type': 'application/json', accept: 'application/json'},
      body: JSON.stringify(payload),
    })
  } catch {
    throw new ControlError(503, 'MCP control unavailable')
  }
  const accepted = operation === 'shares' ? response.status === 200 || response.status === 201 : response.status === 200
  if (!accepted) {
    await response.body?.cancel()
    throw shareControlError(response.status, operation === 'shares' ? 'create' : 'introspect')
  }
  try { return await readSmallJson(response, SHARE_RESPONSE_LIMIT) }
  catch { throw new ControlError(503, 'Invalid control reply') }
}

function shareRecord(value: unknown, product: ShareProduct): ShareLinkRecord {
  let share: ShareLinkRecord
  try { share = validateShareLinkRecord(value) } catch (error) {
    if (error instanceof ShareContractError) throw new ControlError(503, 'Invalid control reply')
    throw error
  }
  if (share.product !== product) throw new ControlError(503, 'Invalid control reply')
  return share
}

function readCreatedShare(value: unknown, product: ShareProduct): ShareCreatedResult {
  const body = record(value)
  if (Object.keys(body).length !== 3 || !Object.hasOwn(body, 'share') ||
      !Object.hasOwn(body, 'token') || !Object.hasOwn(body, 'publicUrl')) throw new ControlError(503, 'Invalid control reply')
  const token = body.token
  if (!isShareToken(token)) throw new ControlError(503, 'Invalid control reply')
  const share = shareRecord(body.share, product)
  const publicUrl = body.publicUrl
  if (typeof publicUrl !== 'string') throw new ControlError(503, 'Invalid control reply')
  let parsed: URL
  try { parsed = new URL(publicUrl) } catch { throw new ControlError(503, 'Invalid control reply') }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password ||
      parsed.search || parsed.hash !== '#' + token) throw new ControlError(503, 'Invalid control reply')
  return {share, token, publicUrl}
}

function readShareSnapshotRef(value: unknown): string | null {
  if (value === null) return null
  if (typeof value !== 'string' || value.length > MAX_SNAPSHOT_REF_LENGTH || !shareSnapshotRefPattern.test(value) ||
      /(?:^|\/)\.\.(?:\/|$)/.test(value)) throw new ControlError(503, 'Invalid control reply')
  return value
}

function readShareSnapshotDigest(value: unknown): string | null {
  if (value === null) return null
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/i.test(value)) throw new ControlError(503, 'Invalid control reply')
  return value.toLowerCase()
}

function readShareIntrospection(value: unknown, product: ShareProduct): ShareIntrospectionResult {
  const body = record(value)
  if (Object.keys(body).length !== 3 || !Object.hasOwn(body, 'share') ||
      !Object.hasOwn(body, 'snapshotRef') || !Object.hasOwn(body, 'snapshotDigest'))
    throw new ControlError(503, 'Invalid control reply')
  const share = shareRecord(body.share, product)
  const snapshotRef = readShareSnapshotRef(body.snapshotRef)
  const snapshotDigest = readShareSnapshotDigest(body.snapshotDigest)
  if ((snapshotRef === null) !== (snapshotDigest === null)) throw new ControlError(503, 'Invalid control reply')
  // Revoked and expired links never reveal snapshot content.
  if (share.status !== 'active' && snapshotRef !== null) throw new ControlError(503, 'Invalid control reply')
  return {share, snapshotRef, snapshotDigest}
}

/** Create a public share link through the control plane's SSO adapter. The plaintext token is
 * returned exactly once; this client never includes it in error messages or logs. */
export async function createShareLink(config: ControlConfig | null, product: ShareProduct, input: ShareCreateRequest): Promise<ShareCreatedResult> {
  if (!config) throw new ControlError(503, 'MCP control unavailable')
  if (!isShareProduct(product)) throw new ControlError(400, 'Invalid share product', 'invalid-request')
  if (input?.product !== undefined && input.product !== product)
    throw new ControlError(400, 'Invalid share request: product', 'invalid-request')
  let request: ShareCreateRequest
  try { request = validateShareCreateRequest({...input, product}) } catch (error) {
    if (error instanceof ShareContractError) throw new ControlError(400, 'Invalid share request: ' + error.field, 'invalid-request')
    throw error
  }
  return readCreatedShare(await postShare(config, 'shares', request), product)
}

/** Resolve a share token to its share record and, while active, the immutable snapshot it pins.
 * A missing link is a definitive 404; transport and authority failures never degrade to a cached answer. */
export async function introspectShareLink(config: ControlConfig | null, product: ShareProduct, token: string): Promise<ShareIntrospectionResult> {
  if (!config) throw new ControlError(503, 'MCP control unavailable')
  if (!isShareProduct(product)) throw new ControlError(400, 'Invalid share product', 'invalid-request')
  let request: {product: ShareProduct; token: string}
  try { request = validateShareIntrospectionRequest({product, token}) } catch (error) {
    if (error instanceof ShareContractError) throw new ControlError(400, 'Invalid share request: ' + error.field, 'invalid-request')
    throw error
  }
  return readShareIntrospection(await postShare(config, 'shares/introspect', request), product)
}
