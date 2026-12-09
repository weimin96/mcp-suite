import { AsyncLocalStorage } from 'node:async_hooks'
import type { IncomingMessage } from 'node:http'
import { authorizeControlKey, ControlError, isControlKey, scopedSessionId, ViewerTickets } from '@mcp-suite/map-connection/server'
import { requestCredential, type NetworkPolicy } from './network-policy.js'
import { resolveMapRequestContext, type MapRequestContext } from './map-request-context.js'

// Only the trusted Node ingress may establish this binding, never SDK request headers.
export const controlContext = new AsyncLocalStorage<MapRequestContext>()
export const controlViewerTickets = new ViewerTickets()

export async function bindControlRequest(req: IncomingMessage, policy: NetworkPolicy, relay: boolean): Promise<MapRequestContext> {
  const key = requestCredential(req)
  if (!key || !isControlKey(key) || !policy.control || relay) throw new ControlError(503, 'Control authorization unavailable on this runtime')
  const header = req.headers['x-cesium-session-id']
  const url = new URL(req.url ?? '/', 'http://localhost')
  if (Array.isArray(header) || url.searchParams.getAll('session').length > 1) throw new ControlError(400, 'Ambiguous session')
  const external = resolveMapRequestContext(url.href, header)
  if (external.error || !external.context) throw new ControlError(400, 'An explicit, consistent browser session is required')
  const { spaceId } = await authorizeControlKey(policy.control, 'cesium', key)
  const sessionId = scopedSessionId('cesium', spaceId, external.context.sessionId)
  return { sessionId, threadId: sessionId, bound: true, source: 'header' }
}
