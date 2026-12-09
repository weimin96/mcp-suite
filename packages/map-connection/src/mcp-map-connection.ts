import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

export { VIEWER_REPLACED_CLOSE_CODE, shouldReconnectViewer } from './map-connection-policy.js'
export { ControlError, readControlConfig, isAdapterAuthorized, isControlKey, authorizeControlKey } from '@mcp-suite/control-client'
export type { ControlConfig } from '@mcp-suite/control-client'
import { ControlError } from '@mcp-suite/control-client'
import type { MapProduct } from '@mcp-suite/control-contracts'
export type { MapProduct } from '@mcp-suite/control-contracts'
const UUID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i
const productOk = (p: string) => p === 'cesium' || p === 'openlayers'
export const isControlSessionId = (id: unknown): boolean => typeof id === 'string' && /^ctl-[0-9a-f]{40}$/.test(id)
function equalSecret(a: string, b: string): boolean {
  return timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest())
}
export function scopedSessionId(product: MapProduct, spaceId: string, externalSession: string): string {
  if (!productOk(product) || typeof spaceId !== 'string' || !UUID.test(spaceId)) throw new ControlError(503, 'Invalid authorized space')
  if (typeof externalSession !== 'string' || !/^[A-Za-z0-9._:-]{1,256}$/.test(externalSession))
    throw new ControlError(400, 'Explicit valid session ID required')
  return 'ctl-' + createHash('sha256').update(JSON.stringify([product, spaceId.toLowerCase(), externalSession])).digest('hex').slice(0,40)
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
