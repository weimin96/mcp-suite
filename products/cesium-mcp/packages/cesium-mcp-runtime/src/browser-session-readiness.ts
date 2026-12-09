/** Readiness belongs to a single socket generation, not merely a session ID. */
export type BrowserPhase = 'restoring' | 'ready' | 'failed'

interface Waiting {
  resolve: () => void
  reject: (error: Error) => void
}

interface Connection<Client> {
  client: Client
  phase: BrowserPhase
  error?: Error
  waiters: Set<Waiting>
}

export class BrowserSessionReadiness<Client> {
  private readonly connections = new Map<string, Connection<Client>>()

  connect(sessionId: string, client: Client): void {
    this.disconnect(sessionId)
    this.connections.set(sessionId, {
      client,
      phase: 'restoring',
      waiters: new Set(),
    })
  }

  phase(sessionId: string, client?: Client): BrowserPhase | undefined {
    const entry = this.connections.get(sessionId)
    return entry && (client === undefined || entry.client === client)
      ? entry.phase
      : undefined
  }

  restored(sessionId: string, client: Client): void {
    const entry = this.current(sessionId, client)
    if (!entry || entry.phase !== 'restoring') return
    entry.phase = 'ready'
    for (const waiter of entry.waiters) waiter.resolve()
    entry.waiters.clear()
  }

  failed(sessionId: string, client: Client, error: Error): void {
    const entry = this.current(sessionId, client)
    if (!entry || entry.phase !== 'restoring') return
    entry.phase = 'failed'
    entry.error = error
    for (const waiter of entry.waiters) waiter.reject(error)
    entry.waiters.clear()
  }

  disconnect(sessionId: string, client?: Client): void {
    const entry = this.connections.get(sessionId)
    if (!entry || (client !== undefined && entry.client !== client)) return
    this.connections.delete(sessionId)
    for (const waiter of entry.waiters) {
      waiter.reject(new Error(`Browser session disconnected or replaced: ${sessionId}`))
    }
    entry.waiters.clear()
  }

  waitUntilReady(sessionId: string, client: Client, timeoutMs: number): Promise<void> {
    const entry = this.current(sessionId, client)
    if (!entry) return Promise.reject(new Error(`Browser session disconnected or replaced: ${sessionId}`))
    if (entry.phase === 'ready') return Promise.resolve()
    if (entry.phase === 'failed') return Promise.reject(entry.error!)

    return new Promise<void>((resolve, reject) => {
      const waiter: Waiting = {
        resolve: () => { clearTimeout(timer); resolve() },
        reject: error => { clearTimeout(timer); reject(error) },
      }
      const timer = setTimeout(() => {
        entry.waiters.delete(waiter)
        reject(new Error(`Browser session restoration timed out: ${sessionId}`))
      }, timeoutMs)
      entry.waiters.add(waiter)
    })
  }

  private current(sessionId: string, client: Client): Connection<Client> | undefined {
    const entry = this.connections.get(sessionId)
    return entry?.client === client ? entry : undefined
  }
}
