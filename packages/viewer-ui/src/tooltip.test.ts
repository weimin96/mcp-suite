import { afterEach, describe, expect, it, vi } from 'vitest'
import { mountViewerTooltip } from './index.js'

interface FakeElement {
  nodeType: number
  closest(selector: string): unknown
  getAttribute(name: string): string | null
  setAttribute(name: string, value: string): void
  removeAttribute(name: string): void
  querySelectorAll(selector: string): FakeElement[]
  contains(other: unknown): boolean
  getBoundingClientRect(): { left: number; top: number; width: number; bottom: number }
}

function fixture() {
  const classes = new Set<string>()
  const roots: FakeElement[] = []
  const body = {
    append: vi.fn(() => { tip.parentElement = body }),
    contains: (other: unknown) => roots.some(element => element.contains(other)),
  }
  const dialog = { ...body, append: vi.fn(() => { tip.parentElement = dialog }) }
  const tip = {
    textContent: '',
    parentElement: null as typeof body | null,
    setAttribute: vi.fn(),
    getBoundingClientRect: () => ({ width: 100, height: 30 }),
    classList: { add: classes.add.bind(classes), remove: classes.delete.bind(classes) },
    style: { left: '', top: '' },
    dataset: { placement: '' },
    remove: vi.fn(),
  }
  type Mutation = { type: 'attributes'; target: FakeElement } | { type: 'childList'; addedNodes: unknown[] }
  let notify: ((records: Mutation[]) => void) | undefined
  const mutations: Mutation[] = []
  const observe = vi.fn((_target: unknown, _options: MutationObserverInit) => {})
  const disconnect = vi.fn(() => {
    notify = undefined
    mutations.length = 0
  })
  class FakeMutationObserver {
    constructor(callback: (records: Mutation[]) => void) {
      notify = callback
    }
    observe = observe
    disconnect = disconnect
  }

  const view = Object.assign(new EventTarget(), { setTimeout, clearTimeout, MutationObserver: FakeMutationObserver })
  const doc = Object.assign(new EventTarget(), {
    defaultView: view,
    body,
    createElement: () => tip,
    documentElement: { clientWidth: 300, clientHeight: 200 },
    contains: () => true,
    querySelectorAll: (selector: string) => matchingElements(roots, selector),
  })

  function matchingElements(elements: FakeElement[], selector: string): FakeElement[] {
    const name = selector.slice(1, -1)
    return elements.flatMap(element => [
      ...(element.getAttribute(name) === null ? [] : [element]),
      ...element.querySelectorAll(selector),
    ])
  }

  function target(label: string | null, top: number, {
    disabled = false, modal = false, title, children = [],
  }: { disabled?: boolean; modal?: boolean; title?: string; children?: FakeElement[] } = {}): FakeElement {
    const attributes = new Map<string, string>()
    if (label !== null) attributes.set('data-tooltip', label)
    if (title !== undefined) attributes.set('title', title)

    const recordChange = (name: string) => {
      if (notify && name === 'title' && body.contains(element)) mutations.push({ type: 'attributes', target: element })
    }
    const element: FakeElement = {
      nodeType: 1,
      closest: (selector: string) => {
        if (selector === 'dialog:modal' || selector === 'dialog') return modal ? dialog : null
        if (selector === '[data-tooltip]') return attributes.has('data-tooltip') ? element : null
        return disabled ? element : null
      },
      getAttribute: name => attributes.get(name) ?? null,
      setAttribute: (name, value) => {
        attributes.set(name, value)
        recordChange(name)
      },
      removeAttribute: name => {
        if (attributes.delete(name)) recordChange(name)
      },
      querySelectorAll: selector => matchingElements(children, selector),
      getBoundingClientRect: () => ({ left: 282, top, width: 18, bottom: top + 18 }),
      contains: other => other === element || children.some(child => child.contains(other)),
    }
    return element
  }

  function add(...elements: FakeElement[]) {
    roots.push(...elements)
    if (notify) mutations.push({ type: 'childList', addedNodes: elements })
  }

  function flushMutations() {
    const records = mutations.splice(0)
    if (records.length) notify?.(records)
    return records.length
  }

  function dispatch(type: string, source: unknown, relatedTarget?: unknown) {
    const event = new Event(type)
    Object.defineProperties(event, {
      target: { value: source },
      relatedTarget: { value: relatedTarget ?? null },
    })
    doc.dispatchEvent(event)
  }

  return {
    doc: doc as unknown as Document, view, body, dialog, tip, target, dispatch, add, flushMutations, observe, disconnect,
    visible: () => classes.has('show'),
  }
}

afterEach(() => vi.useRealTimers())

