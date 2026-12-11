import {
  VIEWER_UI_CSS,
  mountViewerToolbar,
  mountViewerToolDrawer,
  viewerButton,
  viewerMenuButton,
  type ViewerToolbarEntry,
  type ViewerToolDrawerPane,
} from '@mcp-suite/viewer-ui'
import type { MapInteractionMode } from '@openlayers-mcp/openlayers-adapter'

const TOOLBAR_ITEMS: readonly ViewerToolbarEntry[] = [
  { id: 'undo-edit', label: '撤销', icon: 'undo', title: '撤销上一次图层修改', hidden: true, disabled: true },
  { id: 'redo-edit', label: '重做', icon: 'redo', title: '重做上一次图层修改', hidden: true, disabled: true },
  { id: 'review-open', label: '编辑审核', icon: 'review', hidden: true },
  { separator: true },
  { id: 'none', label: '浏览', icon: 'hand', mode: 'none', active: true },
  { id: 'tool-draw', label: '绘图', icon: 'edit', title: '绘制点、折线或多边形', caret: true },
  { id: 'tool-select', label: '范围选择', icon: 'area', title: '框选地图范围', caret: true },
  { id: 'tool-measure', label: '测量', icon: 'measure', title: '测量距离或面积', caret: true },
  { separator: true },
  { id: 'select', label: '点选', icon: 'identify', mode: 'select' },
  { id: 'edit-geometry', label: '编辑几何', icon: 'edit', mode: 'edit-geometry', title: '点选要素，编辑 WGS84 坐标' },
  { id: 'vertices', label: '顶点', icon: 'vertex', mode: 'vertices', title: '点选要素后拖动、插入或删除顶点' },
  {
    id: 'feature-snap-toggle',
    label: '顶点吸附',
    icon: 'snap',
    toggle: true,
    active: true,
    title: '绘制或编辑时吸附到可见要素的顶点（10 像素）',
  },
  { separator: true },
  { id: 'viewer-more', label: '更多', icon: 'more', title: '更多工具' },
]

const TOOL_PANES: readonly ViewerToolDrawerPane[] = [
  {
    id: 'draw',
    title: '绘图',
    content: [
      viewerMenuButton({ label: '绘制点', description: '单击地图保存一个点图层', icon: 'point', data: { mode: 'draw-point' } }),
      viewerMenuButton({ label: '绘制折线', description: '逐点绘制不闭合的路径或线段', icon: 'line', data: { mode: 'draw-line' } }),
      viewerMenuButton({ label: '绘制多边形', description: '逐点绘制闭合区域', icon: 'polygon', data: { mode: 'draw-polygon' } }),
    ].join(''),
  },
  {
    id: 'select',
    title: '范围选择',
    content: [
      viewerMenuButton({ label: '矩形框选', description: '拖动鼠标框选地图范围', icon: 'rectangle', data: { mode: 'box-select' } }),
    ].join(''),
  },
  {
    id: 'measure',
    title: '测量',
    content: [
      viewerMenuButton({ label: '测量距离', description: '逐点绘制路线并计算总长度', icon: 'measure', data: { mode: 'measure-distance' } }),
      viewerMenuButton({ label: '测量面积', description: '逐点绘制多边形并计算面积', icon: 'polygon', data: { mode: 'measure-area' } }),
    ].join(''),
  },
]

const CATEGORY_PANES: Readonly<Record<string, string>> = {
  'tool-draw': 'draw',
  'tool-select': 'select',
  'tool-measure': 'measure',
}

export interface ViewerChromeHandlers {
  onModeChange(mode: MapInteractionMode): void
  onSnapChange(enabled: boolean): void
  onUndo(): void
  onRedo(): void
  onOpenLayerTree(): void
  onResetView(): void
  onOpenWorkShare(): void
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
        drawer.close()
        return
      }
      const pane = CATEGORY_PANES[item.id]
      if (pane) {
        drawer.toggle(pane)
        syncCategoryState()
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
        syncCategoryState()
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
      ...TOOL_PANES,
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
          viewerButton({
            id: 'chrome-work-share',
            label: '作品与分享',
            icon: 'file',
            className: 'ui-btn-secondary ui-btn-wide',
            data: { 'chrome-action': 'work-share' },
          }),
        ].join(''),
      },
    ],
  })

  const categoryButtons = new Map(Object.entries(CATEGORY_PANES).map(([itemId, paneId]) => {
    const button = query<HTMLButtonElement>(toolbar.element, `#${itemId}`)
    button.setAttribute('aria-haspopup', 'dialog')
    button.setAttribute('aria-controls', drawer.element.id)
    button.setAttribute('aria-expanded', 'false')
    return [paneId, button] as const
  }))

  function syncCategoryState(): void {
    const openPane = drawer.isOpen() ? drawer.getActivePane() : undefined
    for (const [paneId, button] of categoryButtons) {
      const active = openPane === paneId
      button.setAttribute('aria-expanded', String(active))
      button.classList.toggle('active', active)
    }
  }

  const drawerObserver = new MutationObserver(syncCategoryState)
  drawerObserver.observe(drawer.element, { attributes: true, attributeFilter: ['class', 'aria-hidden'] })

  const drawerClick = (event: MouseEvent): void => {
    if (!(event.target instanceof Element)) return
    const modeButton = event.target.closest<HTMLElement>('[data-mode]')
    if (modeButton && drawer.element.contains(modeButton)) {
      const mode = modeButton.dataset.mode as MapInteractionMode
      setMode(mode)
      options.handlers.onModeChange(mode)
      drawer.close()
      return
    }
    const target = event.target.closest<HTMLElement>('[data-chrome-action]')
    if (!target || !drawer.element.contains(target)) return
    if (target.dataset.chromeAction === 'layers') options.handlers.onOpenLayerTree()
    else if (target.dataset.chromeAction === 'reset-view') options.handlers.onResetView()
    else if (target.dataset.chromeAction === 'work-share') options.handlers.onOpenWorkShare()
    drawer.close()
  }
  drawer.element.addEventListener('click', drawerClick)

  function setMode(mode: MapInteractionMode): void {
    for (const root of [toolbar.element, drawer.element]) {
      for (const button of root.querySelectorAll<HTMLElement>('[data-mode]')) {
        const active = button.dataset.mode === mode
        button.classList.toggle('active', active)
        button.setAttribute('aria-pressed', String(active))
      }
    }
  }

  setMode('none')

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
      drawerObserver.disconnect()
      drawer.element.removeEventListener('click', drawerClick)
      toolbar.destroy()
      drawer.destroy()
    },
  }
}
