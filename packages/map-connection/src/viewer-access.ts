import { ControlError, ViewerTickets } from './mcp-map-connection.js'

export interface ViewerGrant { readonly spaceId: string; readonly keyId?: string }
type Inspect = (keyId: string, spaceId: string) => Promise<boolean>
type Entry = { grant: ViewerGrant; until: number }
type Group = { grant: ViewerGrant; users: Set<() => void>; verified: number; next: number }
const groupId = (grant: ViewerGrant) => JSON.stringify([grant.spaceId, grant.keyId])

/** Short-lived admission ticket, separate from the lifetime of a live authorized
 * connection. Keep grant references, never the originating API key. Old authorities
 * returning only spaceId can grant at most the remaining signed ticket lifetime. */
export class ManagedViewerAccess {
  private readonly tickets = new ViewerTickets()
  private readonly issued = new Map<string, Entry>()
  private readonly active = new Map<string, Group>()
  private readonly checking = new Map<string, Promise<boolean>>()
  private readonly tick: ReturnType<typeof setInterval>
  private count = 0
  private closed = false
  private readonly ttl: number
  private readonly interval: number
  private readonly maxAge: number
  constructor(private readonly inspect: Inspect,
    opts: { ticketTtlMs?: number; recheckMs?: number; maxUnverifiedMs?: number } = {}) {
    this.ttl = opts.ticketTtlMs ?? 300000
    this.interval = opts.recheckMs ?? 10000
    this.maxAge = opts.maxUnverifiedMs ?? 30000
    this.tick = setInterval(() => this.sweep(), Math.min(1000, this.interval))
    this.tick.unref()
  }
  issue(session: string, grant: ViewerGrant): string {
    if (this.closed || this.issued.size >= 8192) throw new ControlError(503, 'Viewer ticket capacity unavailable')
    const until = Date.now() + this.ttl
    const ticket = this.tickets.issue(session, this.ttl)
    this.issued.set(ticket, { grant: {spaceId:grant.spaceId, keyId:grant.keyId}, until })
    return ticket
  }
  private get(session: string, ticket: unknown): Entry | undefined {
    if (this.closed || typeof ticket !== 'string' || !this.tickets.verify(session, ticket)) return
    const entry = this.issued.get(ticket)
    if (entry && entry.until > Date.now()) return entry
  }
  /** No success cache on admission or Viewer HTTP: only simultaneous checks coalesce. */
  async allows(session: string, ticket: unknown): Promise<boolean> {
    const entry = this.get(session,ticket)
    if (!entry) return false
    if (entry.grant.keyId && !await this.check(entry.grant)) return false
    return Boolean(this.get(session,ticket))
  }
  /** The grant bound to a valid ticket, for product-owned read/write endpoints that
   * must attribute work to the same Space as the Viewer. Never expose this through a public API. */
  grant(session: string, ticket: unknown): ViewerGrant | undefined {
    const entry = this.get(session, ticket)
    if (!entry) return undefined
    return entry.grant.keyId === undefined
      ? { spaceId: entry.grant.spaceId }
      : { spaceId: entry.grant.spaceId, keyId: entry.grant.keyId }
  }

  /** Monotonic replacement check at ready/upgrade, after allows(). */
  admit(session: string, ticket: unknown): boolean {
    return Boolean(this.get(session,ticket)) && this.tickets.admit(session,ticket)
  }
  /** Attach immediately following an authorized upgrade, including unready sockets. */
  watch(session: string, ticket: unknown, close: () => void): () => void {
    const entry = this.get(session,ticket)
    if (!entry || this.count >= 8192) { close(); return () => {} }
    const id = entry.grant.keyId ? groupId(entry.grant) : String(ticket)
    const now = Date.now()
    let group = this.active.get(id)
    if (!group) {
      group = { grant:entry.grant, users:new Set(), verified:now, next:entry.grant.keyId ? now+this.interval : entry.until }
      this.active.set(id,group)
    }
    const g = group
    const remove = () => {
      if (g.users.delete(stop)) this.count--
      if (!g.users.size && this.active.get(id)===g) this.active.delete(id)
    }
    const stop = () => { remove(); close() }
    g.users.add(stop); this.count++
    return remove
  }
  private check(grant: ViewerGrant): Promise<boolean> {
    const id = groupId(grant)
    const running = this.checking.get(id)
    if (running) return running
    if (this.checking.size >= 64 || this.closed) return Promise.reject(new ControlError(503, 'Viewer authorization temporarily unavailable'))
    const check = Promise.resolve().then(() => this.inspect(grant.keyId!, grant.spaceId)).then(ok => {
      const group = this.active.get(id)
      if (group) {
        if (!ok) for (const stop of group.users) stop()
        else { group.verified = Date.now(); group.next = group.verified + this.interval }
      }
      return ok
    }).finally(() => { this.checking.delete(id) })
    this.checking.set(id,check)
    return check
  }
  private sweep(): void {
    const now = Date.now()
    for (const [ticket,entry] of this.issued) if (entry.until <= now) this.issued.delete(ticket)
    for (const group of this.active.values()) {
      if (group.next > now) continue
      if (!group.grant.keyId || now - group.verified >= this.maxAge) {
        for (const stop of group.users) stop()
      } else {
        group.next = Math.min(now + this.interval, group.verified + this.maxAge)
        void this.check(group.grant).catch(() => { /* last known grant expires at maxAge */ })
      }
    }
  }
  close(): void {
    this.closed = true
    clearInterval(this.tick)
    for (const group of this.active.values()) for (const stop of group.users) stop()
    this.issued.clear()
  }
}
