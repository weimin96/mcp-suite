import { escapeAttr, escapeHtml } from './html.js'
import { viewerButton, viewerToolButton } from './buttons.js'
import type { ViewerIconName } from './icons.js'

export interface ViewerToolbarItem {
  id: string
  label: string
  icon?: ViewerIconName
  title?: string
  /** `data-mode` value for products that select interaction modes. */
  mode?: string
  data?: Record<string, string>
  active?: boolean
  caret?: boolean
  toggle?: boolean
  hidden?: boolean
  disabled?: boolean
  className?: string
}

export interface ViewerToolbarSeparator {
  separator: true
  id?: string
  hidden?: boolean
}

export type ViewerToolbarEntry = ViewerToolbarItem | ViewerToolbarSeparator

export interface ViewerToolbarConnectionStatus {
  dotId?: string
  labelId?: string
  label: string
  state?: 'connected' | 'connecting' | 'disconnected'
  title?: string
}

export interface ViewerToolbarOptions {
  id?: string
  /** Accessible name of the toolbar. */
  label?: string
  className?: string
  items: readonly ViewerToolbarEntry[]
  collapsible?: boolean
  collapsed?: boolean
  status?: ViewerToolbarConnectionStatus
  collapseLabel?: string
  expandLabel?: string
  onItemClick?: (item: ViewerToolbarItem, event: MouseEvent) => void
}

export interface ViewerToolbarController {
  readonly element: HTMLElement
  setCollapsed(collapsed: boolean): void
  isCollapsed(): boolean
  destroy(): void
}

function isSeparator(entry: ViewerToolbarEntry): entry is ViewerToolbarSeparator {
  return 'separator' in entry && entry.separator === true
}

function renderStatus(status: ViewerToolbarConnectionStatus): string {
  const state = status.state ?? 'connecting'
  return '<div class="topbar-status" role="status" aria-live="polite"' +
    (status.title ? ' title="' + escapeAttr(status.title) + '"' : '') + '>' +
    '<span class="connection-dot ' + escapeAttr(state) + '"' + (status.dotId ? ' id="' + escapeAttr(status.dotId) + '"' : '') + '></span>' +
    '<span' + (status.labelId ? ' id="' + escapeAttr(status.labelId) + '"' : '') + '>' + escapeHtml(status.label) + '</span>' +
    '</div>'
}

/**
 * Render the Cesium-style floating toolbar shell as an HTML string.
 *
 * The component is product neutral: callers own labels, icons and item actions.
 */
export function renderViewerToolbar(options: ViewerToolbarOptions): string {
  const id = options.id ?? 'viewerToolbar'
  const actionsId = id + 'Actions'
  const toggleId = id + 'Toggle'
  const classes = ['topbar', options.className ?? '', options.collapsed ? 'tools-collapsed' : ''].filter(Boolean).join(' ')
  const toggleLabel = options.collapsed
    ? (options.expandLabel ?? '展开工具栏')
    : (options.collapseLabel ?? '收起工具栏')
  const items = options.items.map(entry => {
    if (isSeparator(entry)) {
      return '<span class="toolbar-divider" role="separator" aria-orientation="vertical"' + (entry.hidden ? ' hidden' : '') + '></span>'
    }
    return viewerToolButton({
      id: entry.id,
      label: entry.label,
      icon: entry.icon ?? 'point',
      title: entry.title,
      mode: entry.mode,
      data: { ...entry.data, 'toolbar-item': entry.id },
      active: entry.active,
      caret: entry.caret,
      toggle: entry.toggle ?? entry.mode !== undefined,
      hidden: entry.hidden,
      disabled: entry.disabled,
      className: entry.className,
    })
  }).join('')
  const toggle = options.collapsible
    ? viewerButton({
        id: toggleId,
        icon: 'chevronLeft',
        className: 'toolbar-toggle',
        title: toggleLabel,
        iconOnly: true,
        ariaExpanded: !options.collapsed,
        ariaControls: actionsId,
        data: { 'toolbar-toggle': 'true' },
      })
    : ''
  return '<div class="' + escapeAttr(classes) + '" id="' + escapeAttr(id) + '" role="toolbar" aria-label="' + escapeAttr(options.label ?? '工具') + '" data-viewer-toolbar="true"' + (options.collapsed ? ' data-collapsed="true"' : '') + '>' +
    '<div class="tool-actions" id="' + escapeAttr(actionsId) + '">' + items + '</div>' +
    (options.status ? renderStatus(options.status) : '') +
    toggle +
  '</div>'
}

/** Mount the toolbar into a host element and keep its collapse state in the DOM only. */
export function mountViewerToolbar(host: HTMLElement, options: ViewerToolbarOptions): ViewerToolbarController {
  host.innerHTML = renderViewerToolbar(options)
  const rendered = host.querySelector<HTMLElement>('.topbar')
  if (!rendered) throw new Error('Viewer toolbar failed to render')
  const element: HTMLElement = rendered
  const itemById = new Map<string, ViewerToolbarItem>()
  for (const entry of options.items) {
    if (!isSeparator(entry)) itemById.set(entry.id, entry)
  }
  const clickHandler = (event: MouseEvent): void => {
    const target = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-toolbar-item]') : null
    if (!target || !element.contains(target) || target.hasAttribute('hidden') || target.hasAttribute('disabled')) return
    const item = itemById.get(target.dataset.toolbarItem ?? '')
    if (item) options.onItemClick?.(item, event)
  }
  element.addEventListener('click', clickHandler)
  const toggleButton = element.querySelector<HTMLButtonElement>('[data-toolbar-toggle]')
  const toggleHandler = (): void => setCollapsed(!element.classList.contains('tools-collapsed'))
  toggleButton?.addEventListener('click', toggleHandler)

  function setCollapsed(collapsed: boolean): void {
    element.classList.toggle('tools-collapsed', collapsed)
    if (collapsed) element.setAttribute('data-collapsed', 'true')
    else element.removeAttribute('data-collapsed')
    if (!toggleButton) return
    const label = collapsed ? (options.expandLabel ?? '展开工具栏') : (options.collapseLabel ?? '收起工具栏')
    toggleButton.setAttribute('aria-expanded', String(!collapsed))
    toggleButton.title = label
    toggleButton.setAttribute('aria-label', label)
    toggleButton.setAttribute('data-tooltip', label)
  }

  return {
    element,
    setCollapsed,
    isCollapsed: () => element.classList.contains('tools-collapsed'),
    destroy: () => {
      element.removeEventListener('click', clickHandler)
      toggleButton?.removeEventListener('click', toggleHandler)
      host.replaceChildren()
    },
  }
}
