import { isControlSessionId } from '@mcp-suite/map-connection/server'

export interface BrowserClientLike {
  readyState: number
}

export interface BrowserTarget<Client> {
  client: Client | null
  sessionId: string | undefined
}

export interface BrowserResponse {
  id?: string
  result?: unknown
  error?: { message?: string } | unknown
}

export function assertPendingRequestCapacity(current: number, limit: number): void {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new Error('Pending browser request limit must be a positive safe integer')
  }
  if (current >= limit) {
    throw new Error(`Too many pending browser commands (${current}/${limit})`)
  }
}

export function ownsBrowserSession<Client>(
  clients: ReadonlyMap<string, Client>,
  sessionId: string,
  client: Client,
): boolean {
  return clients.get(sessionId) === client
}

export function resolveBrowserTarget<Client extends BrowserClientLike>(
  clients: ReadonlyMap<string, Client>,
  requestedSessionId: string | undefined,
  defaultSessionId: string,
  openReadyState: number,
): BrowserTarget<Client> {
  if (requestedSessionId) {
    const requested = clients.get(requestedSessionId)
    return {
      client: requested?.readyState === openReadyState ? requested : null,
      sessionId: requestedSessionId,
    }
  }

  const preferred = clients.get(defaultSessionId)
  if (!isControlSessionId(defaultSessionId) && preferred?.readyState === openReadyState) {
    return { client: preferred, sessionId: defaultSessionId }
  }

  for (const [sessionId, client] of clients) {
    if (!isControlSessionId(sessionId) && client.readyState === openReadyState) return { client, sessionId }
  }

  return { client: null, sessionId: undefined }
}
