export const DEFAULT_BROWSER_EVENT_RATE_LIMIT = 120
export const DEFAULT_BROWSER_EVENT_RATE_WINDOW_MS = 1_000

export interface FixedWindowRateLimiterOptions {
  maxEvents: number
  windowMs: number
  now?: () => number
}

/** Per-connection limiter; no session-key map means attacker-controlled IDs cannot grow it. */
export class FixedWindowRateLimiter {
  private readonly maxEvents: number
  private readonly windowMs: number
  private readonly now: () => number
  private windowStartedAt: number
  private eventCount = 0

  constructor(options: FixedWindowRateLimiterOptions) {
    if (!Number.isInteger(options.maxEvents) || options.maxEvents < 1) {
      throw new Error('maxEvents must be a positive integer')
    }
    if (!Number.isFinite(options.windowMs) || options.windowMs < 1) {
      throw new Error('windowMs must be a positive number')
    }
    this.maxEvents = options.maxEvents
    this.windowMs = options.windowMs
    this.now = options.now ?? Date.now
    this.windowStartedAt = this.now()
  }

  allow(): boolean {
    const now = this.now()
    if (now - this.windowStartedAt >= this.windowMs) {
      this.windowStartedAt = now
      this.eventCount = 0
    }
    if (this.eventCount >= this.maxEvents) return false
    this.eventCount++
    return true
  }
}
