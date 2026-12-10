import {
  VIEWER_UI_CSS,
  mountViewerToolbar,
  mountViewerToolDrawer,
  viewerButton,
  type ViewerToolbarEntry,
} from '@mcp-suite/viewer-ui'
import type { MapInteractionMode } from '@openlayers-mcp/openlayers-adapter'

const TOOLBAR_ITEMS: readonly ViewerToolbarEntry[] = [
  { id: 'undo-edit', label: '撤销', icon: 'undo', title: '撤销上一次图层修改', hidden: true, disabled: true },
  { id: 'redo-edit', label: '重做', icon: 'redo', title: '重做上一次图层修改', hidden: true, disabled: true },
  { id: 'review-open', label: '编辑审核', icon: 'review', hidden: true },
  { separator: true },
  { id: 'none', label: '浏览', icon: 'hand', mode: 'none', active: true },
  { id: 'select', label: '点选', icon: 'identify', mode: 'select' },
  { id: 'edit-geometry', label: '编辑几何', icon: 'edit', mode: 'edit-geometry', title: '点选要素，编辑 WGS84 坐标' },
  { id: 'vertices', label: '顶点', icon: 'vertex', mode: 'vertices', title: '点选要素后拖动、插入或删除顶点' },
  { id: 'box-select', label: '框选', icon: 'rectangle', mode: 'box-select' },
  { separator: true },
  { id: 'draw-point', label: '画点', icon: 'point', mode: 'draw-point' },
  { id: 'draw-line', label: '画线', icon: 'line', mode: 'draw-line' },
  { id: 'draw-polygon', label: '画面', icon: 'polygon', mode: 'draw-polygon' },
  {
    id: 'feature-snap-toggle',
    label: '顶点吸附',
    icon: 'snap',
    toggle: true,
    active: true,
    title: '绘制或编辑时吸附到可见要素的顶点（10 像素）',
  },
  { separator: true },
  { id: 'measure-distance', label: '测距', icon: 'measure', mode: 'measure-distance' },
  { id: 'measure-area', label: '测面', icon: 'area', mode: 'measure-area' },
  { separator: true },
  { id: 'viewer-more', label: '更多', icon: 'more', title: '更多工具' },
]

export interface ViewerChromeHandlers {
  onModeChange(mode: MapInteractionMode): void
  onSnapChange(enabled: boolean): void
  onUndo(): void
  onRedo(): void
  onOpenLayerTree(): void
  onResetView(): void
}

export interface ViewerChromeOptions {
  toolbarHost: HTMLElement
  drawerHost: HTMLElement
  handlers: ViewerChromeHandlers
}

export interface ViewerChromeController {
  readonly toolbar: HTMLElement
  readonly undoButton: HTMLButtonElement
  readonly redoButton: HTMLButtonElement
  readonly snapToggle: HTMLButtonElement
  setLocked(locked: boolean): void
  setHistoryState(durable: boolean, canUndo: boolean, canRedo: boolean, locked: boolean): void
  setMode(mode: MapInteractionMode): void
  destroy(): void
}

function query<T extends HTMLElement>(root: ParentNode, selector: string): T {
  const element = root.querySelector<T>(selector)
  if (!element) throw new Error(`Missing viewer chrome element: ${selector}`)
  return element
}

function ensureViewerUiStyles(): void {
  if (document.getElementById('viewer-ui-styles')) return
  const style = document.createElement('style')
  style.id = 'viewer-ui-styles'
  style.textContent = VIEWER_UI_CSS
  document.head.append(style)
}

/**
 * Mount the floating viewer chrome. Business handlers stay in the viewer app;
 * this module owns only item configuration, DOM lifecycle and delegation.
 */
export function mountViewerChrome(options: ViewerChromeOptions): ViewerChromeController {
  ensureViewerUiStyles()

  let drawer: ReturnType<typeof mountViewerToolDrawer>
  const toolbar = mountViewerToolbar(options.toolbarHost, {
    id: 'viewer-topbar',
    label: '地图工具',
    className: 'toolbar',
    items: TOOLBAR_ITEMS,
    collapsible: true,
    status: { dotId: 'connection-dot', labelId: 'connection-label', label: '连接中', state: 'connecting' },
    onItemClick: item => {
      if (item.mode) {
        const mode = item.mode as MapInteractionMode
        setMode(mode)
        options.handlers.onModeChange(mode)
        return
      }
      if (item.id === 'feature-snap-toggle') {
        const enabled = snapToggle.getAttribute('aria-pressed') !== 'true'
        snapToggle.setAttribute('aria-pressed', String(enabled))
        snapToggle.classList.toggle('active', enabled)
        options.handlers.onSnapChange(enabled)
        return
      }
      if (item.id === 'undo-edit') {
        options.handlers.onUndo()
        return
      }
      if (item.id === 'redo-edit') {
        options.handlers.onRedo()
        return
      }
      if (item.id === 'viewer-more') {
        drawer.toggle('view')
      }
    },
  })

  const undoButton = query<HTMLButtonElement>(toolbar.element, '#undo-edit')
  const redoButton = query<HTMLButtonElement>(toolbar.element, '#redo-edit')
  const snapToggle = query<HTMLButtonElement>(toolbar.element, '#feature-snap-toggle')

  drawer = mountViewerToolDrawer(options.drawerHost, {
    id: 'viewer-tool-drawer',
    label: '辅助工具',
    panes: [
      {
        id: 'view',
        title: '视图',
        content: [
          viewerButton({
            id: 'chrome-layer-toggle',
            label: '图层树',
            icon: 'layers',
            className: 'ui-btn-secondary ui-btn-wide',
            data: { 'chrome-action': 'layers' },
          }),
          viewerButton({
            id: 'chrome-reset-view',
            label: '定位深圳',
            icon: 'reset',
            className: 'ui-btn-secondary ui-btn-wide',
            data: { 'chrome-action': 'reset-view' },
          }),
        ].join(''),
      },
    ],
  })
  const drawerClick = (event: MouseEvent): void => {
    const target = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-chrome-action]') : null
    if (!target || !drawer.element.contains(target)) return
    if (target.dataset.chromeAction === 'layers') options.handlers.onOpenLayerTree()
    else if (target.dataset.chromeAction === 'reset-view') options.handlers.onResetView()
    drawer.close()
  }
  drawer.element.addEventListener('click', drawerClick)

  function setMode(mode: MapInteractionMode): void {
    for (const button of toolbar.element.querySelectorAll<HTMLElement>('[data-mode]')) {
      const active = button.dataset.mode === mode
      button.classList.toggle('active', active)
      button.setAttribute('aria-pressed', String(active))
    }
  }

  return {
    toolbar: toolbar.element,
    undoButton,
    redoButton,
    snapToggle,
    setLocked: locked => {
      toolbar.element.inert = locked
    },
    setHistoryState: (durable, canUndo, canRedo, locked) => {
      undoButton.hidden = redoButton.hidden = !durable
      undoButton.disabled = locked || !canUndo
      redoButton.disabled = locked || !canRedo
    },
    setMode,
    destroy: () => {
      drawer.element.removeEventListener('click', drawerClick)
      toolbar.destroy()
      drawer.destroy()
    },
  }
}
