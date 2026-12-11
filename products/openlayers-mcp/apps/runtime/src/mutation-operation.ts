import { createHash } from 'node:crypto'
import { MAP_BATCH_TOOL, type MapToolName } from '@openlayers-mcp/contracts'

export { mapOperationIdPattern as operationIdPattern } from '@openlayers-mcp/contracts'

export function canonical(value: unknown): string {
  // JSON object member order is immaterial. Preserve array order.
  return JSON.stringify(value, (_key, v: unknown) => v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(key => [key, (v as Record<string, unknown>)[key]])) : v)
}

export function sha(text: string) { return createHash('sha256').update(text).digest('hex') }

export function bindMutationOperation(operationId: string, expectedMapRevision: number, action: MapToolName | typeof MAP_BATCH_TOOL, params: Record<string, unknown>) {
  const fingerprint = sha(canonical({ action, expectedMapRevision, params }))
  return { operationId, expectedMapRevision, action, fingerprint }
}

export type MutationOperation = ReturnType<typeof bindMutationOperation>
