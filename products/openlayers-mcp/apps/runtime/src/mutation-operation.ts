import { createHash } from 'node:crypto'
import type { MapToolName } from '@openlayers-mcp/contracts'

export const operationIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/

export function canonical(value: unknown): string {
  // JSON object member order is immaterial. Preserve array order.
  return JSON.stringify(value, (_key, v: unknown) => v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(key => [key, (v as Record<string, unknown>)[key]])) : v)
}

export function sha(text: string) { return createHash('sha256').update(text).digest('hex') }

export function bindMutationOperation(operationId: string, expectedMapRevision: number, action: MapToolName, params: Record<string, unknown>) {
  const fingerprint = sha(canonical({ action, expectedMapRevision, params }))
  return { operationId, expectedMapRevision, action, fingerprint }
}

export type MutationOperation = ReturnType<typeof bindMutationOperation>
