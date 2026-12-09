import type { MapSessionRestorePayload } from './map-session-recovery.js'

export interface BrowserRestoreConvergenceResult {
  attempts: number
  revision: number | undefined
}

/**
 * A snapshot can change while the browser is loading resources. Do not declare
 * readiness until the last confirmed restore matches the latest durable intent.
 * A full replay is safe: the Viewer reuses already present layer IDs and notes.
 */
export async function convergeSessionRestoration(
  readPayload: () => MapSessionRestorePayload | undefined,
  restore: (payload: MapSessionRestorePayload) => Promise<void>,
  maxAttempts = 4,
): Promise<BrowserRestoreConvergenceResult> {
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) {
    throw new Error('maxAttempts must be a positive safe integer')
  }
  const initial = readPayload()
  if (!initial) return { attempts: 0, revision: undefined }
  let candidate = initial
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    await restore(candidate)
    const latest = readPayload()
    if (!latest) {
      throw new Error('Map session disappeared while browser state was restoring')
    }
    // Comparing the complete restorable payload is essential: some legacy
    // layer/view mutations do not advance MapSession.revision.
    if (JSON.stringify(latest) === JSON.stringify(candidate)) {
      return { attempts: attempt, revision: candidate.revision }
    }
    candidate = latest
  }
  throw new Error(`Map session changed during browser restoration (${maxAttempts} attempts); reconnect to retry`)
}
