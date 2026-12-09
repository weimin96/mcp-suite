import { describe, expect, it } from 'vitest'

import { RuntimeMetrics } from './runtime-metrics.js'

describe('RuntimeMetrics', () => {
  it('tracks browser events and command latency without high-cardinality labels', () => {
    const metrics = new RuntimeMetrics()
    metrics.recordBrowserEvent('accepted')
    metrics.recordBrowserEvent('rejected')
    metrics.recordBrowserEvent('rateLimited')
    metrics.recordCommand(12, true)
    metrics.recordCommand(28, false)

    expect(metrics.snapshot({
      sessions: { known: 3, connected: 1 },
      assets: { count: 4, sessions: 2, bytes: 99 },
    })).toEqual({
      sessions: { known: 3, connected: 1 },
      assets: { count: 4, sessions: 2, bytes: 99 },
      browserEvents: { accepted: 1, rejected: 1, rateLimited: 1 },
      commands: {
        total: 2,
        succeeded: 1,
        failed: 1,
        averageLatencyMs: 20,
        maxLatencyMs: 28,
      },
    })
  })
})
