import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'

import { controlProducts, type ControlProduct, type RuntimeCounters } from '@mcp-suite/control-contracts'
export interface ControlConfig { readonly url: string; readonly adapterToken: string }
export class ControlError extends Error {
  readonly status: 400 | 401 | 403 | 503
  constructor(status: 400 | 401 | 403 | 503, message: string) { super(message); this.name = 'ControlError'; this.status = status }
}
const UUID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i
const asciiToken = /^[\x21-\x7e]+$/
const validToken = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 4096 && asciiToken.test(value)
const productOk = (p: string): p is ControlProduct => controlProducts.some(product => product === p)
export const isControlKey = (token: unknown): boolean => typeof token === 'string' && token.startsWith('mcpctl_')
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
const maxResponse = 4096
async function readSmallJson(response: Response): Promise<unknown> {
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
  if (!config || !productOk(product)) throw new ControlError(503, 'MCP control unavailable')
  try {
    const response = await fetch(config.url + '/api/control/v1/' + operation, {
      method: 'POST', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(3000),
      headers: { authorization: 'Bearer ' + config.adapterToken, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ product, ...payload }),
    })
    if (response.status !== 200) {
      await response.body?.cancel()
      if (response.status === 401 || response.status === 403) throw new ControlError(response.status, 'MCP credential rejected')
      throw new Error('Invalid control reply')
    }
    return await readSmallJson(response)
  } catch (error) {
    if (error instanceof ControlError) throw error
    throw new ControlError(503, 'MCP control unavailable')
  }
}

function record(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new ControlError(503, 'Invalid control reply')
  return body as Record<string, unknown>
}

export async function authorizeControlKey(config: ControlConfig | null, product: ControlProduct, apiKey: string): Promise<{spaceId: string; keyId?: string}> {
  if (!config || !productOk(product)) throw new ControlError(503, 'MCP control unavailable')
  if (!validToken(apiKey) || (!isControlKey(apiKey) && !(product === 'modra' && apiKey.startsWith('modra_sk_'))))
    throw new ControlError(401, 'Invalid MCP credential')
  const body = record(await post(config, product, 'authorize', {apiKey}))
  if (typeof body.spaceId !== 'string' || !UUID.test(body.spaceId) ||
    (body.keyId !== undefined && (typeof body.keyId !== 'string' || !UUID.test(body.keyId))))
    throw new ControlError(503, 'Invalid control reply')
  const spaceId = body.spaceId.toLowerCase()
  return typeof body.keyId === 'string' ? {spaceId, keyId: body.keyId.toLowerCase()} : {spaceId}
}

export async function introspectControlKey(config: ControlConfig | null, product: ControlProduct, keyId: string, spaceId: string): Promise<boolean> {
  if (!UUID.test(keyId) || !UUID.test(spaceId)) return false
  try {
    const reply = record(await post(config, product, 'introspect', {keyId, spaceId}))
    if (typeof reply.active !== 'boolean') throw new ControlError(503, 'Invalid control reply')
    return reply.active
  } catch (error) {
    if (error instanceof ControlError && (error.status === 401 || error.status === 403)) return false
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
      const {mcpSessions, viewerConnected, viewerReady, inFlightRequests} = snapshot()
      const reply = record(await post(config, product, 'heartbeat', {instanceId, mcpSessions, viewerConnected, viewerReady, inFlightRequests}))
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
