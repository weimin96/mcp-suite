import { describe, expect, it } from 'vitest'

import {
  CESIUM_SESSION_HEADER,
  resolveMapRequestContext,
} from './map-request-context.js'

describe('resolveMapRequestContext', () => {
  it('binds a trusted header to one DeerFlow thread session', () => {
    expect(resolveMapRequestContext(
      'http://localhost/mcp',
      'thread-a',
    )).toEqual({
      context: {
        sessionId: 'thread-a',
        threadId: 'thread-a',
        bound: true,
        source: 'header',
      },
    })
  })

  it('keeps the legacy query session as an overridable request default', () => {
    expect(resolveMapRequestContext(
      'http://localhost/mcp?session=viewer-a',
      undefined,
    )).toEqual({
      context: {
        sessionId: 'viewer-a',
        bound: false,
        source: 'query',
      },
    })
  })

  it('accepts matching header and query values but keeps the header binding', () => {
    expect(resolveMapRequestContext(
      'http://localhost/mcp?session=thread-a',
      'thread-a',
    )).toEqual({
      context: {
        sessionId: 'thread-a',
        threadId: 'thread-a',
        bound: true,
        source: 'header',
      },
    })
  })

  it('rejects conflicting header and query sessions', () => {
    expect(resolveMapRequestContext(
      'http://localhost/mcp?session=viewer-b',
      'thread-a',
    )).toEqual({
      error: `Conflicting browser sessions: ${CESIUM_SESSION_HEADER}=thread-a but ?session=viewer-b`,
    })
  })

  it.each(['', ' thread-a', 'thread-a ', 'line\nbreak'])('rejects an invalid bound session header: %j', value => {
    expect(resolveMapRequestContext('http://localhost/mcp', value)).toEqual({
      error: `Invalid ${CESIUM_SESSION_HEADER} header`,
    })
  })

  it.each(['', ' thread-a', 'thread-a ', 'line break', 'x'.repeat(257)])(
    'rejects an invalid legacy query session: %j',
    value => {
      expect(resolveMapRequestContext(
        `http://localhost/mcp?session=${encodeURIComponent(value)}`,
        undefined,
      )).toEqual({ error: 'Invalid browser session query' })
    },
  )

  it('returns no context when neither routing carrier is present', () => {
    expect(resolveMapRequestContext('http://localhost/mcp', undefined)).toEqual({})
  })
})
