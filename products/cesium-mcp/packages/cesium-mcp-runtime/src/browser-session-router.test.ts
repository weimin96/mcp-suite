import { describe, expect, it } from 'vitest'

import {
  assertPendingRequestCapacity,
  ownsBrowserSession,
  resolveBrowserTarget,
} from './browser-session-router.js'

describe('pending browser request capacity', () => {
  it('rejects new work once the configured global pending limit is reached', () => {
    expect(() => assertPendingRequestCapacity(3, 4)).not.toThrow()
    expect(() => assertPendingRequestCapacity(4, 4)).toThrow('Too many pending browser commands')
    expect(() => assertPendingRequestCapacity(0, 0)).toThrow('positive safe integer')
  })
})

const OPEN = 1
const CLOSED = 3

describe('resolveBrowserTarget', () => {
  it('routes an explicit session only to that open browser', () => {
    const projectA = { readyState: OPEN }
    const projectB = { readyState: OPEN }
    const clients = new Map([
      ['project-a', projectA],
      ['project-b', projectB],
    ])

    expect(resolveBrowserTarget(clients, 'project-b', 'project-a', OPEN)).toEqual({
      client: projectB,
      sessionId: 'project-b',
    })
  })

  it('fails closed when an explicit session is missing', () => {
    const projectA = { readyState: OPEN }
    const clients = new Map([['project-a', projectA]])

    expect(resolveBrowserTarget(clients, 'missing', 'project-a', OPEN)).toEqual({
      client: null,
      sessionId: 'missing',
    })
  })

  it('fails closed when an explicit session is disconnected', () => {
    const projectA = { readyState: OPEN }
    const projectB = { readyState: CLOSED }
    const clients = new Map([
      ['project-a', projectA],
      ['project-b', projectB],
    ])

    expect(resolveBrowserTarget(clients, 'project-b', 'project-a', OPEN)).toEqual({
      client: null,
      sessionId: 'project-b',
    })
  })

  it('uses the default session, then the first open browser, when no session is explicit', () => {
    const closedDefault = { readyState: CLOSED }
    const projectB = { readyState: OPEN }
    const clients = new Map([
      ['default', closedDefault],
      ['project-b', projectB],
    ])

    expect(resolveBrowserTarget(clients, undefined, 'default', OPEN)).toEqual({
      client: projectB,
      sessionId: 'project-b',
    })
  })
})

describe('browser session ownership', () => {
  it('treats only the latest mapped client as the current session owner', () => {
    const previous = { readyState: OPEN }
    const current = { readyState: OPEN }
    const clients = new Map([['project-a', current]])

    expect(ownsBrowserSession(clients, 'project-a', current)).toBe(true)
    expect(ownsBrowserSession(clients, 'project-a', previous)).toBe(false)
  })
})
