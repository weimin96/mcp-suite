import { afterEach, describe, expect, it, vi } from 'vitest'
import { mountViewerTooltip } from './index.js'

function fixture() {
  const classes = new Set<string>()
  const body = { append: vi.fn(() => { tip.parentElement = body }) }
  const dialog = { append: vi.fn(() => { tip.parentElement = dialog }) }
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
  const view = Object.assign(new EventTarget(), { setTimeout, clearTimeout })
  const doc = Object.assign(new EventTarget(), {
    defaultView: view,
    body,
    createElement: () => tip,
    documentElement: { clientWidth: 300, clientHeight: 200 },
    contains: () => true,
  })

  function target(label: string, top: number, { disabled = false, modal = false } = {}) {
    const element = {
      closest: (selector: string) => {
        if (selector === 'dialog:modal' || selector === 'dialog') return modal ? dialog : null
        return selector === '[data-tooltip]' || disabled ? element : null
      },
      getAttribute: (name: string) => name === 'data-tooltip' ? label : null,
      getBoundingClientRect: () => ({ left: 282, top, width: 18, bottom: top + 18 }),
      contains: (other: unknown) => other === element,
    }
    return element
  }

  function dispatch(type: string, source: unknown, relatedTarget?: unknown) {
    const event = new Event(type)
    Object.defineProperties(event, {
      target: { value: source },
      relatedTarget: { value: relatedTarget ?? null },
    })
    doc.dispatchEvent(event)
  }

  return { doc: doc as unknown as Document, view, body, dialog, tip, target, dispatch, visible: () => classes.has('show') }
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
})
