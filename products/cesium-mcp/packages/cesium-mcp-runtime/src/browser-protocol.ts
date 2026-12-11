import { z } from 'zod'

import type { BrowserResponse } from './browser-session-router.js'

export const MAX_BROWSER_EVENT_BYTES = 64 * 1024

export const BROWSER_SESSION_EVENT_TYPES = [
  'selection.changed',
  'selection.cleared',
  'note.submitted',
  'note.deleted',
  'asset.uploaded',
  'view.changed',
  'layer.added',
  'layer.styleChanged',
  'layer.visibilityChanged',
  'layer.removed',
  'layer.orderChanged',
  'layers.cleared',
  'export.created',
] as const

export type BrowserSessionEventType = typeof BROWSER_SESSION_EVENT_TYPES[number]

export interface BrowserSessionEvent {
  eventId: string
  type: BrowserSessionEventType
  payload: Record<string, unknown>
}

export interface BrowserEventAck {
  accepted: true
  eventId: string
  duplicate: boolean
}

export type ParsedBrowserMessage =
  | { kind: 'response'; message: BrowserResponse }
  | { kind: 'catalog'; requestId: string }
  | { kind: 'event'; requestId: string; event: BrowserSessionEvent }
  | { kind: 'invalid'; requestId?: string; error: string }

const eventSchema = z.object({
  eventId: z.string().min(1).max(128).regex(/^[A-Za-z0-9._:-]+$/),
  type: z.enum(BROWSER_SESSION_EVENT_TYPES),
  payload: z.record(z.string(), z.unknown()),
})

function requestIdOf(message: unknown): string | undefined {
  if (typeof message !== 'object' || message === null) return undefined
  const id = (message as { id?: unknown }).id
  return typeof id === 'string' && id.length > 0 ? id : undefined
}

export function parseBrowserMessage(raw: string): ParsedBrowserMessage {
  let message: unknown
  try {
    message = JSON.parse(raw)
  } catch {
    return { kind: 'invalid', error: 'Invalid browser JSON message' }
  }

  if (typeof message !== 'object' || message === null || Array.isArray(message)) {
    return { kind: 'invalid', error: 'Invalid browser JSON message' }
  }

  const requestId = requestIdOf(message)
  const method = (message as { method?: unknown }).method
  if (method === undefined) {
    return { kind: 'response', message: message as BrowserResponse }
  }
  if (typeof method !== 'string') {
    return { kind: 'invalid', requestId, error: 'Invalid browser method' }
  }
  if (method === 'session.defaultLayers') {
    // No product/session/path override. The server selects Cesium and this socket's grant.
    if (!requestId || requestId.length > 128 || Object.keys(message).some(k => !['jsonrpc', 'method', 'id'].includes(k)) || raw.length > 512)
      return { kind: 'invalid', requestId, error: 'Invalid default layers request' }
    return { kind: 'catalog', requestId }
  }
  if (method !== 'session.event') {
    return {
      kind: 'invalid',
      requestId,
      error: `Unsupported browser method: ${method}`,
    }
  }
  if (!requestId) {
    return { kind: 'invalid', error: 'session.event requires a request id' }
  }
  if (Buffer.byteLength(raw, 'utf8') > MAX_BROWSER_EVENT_BYTES) {
    return {
      kind: 'invalid',
      requestId,
      error: `session.event exceeds ${MAX_BROWSER_EVENT_BYTES} bytes`,
    }
  }

  const params = eventSchema.safeParse((message as { params?: unknown }).params)
  if (!params.success) {
    const detail = params.error.issues
      .map(issue => `${issue.path.join('.') || 'params'} ${issue.message}`)
      .join('; ')
    return {
      kind: 'invalid',
      requestId,
      error: `Invalid session.event: ${detail}`,
    }
  }

  return {
    kind: 'event',
    requestId,
    event: params.data,
  }
}
