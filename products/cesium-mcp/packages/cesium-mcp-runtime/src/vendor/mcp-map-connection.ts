// GENERATED from @local/mcp-map-connection; edit the canonical source, not this snapshot. sha256=17183dbc78618b8028375045e1b59dedfc5182b0a75fefd32f26a72f78ee1270
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

export { VIEWER_REPLACED_CLOSE_CODE, shouldReconnectViewer } from './map-connection-policy.js'
export type MapProduct = 'cesium' | 'openlayers'
export interface ControlConfig { readonly url: string; readonly adapterToken: string }
export class ControlError extends Error {
  readonly status: 400 | 401 | 403 | 503
  constructor(status: 400 | 401 | 403 | 503, message: string) { super(message); this.name = 'ControlError'; this.status = status }
}
const UUID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i
const asciiToken = /^[\x21-\x7e]+$/
const validToken = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 4096 && asciiToken.test(value)
const productOk = (p: string) => p === 'cesium' || p === 'openlayers'
export const isControlKey = (token: unknown): boolean => typeof token === 'string' && token.startsWith('mcpctl_')
export const isControlSessionId = (id: unknown): boolean => typeof id === 'string' && /^ctl-[0-9a-f]{40}$/.test(id)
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
export function scopedSessionId(product: MapProduct, spaceId: string, externalSession: string): string {
  if (!productOk(product) || typeof spaceId !== 'string' || !UUID.test(spaceId)) throw new ControlError(503, 'Invalid authorized space')
  if (typeof externalSession !== 'string' || !/^[A-Za-z0-9._:-]{1,256}$/.test(externalSession))
    throw new ControlError(400, 'Explicit valid session ID required')
  return 'ctl-' + createHash('sha256').update(JSON.stringify([product, spaceId.toLowerCase(), externalSession])).digest('hex').slice(0,40)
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
export async function authorizeControlKey(config: ControlConfig | null, product: MapProduct, apiKey: string): Promise<{spaceId: string}> {
  if (!config || !productOk(product)) throw new ControlError(503, 'MCP control unavailable')
  if (!isControlKey(apiKey) || !validToken(apiKey)) throw new ControlError(401, 'Invalid MCP credential')
  try {
    const response = await fetch(config.url + '/api/control/v1/authorize', {
      method:'POST', redirect:'error', cache:'no-store', signal:AbortSignal.timeout(3000),
      headers:{authorization:'Bearer ' + config.adapterToken, 'content-type':'application/json', accept:'application/json'},
      body:JSON.stringify({product, apiKey}),
    })
    if (response.status !== 200) {
      await response.body?.cancel()
      if (response.status === 401 || response.status === 403) throw new ControlError(response.status, 'MCP credential rejected')
      throw new Error('Invalid control reply')
    }
    const body = await readSmallJson(response)
    if (typeof body !== 'object' || body === null || !('spaceId' in body) || typeof body.spaceId !== 'string' || !UUID.test(body.spaceId))
      throw new Error('Invalid control reply')
    return {spaceId: body.spaceId.toLowerCase()}
  } catch (e) {
    if (e instanceof ControlError) throw e
    throw new ControlError(503, 'MCP control unavailable')
  }
}
const maxTtl = 24 * 60 * 60 * 1000
export class ViewerTickets {
  private secret = randomBytes(32)
  private serial = 0n
  private admitted = new Map<string,{serial: bigint; until: number}>()
  private now: () => number
  private limit: number
  constructor(options: {now?: () => number; maxSessions?: number} = {}) {
    this.now = options.now ?? Date.now
    this.limit = options.maxSessions ?? 8192
    if (!Number.isSafeInteger(this.limit) || this.limit < 1) throw new RangeError('Invalid ticket capacity')
  }
  issue(sessionId: string, ttlMs = 5 * 60 * 1000): string {
    if (typeof sessionId !== 'string' || !/^[A-Za-z0-9._:-]{1,256}$/.test(sessionId)) throw new TypeError('Invalid Viewer session ID')
    if (!Number.isInteger(ttlMs) || ttlMs < 1000 || ttlMs > maxTtl) throw new RangeError('Invalid Viewer ticket TTL')
    const unsigned = 'v1.' + (this.now() + ttlMs) + '.' + (++this.serial).toString(16)
    return unsigned + '.' + this.mac(sessionId, unsigned)
  }
  private mac(session: string, payload: string): string {
    return createHmac('sha256', this.secret).update(JSON.stringify([session,payload])).digest('base64url')
  }
  private valid(sessionId:string,ticket:unknown): bigint | undefined {
    if (typeof ticket !== 'string' || ticket.length > 128) return
    const fields = /^v1\.(\d{1,16})\.([0-9a-f]{1,32})\.([A-Za-z0-9_-]{43})$/.exec(ticket)
    if (!fields || Number(fields[1]) <= this.now()) return
    if (!equalSecret(fields[3]!, this.mac(sessionId,ticket.slice(0, ticket.lastIndexOf('.'))))) return
    const seq = BigInt('0x'+fields[2]!)
    const admitted = this.admitted.get(sessionId)
    return admitted && admitted.serial > seq ? undefined : seq
  }
  verify(sessionId:string,ticket:unknown): boolean { return this.valid(sessionId,ticket) !== undefined }
  // Call only after Origin + ready/upgrade authorization. Older tickets must not evict a replacement.
  admit(sessionId:string,ticket:unknown): boolean {
    const serial = this.valid(sessionId,ticket)
    if (serial === undefined) return false
    const now = this.now()
    if (!this.admitted.has(sessionId) && this.admitted.size >= this.limit) {
      for (const [id,x] of this.admitted) if (x.until <= now) this.admitted.delete(id)
      if (this.admitted.size >= this.limit) return false
    }
    this.admitted.set(sessionId,{serial,until:now+maxTtl})
    return true
  }
}
type Outcome<T> = {ok:true; value:T} | {ok:false; error:Error}
type Pending<Client,Result> = {client:Client; timer:ReturnType<typeof setTimeout>; resolve:(value:Result)=>void; reject:(e:Error)=>void}
export class PendingAcks<Client,Result> {
  private pending = new Map<string,Pending<Client,Result>>()
  private capacity: number
  constructor(capacity: number) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new RangeError('Invalid pending command capacity')
    this.capacity = capacity
  }
  get size():number { return this.pending.size }
  request(id:string,client:Client,timeoutMs:number,send:()=>void,timeoutError:()=>Error):Promise<Result> {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647) return Promise.reject(new RangeError('Invalid command timeout'))
    if (this.size >= this.capacity) return Promise.reject(new Error('Too many pending browser commands ('+this.size+'/'+this.capacity+')'))
    if (!id || this.pending.has(id)) return Promise.reject(new Error('Duplicate or missing command ID'))
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{this.settle(id,client,{ok:false,error:timeoutError()})},timeoutMs)
      this.pending.set(id,{client,timer,resolve,reject})
      try { send() } catch(e) { this.settle(id,client,{ok:false,error:e instanceof Error?e:new Error('Command dispatch failed')}) }
    })
  }
  settle(id:string,client:Client,outcome:Outcome<Result>):boolean {
    const item=this.pending.get(id)
    if (!item || item.client !== client) return false
    this.pending.delete(id); clearTimeout(item.timer)
    if (outcome.ok) item.resolve(outcome.value); else item.reject(outcome.error)
    return true
  }
  rejectClient(client:Client,error:Error):number {
    let removed=0
    for (const [id,item] of this.pending) if (item.client === client && this.settle(id,client,{ok:false,error})) removed++
    return removed
  }
  clear(error:Error):void { for (const [id,item] of this.pending) this.settle(id,item.client,{ok:false,error}) }
}
