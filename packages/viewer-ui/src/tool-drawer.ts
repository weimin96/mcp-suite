import { escapeAttr, escapeHtml } from './html.js'
import { viewerButton } from './buttons.js'

export interface ViewerToolDrawerPane {
  id: string
  title: string
  subtitle?: string
  /** Pre-rendered pane HTML supplied by the product. */
  content: string
}

export interface ViewerToolDrawerOptions {
  id?: string
  /** Accessible name of the drawer. */
  label?: string
  className?: string
  panes: readonly ViewerToolDrawerPane[]
  activePane?: string
  open?: boolean
  closeLabel?: string
}

export interface ViewerToolDrawerController {
  readonly element: HTMLElement
  open(paneId?: string): void
  close(): void
  toggle(paneId?: string): void
  isOpen(): boolean
  getActivePane(): string | undefined
  destroy(): void
}

/**
 * Render the Cesium-style tool drawer shell. Pane content stays product owned;
 * this component only owns the frame, header, ARIA and visibility state.
 */
export function renderViewerToolDrawer(options: ViewerToolDrawerOptions): string {
  const id = options.id ?? 'viewerToolDrawer'
  const titleId = id + 'Title'
  const subtitleId = id + 'Subtitle'
  const closeId = id + 'Close'
  const activeId = options.activePane && options.panes.some(pane => pane.id === options.activePane)
    ? options.activePane
    : options.panes[0]?.id
  const activePane = options.panes.find(pane => pane.id === activeId)
  const classes = ['tool-drawer', options.open ? 'open' : '', options.className ?? ''].filter(Boolean).join(' ')
  const panes = options.panes.map(pane => {
    const active = pane.id === activeId
    return '<section class="tool-pane' + (active ? ' active' : '') + '" data-tool-pane="' + escapeAttr(pane.id) + '" role="region" aria-label="' + escapeAttr(pane.title) + '" aria-hidden="' + String(!active) + '">' +
      pane.content +
    '</section>'
  }).join('')
  const subtitle = activePane?.subtitle
    ? '<div class="viewer-drawer-sub" id="' + escapeAttr(subtitleId) + '">' + escapeHtml(activePane.subtitle) + '</div>'
    : '<div class="viewer-drawer-sub" id="' + escapeAttr(subtitleId) + '" hidden></div>'
  return '<div class="' + escapeAttr(classes) + '" id="' + escapeAttr(id) + '" role="dialog" aria-modal="false" aria-labelledby="' + escapeAttr(titleId) + '" aria-hidden="' + String(!options.open) + '" tabindex="-1" data-viewer-drawer="true">' +
    '<div class="drawer-head">' +
      '<div>' +
        '<div class="viewer-drawer-title" id="' + escapeAttr(titleId) + '">' + escapeHtml(activePane?.title ?? '') + '</div>' +
        subtitle +
      '</div>' +
      viewerButton({
        id: closeId,
        icon: 'close',
        className: 'drawer-close',
        title: options.closeLabel ?? '关闭',
        iconOnly: true,
        data: { 'drawer-close': 'true' },
      }) +
    '</div>' +
    panes +
  '</div>'
}

/** Mount a tool drawer with outside-click and Escape close behavior. */
export function mountViewerToolDrawer(host: HTMLElement, options: ViewerToolDrawerOptions): ViewerToolDrawerController {
  host.innerHTML = renderViewerToolDrawer(options)
  const rendered = host.querySelector<HTMLElement>('.tool-drawer')
  if (!rendered) throw new Error('Viewer tool drawer failed to render')
  const element: HTMLElement = rendered
  const paneById = new Map(options.panes.map(pane => [pane.id, pane]))
  const titleElement = element.querySelector<HTMLElement>('.viewer-drawer-title')
  const subtitleElement = element.querySelector<HTMLElement>('.viewer-drawer-sub')
  let activePaneId = options.activePane && paneById.has(options.activePane)
    ? options.activePane
    : options.panes[0]?.id
  let previousFocus: HTMLElement | null = null

  function setActivePane(paneId: string): void {
    const pane = paneById.get(paneId)
    if (!pane) return
    activePaneId = paneId
    for (const section of element.querySelectorAll<HTMLElement>('[data-tool-pane]')) {
      const active = section.dataset.toolPane === paneId
      section.classList.toggle('active', active)
      section.setAttribute('aria-hidden', String(!active))
    }
    if (titleElement) titleElement.textContent = pane.title
    if (subtitleElement) {
      subtitleElement.textContent = pane.subtitle ?? ''
      subtitleElement.hidden = !pane.subtitle
    }
  }

  function open(paneId?: string): void {
    if (paneId) setActivePane(paneId)
    if (element.classList.contains('open')) return
    previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    element.classList.add('open')
    element.setAttribute('aria-hidden', 'false')
    element.focus({ preventScroll: true })
  }

  function close(): void {
    if (!element.classList.contains('open')) return
    element.classList.remove('open')
    element.setAttribute('aria-hidden', 'true')
    if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true })
    previousFocus = null
  }

  function toggle(paneId?: string): void {
    if (element.classList.contains('open') && (!paneId || paneId === activePaneId)) close()
    else open(paneId)
  }

  const clickHandler = (event: MouseEvent): void => {
    const target = event.target instanceof Element ? event.target.closest('[data-drawer-close]') : null
    if (target && element.contains(target)) close()
  }
  const pointerHandler = (event: PointerEvent): void => {
    if (!element.classList.contains('open')) return
    const target = event.target
    if (!(target instanceof Element)) return
    if (element.contains(target)) return
    if (target.closest('[data-viewer-toolbar]')) return
    close()
  }
  const keyHandler = (event: KeyboardEvent): void => {
    if (event.key === 'Escape' && element.classList.contains('open')) close()
  }
  element.addEventListener('click', clickHandler)
  document.addEventListener('pointerdown', pointerHandler)
  document.addEventListener('keydown', keyHandler)

  return {
    element,
    open,
    close,
    toggle,
    isOpen: () => element.classList.contains('open'),
    getActivePane: () => activePaneId,
    destroy: () => {
      element.removeEventListener('click', clickHandler)
      document.removeEventListener('pointerdown', pointerHandler)
      document.removeEventListener('keydown', keyHandler)
      host.replaceChildren()
    },
  }
}
