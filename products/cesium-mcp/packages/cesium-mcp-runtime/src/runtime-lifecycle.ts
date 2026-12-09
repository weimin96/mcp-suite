import type { MapSessionManager } from './map-session.js'
import type { RuntimeSessionServices } from './runtime-session-services.js'

type RuntimeSignal = 'SIGTERM' | 'SIGINT'

interface SignalEmitter {
  once(event: RuntimeSignal, listener: () => void): unknown
  removeListener(event: RuntimeSignal, listener: () => void): unknown
}

export interface RuntimeLifecycleOptions {
  cleanupIntervalMs: number
  signals?: SignalEmitter | false
  onCleanup?: (count: number) => void
  onCleanupError?: (error: unknown) => void
  onSignalStopped?: (signal: RuntimeSignal, error?: unknown) => void
}

/** Owns the cleanup timer and process-signal handlers for one Runtime instance. */
export class RuntimeLifecycle {
  private started = false
  private cleanupTimer?: NodeJS.Timeout
  private stopPromise?: Promise<void>
  private readonly signals: SignalEmitter | false
  private readonly sigtermHandler = () => this.signalStop('SIGTERM')
  private readonly sigintHandler = () => this.signalStop('SIGINT')

  constructor(
    private readonly sessions: Pick<MapSessionManager, 'cleanupExpired'>,
    private readonly storage: Pick<RuntimeSessionServices, 'flushAndClose'>,
    private readonly options: RuntimeLifecycleOptions,
  ) {
    if (!Number.isSafeInteger(options.cleanupIntervalMs) || options.cleanupIntervalMs < 1) {
      throw new Error('cleanupIntervalMs must be a positive safe integer')
    }
    this.signals = options.signals ?? process
  }

  start(): void {
    if (this.started || this.stopPromise) return
    this.started = true
    this.cleanupTimer = setInterval(() => {
      try {
        const removed = this.sessions.cleanupExpired()
        if (removed > 0) this.options.onCleanup?.(removed)
      } catch (error) {
        this.options.onCleanupError?.(error)
      }
    }, this.options.cleanupIntervalMs)
    this.cleanupTimer.unref()
    if (this.signals) this.signals.once('SIGTERM', this.sigtermHandler)
    if (this.signals) this.signals.once('SIGINT', this.sigintHandler)
  }

  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise
    this.started = false
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer)
      this.cleanupTimer = undefined
    }
    if (this.signals) this.signals.removeListener('SIGTERM', this.sigtermHandler)
    if (this.signals) this.signals.removeListener('SIGINT', this.sigintHandler)
    this.stopPromise = this.storage.flushAndClose()
    return this.stopPromise
  }

  private signalStop(signal: RuntimeSignal): void {
    void this.stop().then(
      () => this.options.onSignalStopped?.(signal),
      error => this.options.onSignalStopped?.(signal, error),
    )
  }
}
