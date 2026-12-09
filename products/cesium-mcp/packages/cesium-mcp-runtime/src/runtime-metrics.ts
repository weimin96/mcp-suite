export interface RuntimeGaugeSnapshot {
  sessions: { known: number; connected: number }
  assets: { count: number; sessions: number; bytes: number }
}

export class RuntimeMetrics {
  private browserEventsAccepted = 0
  private browserEventsRejected = 0
  private browserEventsRateLimited = 0
  private commandsTotal = 0
  private commandsSucceeded = 0
  private commandsFailed = 0
  private commandLatencyTotalMs = 0
  private commandLatencyMaxMs = 0

  recordBrowserEvent(result: 'accepted' | 'rejected' | 'rateLimited'): void {
    if (result === 'accepted') this.browserEventsAccepted++
    else if (result === 'rejected') this.browserEventsRejected++
    else this.browserEventsRateLimited++
  }

  recordCommand(latencyMs: number, succeeded: boolean): void {
    const latency = Number.isFinite(latencyMs) ? Math.max(0, latencyMs) : 0
    this.commandsTotal++
    if (succeeded) this.commandsSucceeded++
    else this.commandsFailed++
    this.commandLatencyTotalMs += latency
    this.commandLatencyMaxMs = Math.max(this.commandLatencyMaxMs, latency)
  }

  snapshot(gauges: RuntimeGaugeSnapshot) {
    return {
      sessions: { ...gauges.sessions },
      assets: { ...gauges.assets },
      browserEvents: {
        accepted: this.browserEventsAccepted,
        rejected: this.browserEventsRejected,
        rateLimited: this.browserEventsRateLimited,
      },
      commands: {
        total: this.commandsTotal,
        succeeded: this.commandsSucceeded,
        failed: this.commandsFailed,
        averageLatencyMs: this.commandsTotal > 0
          ? this.commandLatencyTotalMs / this.commandsTotal
          : 0,
        maxLatencyMs: this.commandLatencyMaxMs,
      },
    }
  }
}
