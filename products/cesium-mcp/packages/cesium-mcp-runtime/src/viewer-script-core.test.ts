import { describe, expect, it } from 'vitest'

import { VIEWER_CORE_SCRIPT, VIEWER_TOOL_PANEL_POSITION_SCRIPT } from './viewer-script-core.js'

interface MockClassList {
  add(name: string): void
  remove(name: string): void
  toggle(name: string, force?: boolean): void
  contains(name: string): boolean
}

interface MockToolDrawer {
  classList: MockClassList
  offsetWidth: number
  style: Record<string, string>
}

function fixture(options: {
  innerWidth?: number
  drawerWidth?: number
  triggerLeft?: number
} = {}) {
  const classes = new Set<string>()
  const toolDrawer: MockToolDrawer = {
    classList: {
      add: name => { classes.add(name) },
      remove: name => { classes.delete(name) },
      toggle: (name, force) => {
        if (force === undefined ? !classes.has(name) : force) classes.add(name)
        else classes.delete(name)
      },
      contains: name => classes.has(name),
    },
    offsetWidth: options.drawerWidth ?? 300,
    style: {},
  }
  const trigger = { getBoundingClientRect: () => ({ left: options.triggerLeft ?? 600 }) }
  const listeners = new Map<string, Array<() => void>>()
  const windowStub = {
    innerWidth: options.innerWidth ?? 1440,
    requestAnimationFrame: (callback: () => void) => callback(),
    addEventListener: (type: string, listener: () => void) => {
      listeners.set(type, [...(listeners.get(type) ?? []), listener])
    },
  }
  const documentStub = {
    body: { classList: { add: () => undefined } },
    documentElement: { clientWidth: windowStub.innerWidth },
    getElementById: (id: string) => id === 'toolDrawer' ? toolDrawer : null,
    querySelectorAll: () => [],
    querySelector: (selector: string) => selector === '[data-tool="draw"]' ? trigger : null,
  }
  const definitions = VIEWER_CORE_SCRIPT.slice(0, VIEWER_CORE_SCRIPT.indexOf('  // ---------- 1. 依赖守卫 ----------'))
  const createChrome = new Function(
    'document',
    'window',
    'location',
    'URLSearchParams',
    definitions + '; return { open: openToolPanel, close: closeToolPanel, active: function () { return activeTool } }',
  ) as (
    document: unknown,
    window: unknown,
    location: { search: string },
    searchParams: typeof URLSearchParams,
  ) => { open(name: string): void; close(): void; active(): string | null }
  return {
    chrome: createChrome(documentStub, windowStub, { search: '' }, URLSearchParams),
    toolDrawer,
    window: windowStub,
    listenerTypes: [...listeners.keys()],
    fire: (type: string) => { for (const listener of listeners.get(type) ?? []) listener() },
  }
}

describe('embedded Viewer tool drawer positioning', () => {
  it('keeps the shared positioning section embedded in the core script', () => {
    expect(VIEWER_CORE_SCRIPT).toContain(VIEWER_TOOL_PANEL_POSITION_SCRIPT)
  })

  it('recalculates an open drawer on resize and orientation change while clamping to the viewport', () => {
    const { chrome, toolDrawer, window, listenerTypes, fire } = fixture({ innerWidth: 1440, drawerWidth: 300, triggerLeft: 900 })
    expect(listenerTypes).toEqual(expect.arrayContaining(['resize', 'orientationchange']))

    chrome.open('draw')
    expect(toolDrawer.style.left).toBe('900px')

    window.innerWidth = 390
    toolDrawer.offsetWidth = 280
    fire('resize')
    expect(toolDrawer.style.left).toBe('100px')

    window.innerWidth = 200
    toolDrawer.offsetWidth = 280
    fire('orientationchange')
    expect(toolDrawer.style.left).toBe('10px')
  })

  it('does not move a closed drawer and tolerates a missing trigger', () => {
    const { chrome, toolDrawer, window, fire } = fixture({ innerWidth: 1440, drawerWidth: 300, triggerLeft: 900 })
    chrome.open('draw')
    chrome.close()
    window.innerWidth = 390
    fire('resize')
    expect(toolDrawer.style.left).toBe('900px')

    chrome.open('measure')
    expect(toolDrawer.style.left).toBe('900px')
  })
})
