import { describe, expect, it } from 'vitest'

import {
  MAX_BROWSER_EVENT_BYTES,
  parseBrowserMessage,
} from './browser-protocol.js'

describe('parseBrowserMessage', () => {
  it('keeps browser command responses compatible', () => {
    expect(parseBrowserMessage(JSON.stringify({
      id: 'req_1',
      result: { success: true },
    }))).toEqual({
      kind: 'response',
      message: {
        id: 'req_1',
        result: { success: true },
      },
    })
  })

  it('parses a browser-originated session event', () => {
    expect(parseBrowserMessage(JSON.stringify({
      jsonrpc: '2.0',
      id: 'browser_1',
      method: 'session.event',
      params: {
        eventId: 'event_1',
        type: 'selection.changed',
        payload: { kind: 'polygon' },
      },
    }))).toEqual({
      kind: 'event',
      requestId: 'browser_1',
      event: {
        eventId: 'event_1',
        type: 'selection.changed',
        payload: { kind: 'polygon' },
      },
    })
  })

  it('accepts note deletion events', () => {
    expect(parseBrowserMessage(JSON.stringify({
      jsonrpc: '2.0',
      id: 'browser_note_delete',
      method: 'session.event',
      params: {
        eventId: 'note-delete-1',
        type: 'note.deleted',
        payload: { noteId: 'note-1' },
      },
    }))).toMatchObject({
      kind: 'event',
      event: {
        type: 'note.deleted',
        payload: { noteId: 'note-1' },
      },
    })
  })

  it('returns an actionable error for an unsupported browser request', () => {
    expect(parseBrowserMessage(JSON.stringify({
      jsonrpc: '2.0',
      id: 'browser_2',
      method: 'unknown.method',
      params: {},
    }))).toEqual({
      kind: 'invalid',
      requestId: 'browser_2',
      error: 'Unsupported browser method: unknown.method',
    })
  })

  it('rejects invalid event payloads with the original request id', () => {
    const parsed = parseBrowserMessage(JSON.stringify({
      jsonrpc: '2.0',
      id: 'browser_3',
      method: 'session.event',
      params: {
        eventId: '',
        type: 'selection.changed',
        payload: 'not-an-object',
      },
    }))

    expect(parsed.kind).toBe('invalid')
    if (parsed.kind === 'invalid') {
      expect(parsed.requestId).toBe('browser_3')
      expect(parsed.error).toContain('Invalid session.event')
    }
  })

  it('rejects oversized browser events without affecting command-response limits', () => {
    const parsed = parseBrowserMessage(JSON.stringify({
      jsonrpc: '2.0',
      id: 'browser_4',
      method: 'session.event',
      params: {
        eventId: 'event_big',
        type: 'note.submitted',
        payload: { text: 'x'.repeat(MAX_BROWSER_EVENT_BYTES) },
      },
    }))

    expect(parsed).toEqual({
      kind: 'invalid',
      requestId: 'browser_4',
      error: `session.event exceeds ${MAX_BROWSER_EVENT_BYTES} bytes`,
    })
  })

  it('reports malformed JSON without inventing a request id', () => {
    expect(parseBrowserMessage('{')).toEqual({
      kind: 'invalid',
      error: 'Invalid browser JSON message',
    })
  })
})
