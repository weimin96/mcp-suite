import type { MapSessionState } from './map-session.js'

type Write = { kind: 'save'; state: MapSessionState } | { kind: 'delete' }

/** Single writer: a failed operation cannot overtake a newer intent. */
export class SessionWriteQueue {
  private readonly pending = new Map<string, Write>()
  private timer?: NodeJS.Timeout
  private active?: Promise<void>
  private readonly debounceMs: number
  private readonly retryMs: number

  constructor(
    private readonly write: (id: string, operation: Write) => Promise<void>,
    options: { debounceMs?: number; retryMs?: number } = {},
  ) {
    this.debounceMs = options.debounceMs ?? 25
    this.retryMs = options.retryMs ?? 5_000
    if (!Number.isFinite(this.debounceMs) || this.debounceMs < 0) {
      throw new Error('debounceMs must be non-negative')
    }
    if (!Number.isFinite(this.retryMs) || this.retryMs < 1) {
      throw new Error('retryMs must be positive')
    }
  }

  save(state: MapSessionState): void {
    this.pending.set(state.sessionId, { kind: 'save', state: structuredClone({ ...state, connected: false }) })
    this.schedule()
  }

  delete(id: string): void {
    this.pending.set(id, { kind: 'delete' })
    this.schedule()
  }

  /** Startup hydration supersedes pending legacy snapshots. */
  discard(id: string): void {
    this.pending.delete(id)
  }

  flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    if (this.active) return this.active
    this.active = Promise.resolve().then(() => this.drain())
    return this.active
  }

  private async drain(): Promise<void> {
    try {
      while (this.pending.size) {
        const [id, operation] = this.pending.entries().next().value!
        this.pending.delete(id)
        try {
          await this.write(id, operation)
        } catch (error) {
          if (!this.pending.has(id)) this.pending.set(id, operation)
          throw error
        }
      }
    } finally {
      // Clear the active promise in the same turn that finds the queue empty.
      // A later save can then start its own flush rather than join an old one.
      this.active = undefined
      this.schedule(this.retryMs)
    }
  }

  private schedule(delay = this.debounceMs): void {
    if (this.timer || this.active || !this.pending.size) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.flush().catch(error => {
        console.error('[map-session] persistence flush failed:', error)
      })
    }, delay)
    this.timer.unref()
  }
}