describe('mountViewerTooltip', () => {
  it('reads tooltip text literally after hover delay and positions within the viewport', () => {
    vi.useFakeTimers()
    const { doc, tip, target, dispatch, visible } = fixture()
    const tooltip = mountViewerTooltip(doc)
    const text = '<b>图层 "A"</b>'
    const button = target(text, 0)
    dispatch('pointerover', button)
    vi.advanceTimersByTime(249)
    expect(visible()).toBe(false)
    vi.advanceTimersByTime(1)
    expect(visible()).toBe(true)
    expect(tip.textContent).toBe(text)
    expect(tip.dataset.placement).toBe('bottom')
    expect(tip.style.left).toBe('194px')
    expect(tip.style.top).toBe('26px')

    dispatch('pointerout', button, button)
    expect(visible()).toBe(true)
    dispatch('pointerout', button)
    expect(visible()).toBe(false)
    tooltip.destroy()
  })

  it('shows focus immediately, ignores disabled or empty triggers, and tears down its only mount', () => {
    vi.useFakeTimers()
    const { doc, view, body, tip, target, dispatch, visible } = fixture()
    const tooltip = mountViewerTooltip(doc)
    expect(mountViewerTooltip(doc)).toBe(tooltip)
    expect(body.append).toHaveBeenCalledTimes(1)

    const button = target('折叠', 100)
    dispatch('pointerover', button)
    dispatch('focusin', button)
    expect(visible()).toBe(true)
    expect(tip.dataset.placement).toBe('top')
    dispatch('focusout', button)
    expect(visible()).toBe(false)
    dispatch('focusin', target('禁用', 100, { disabled: true }))
    dispatch('focusin', target('  ', 100))
    expect(visible()).toBe(false)

    for (const event of ['scroll', 'resize']) {
      dispatch('focusin', button)
      view.dispatchEvent(new Event(event))
      expect(visible()).toBe(false)
    }

    dispatch('pointerover', button)
    tooltip.destroy()
    vi.runAllTimers()
    dispatch('focusin', button)
    expect(visible()).toBe(false)
    expect(tip.remove).toHaveBeenCalledTimes(1)
    const remounted = mountViewerTooltip(doc)
    tooltip.destroy()
    dispatch('focusin', button)
    expect(visible()).toBe(true)
    remounted.destroy()
  })

  it('reuses the floating element inside a modal and hides it when the dialog closes', () => {
    const { doc, body, dialog, tip, target, dispatch, visible } = fixture()
    const tooltip = mountViewerTooltip(doc)
    dispatch('focusin', target('关闭窗口', 100, { modal: true }))
    expect(dialog.append).toHaveBeenCalledWith(tip)
    expect(visible()).toBe(true)
    dispatch('close', dialog)
    expect(visible()).toBe(false)
    dispatch('focusin', target('折叠', 100))
    expect(body.append).toHaveBeenLastCalledWith(tip)
    tooltip.destroy()
  })

  it('leaves native titles in place by default', () => {
    const { doc, target, add, observe } = fixture()
    const button = target(null, 100, { title: '原生提示' })
    add(button)
    const tooltip = mountViewerTooltip(doc)
    expect(button.getAttribute('title')).toBe('原生提示')
    expect(button.getAttribute('data-tooltip')).toBeNull()
    expect(observe).not.toHaveBeenCalled()
    tooltip.destroy()
  })

  it('normalizes existing titles synchronously and preserves explicit tooltip and accessibility labels', () => {
    const { doc, body, tip, target, add, dispatch, observe } = fixture()
    const text = '<b>图层 "A"</b>'
    const titleOnly = target(null, 100, { title: text })
    const explicit = target('浮层提示', 100, { title: '原生提示' })
    explicit.setAttribute('aria-label', '按钮名称')
    const empty = target(null, 100, { title: '' })
    add(titleOnly, explicit, empty)

    const tooltip = mountViewerTooltip(doc, { normalizeTitles: true })
    expect(mountViewerTooltip(doc, { normalizeTitles: true })).toBe(tooltip)
    expect(body.append).toHaveBeenCalledTimes(1)
    expect(observe).toHaveBeenCalledExactlyOnceWith(body, {
      subtree: true, childList: true, attributeFilter: ['title'],
    })
    expect([titleOnly, explicit, empty].map(element => element.getAttribute('title'))).toEqual([null, null, null])
    expect(titleOnly.getAttribute('data-tooltip')).toBe(text)
    expect(empty.getAttribute('data-tooltip')).toBeNull()
    expect(explicit.getAttribute('aria-label')).toBe('按钮名称')
    dispatch('focusin', titleOnly)
    expect(tip.textContent).toBe(text)
    dispatch('focusin', explicit)
    expect(tip.textContent).toBe('浮层提示')
    tooltip.destroy()
  })

  it('normalizes added subtrees and title changes, updates an open tooltip and stops observing on destroy', () => {
    const { doc, tip, target, add, dispatch, flushMutations, disconnect, visible } = fixture()
    const tooltip = mountViewerTooltip(doc, { normalizeTitles: true })
    const button = target(null, 100, { title: '展开' })
    const group = target(null, 100, { title: '图层组', children: [button] })
    add(group)
    flushMutations()
    expect(group.getAttribute('title')).toBeNull()
    expect(group.getAttribute('data-tooltip')).toBe('图层组')
    expect(button.getAttribute('title')).toBeNull()
    dispatch('focusin', button)
    expect(tip.textContent).toBe('展开')

    button.setAttribute('title', '收起')
    flushMutations()
    expect(button.getAttribute('title')).toBeNull()
    expect(button.getAttribute('data-tooltip')).toBe('收起')
    expect(tip.textContent).toBe('收起')
    flushMutations()
    expect(flushMutations()).toBe(0)

    button.setAttribute('title', '原生提示')
    button.setAttribute('data-tooltip', '新的浮层提示')
    flushMutations()
    expect(button.getAttribute('title')).toBeNull()
    expect(tip.textContent).toBe('新的浮层提示')

    button.setAttribute('title', '')
    flushMutations()
    expect(button.getAttribute('title')).toBeNull()
    expect(button.getAttribute('data-tooltip')).toBeNull()
    expect(visible()).toBe(false)

    tooltip.destroy()
    expect(disconnect).toHaveBeenCalledTimes(1)
    button.setAttribute('title', '卸载后的提示')
    expect(flushMutations()).toBe(0)
    expect(button.getAttribute('title')).toBe('卸载后的提示')
  })
})
