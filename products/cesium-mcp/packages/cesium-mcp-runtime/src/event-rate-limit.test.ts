import { describe, expect, it } from 'vitest'

import { FixedWindowRateLimiter } from './event-rate-limit.js'

describe('FixedWindowRateLimiter', () => {
  it('allows a bounded burst and resets in the next window', () => {
    let now = 1_000
    const limiter = new FixedWindowRateLimiter({
      maxEvents: 3,
      windowMs: 1_000,
      now: () => now,
    })

    expect(limiter.allow()).toBe(true)
    expect(limiter.allow()).toBe(true)
    expect(limiter.allow()).toBe(true)
    expect(limiter.allow()).toBe(false)

    now = 2_000
    expect(limiter.allow()).toBe(true)
  })

  it('rejects invalid limits', () => {
    expect(() => new FixedWindowRateLimiter({ maxEvents: 0, windowMs: 1_000 })).toThrow()
    expect(() => new FixedWindowRateLimiter({ maxEvents: 1, windowMs: 0 })).toThrow()
  })
})
