interface ViewerTooltip {
  destroy(): void
}

const mounts = new WeakMap<Document, ViewerTooltip>()
const anchorSelector = '[data-tooltip]'
const disabledSelector = ':disabled, [inert], [aria-disabled="true"]'

function findAnchor(target: EventTarget | null): Element | null {
  const element = target as Element | null
  if (typeof element?.closest !== 'function' || element.closest(disabledSelector)) return null
  return element.closest(anchorSelector)
}

/** Mount one delegated tooltip per document. Include VIEWER_UI_CSS in the viewer. */
export function mountViewerTooltip(
  doc: Document = document,
  options?: { normalizeTitles?: boolean },
): ViewerTooltip {
  const mounted = mounts.get(doc)
  if (mounted) return mounted

  const view = doc.defaultView
  const body = doc.body
  if (!view || !body) throw new Error('Viewer tooltip requires a browser document with a body')

  const tip = doc.createElement('div')
  tip.className = 'viewer-tooltip'
  tip.setAttribute('data-viewer-tooltip', '')
  tip.setAttribute('role', 'tooltip')
  tip.setAttribute('aria-hidden', 'true')
  body.append(tip)

  let anchor: Element | null = null
  let timer: number | undefined

  const hide = () => {
    view.clearTimeout(timer)
    timer = undefined
    anchor = null
    tip.classList.remove('show')
    tip.setAttribute('aria-hidden', 'true')
    tip.textContent = ''
  }

  function show(target: Element) {
    const label = target.getAttribute('data-tooltip')
    if (!label?.trim() || !doc.contains(target) || target.closest(disabledSelector)) {
      hide()
      return
    }

    // A body-level tooltip is painted below a native modal dialog.
    const container = target.closest('dialog:modal') ?? body
    if (tip.parentElement !== container) container.append(tip)
    tip.textContent = label
    tip.classList.add('show')
    tip.setAttribute('aria-hidden', 'false')

    const rect = target.getBoundingClientRect()
    const { width, height } = tip.getBoundingClientRect()
    const { clientWidth, clientHeight } = doc.documentElement
    const gap = 8
    const edge = 6
    const above = rect.top - height - gap
    const below = rect.bottom + gap
    const placeAbove = above >= edge || (below + height > clientHeight - edge && rect.top > clientHeight - rect.bottom)
    const left = rect.left + (rect.width - width) / 2
    const top = placeAbove ? above : below
    tip.style.left = Math.max(edge, Math.min(left, clientWidth - width - edge)) + 'px'
    tip.style.top = Math.max(edge, Math.min(top, clientHeight - height - edge)) + 'px'
    tip.dataset.placement = placeAbove ? 'top' : 'bottom'
  }

  let titleObserver: MutationObserver | undefined
  if (options?.normalizeTitles) {
    const previousTooltips = new WeakMap<Element, string | null>()

    const normalizeTitle = (element: Element) => {
      const title = element.getAttribute('title')
      if (title === null) return

      let tooltip = element.getAttribute('data-tooltip')
      // Preserve explicit tooltips on first encounter and when the caller supplies a new value.
      if (tooltip === null || tooltip === previousTooltips.get(element)) {
        tooltip = title.trim() ? title : null
        if (tooltip === null) element.removeAttribute('data-tooltip')
        else element.setAttribute('data-tooltip', tooltip)
      }
      previousTooltips.set(element, tooltip)
      element.removeAttribute('title')
      if (element === anchor && timer === undefined) show(element)
    }

    doc.querySelectorAll('[title]').forEach(normalizeTitle)
    titleObserver = new view.MutationObserver(records => {
      for (const record of records) {
        if (record.type === 'attributes') {
          const element = record.target as Element
          if (body.contains(element)) normalizeTitle(element)
          continue
        }

        for (const node of record.addedNodes) {
          if (node.nodeType !== 1 || !body.contains(node)) continue
          const element = node as Element
          normalizeTitle(element)
          element.querySelectorAll('[title]').forEach(normalizeTitle)
        }
      }
    })
    titleObserver.observe(body, { subtree: true, childList: true, attributeFilter: ['title'] })
  }

  const enter = (event: Event) => {
    const target = findAnchor(event.target)
    const immediate = event.type === 'focusin'
    if (target && target === anchor && (!immediate || timer === undefined)) return

    hide()
    if (!target) return
    anchor = target
    if (immediate) {
      show(target)
    } else {
      timer = view.setTimeout(() => {
        timer = undefined
        show(target)
      }, 250)
    }
  }

  function leave(event: MouseEvent | FocusEvent) {
    if (!anchor || findAnchor(event.relatedTarget) === anchor) return
    // The source may have been disabled or lost its tooltip since entering.
    if (anchor.contains(event.target as Node)) hide()
  }

  const listeners = new AbortController()
  const { signal } = listeners
  doc.addEventListener('pointerover', enter, { signal })
  doc.addEventListener('pointerout', leave, { signal })
  doc.addEventListener('focusin', enter, { signal })
  doc.addEventListener('focusout', leave, { signal })
  doc.addEventListener('click', hide, { capture: true, signal })
  doc.addEventListener('close', event => {
    if (anchor?.closest('dialog') === event.target) hide()
  }, { capture: true, signal })
  doc.addEventListener('keydown', event => {
    if (event.key === 'Escape') hide()
  }, { signal })
  view.addEventListener('scroll', hide, { capture: true, signal })
  view.addEventListener('resize', hide, { signal })
  view.addEventListener('blur', hide, { signal })

  const mount = {
    destroy() {
      if (mounts.get(doc) !== mount) return
      titleObserver?.disconnect()
      listeners.abort()
      hide()
      tip.remove()
      mounts.delete(doc)
    },
  }
  mounts.set(doc, mount)
  return mount
}
