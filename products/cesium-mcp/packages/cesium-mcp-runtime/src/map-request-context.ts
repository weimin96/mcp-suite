import { isValidMapSessionId } from './map-session-id.js'

export const CESIUM_SESSION_HEADER = 'X-Cesium-Session-Id'

export interface MapRequestContext {
  sessionId: string
  threadId?: string
  bound: boolean
  source: 'header' | 'query'
}

export interface MapRequestContextResult {
  context?: MapRequestContext
  error?: string
}

/**
 * Resolve the application-level browser session carried by one MCP request.
 *
 * A header binding is authoritative because DeerFlow injects it from the
 * current thread runtime. The legacy `?session=` query remains an overridable
 * default for existing clients that do not use bound sessions.
 */
export function resolveMapRequestContext(
  requestUrl: string,
  boundSessionHeader: string | undefined,
): MapRequestContextResult {
  const request = new URL(requestUrl, 'http://localhost')
  const querySession = request.searchParams.get('session') ?? undefined

  if (querySession !== undefined && !isValidMapSessionId(querySession)) {
    return { error: 'Invalid browser session query' }
  }

  if (boundSessionHeader !== undefined) {
    if (!isValidMapSessionId(boundSessionHeader)) {
      return { error: `Invalid ${CESIUM_SESSION_HEADER} header` }
    }
    if (querySession !== undefined && querySession !== boundSessionHeader) {
      return {
        error: `Conflicting browser sessions: ${CESIUM_SESSION_HEADER}=${boundSessionHeader} but ?session=${querySession}`,
      }
    }
    return {
      context: {
        sessionId: boundSessionHeader,
        threadId: boundSessionHeader,
        bound: true,
        source: 'header',
      },
    }
  }

  if (querySession !== undefined) {
    return {
      context: {
        sessionId: querySession,
        bound: false,
        source: 'query',
      },
    }
  }

  return {}
}
