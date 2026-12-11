import { describe, expect, it } from 'vitest'
import { viewerButton, viewerFileUpload, viewerMenuButton, viewerToolButton } from './buttons.js'
import { viewerIcon } from './icons.js'
import { VIEWER_UI_CSS, mountViewerTooltip } from './index.js'
import { renderViewerToolDrawer } from './tool-drawer.js'
import { renderViewerToolbar } from './toolbar.js'

describe('viewer-ui primitives', () => {
  it('uses one SVG icon system instead of text glyphs', () => {
    const icon = viewerIcon('layers')
    expect(icon).toContain('<svg')
    expect(icon).toContain('viewBox="0 0 16 16"')
    expect(icon).toContain('stroke="currentColor"')
    expect(icon).toContain('aria-hidden="true"')
    expect(viewerIcon('plus')).toContain('<path')
    expect(viewerIcon('chevronUp')).toContain('<path')
    expect(viewerIcon('chevronUp')).not.toEqual(viewerIcon('chevronDown'))
  })

  it('renders an icon-only button with escaped accessible text and a tooltip', () => {
    const title = '添加 <图层> "矢量"'
    const escaped = '添加 &lt;图层&gt; &quot;矢量&quot;'
    const button = viewerButton({ label: '添加图层', title, icon: 'plus', iconOnly: true })
    expect(button).toContain('class="ui-btn ui-btn-icon"')
    expect(button).toContain(viewerIcon('plus'))
    expect(button).toContain(`aria-label="${escaped}"`)
    expect(button).toContain(`data-tooltip="${escaped}"`)
    expect(button).not.toContain('ui-btn-label')
    expect(viewerButton({ label: '添加图层', icon: 'plus', iconOnly: true })).toContain('aria-label="添加图层"')
  })

  it('exports the opt-in tooltip runtime and styles its own floating element', () => {
    expect(mountViewerTooltip).toBeTypeOf('function')
    expect(VIEWER_UI_CSS).toContain('.viewer-tooltip[data-viewer-tooltip].show{display:block}')
  })

  it('renders shared button variants with accessible labels and escaped content', () => {
    const button = viewerButton({
      id: 'refresh',
      label: '刷新',
      icon: 'refresh',
      className: 'ui-btn-secondary',
      title: '刷新图层',
    })
    expect(button).toContain('class="ui-btn ui-btn-secondary"')
    expect(button).toContain('aria-label="刷新图层"')
    expect(button).toContain('data-tooltip="刷新图层"')
    expect(button).toContain('id="refresh"')

    const fallback = viewerButton({ label: '导出 PNG', icon: 'download' })
    expect(fallback).toContain('data-tooltip="导出 PNG"')

    const escaped = viewerButton({
      label: '<img src=x onerror="alert(1)">',
      title: 'a" data-injected="1',
      data: { action: 'x" onclick="alert(1)' },
    })
    expect(escaped).not.toContain('<img')
    expect(escaped).toContain('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;')
    expect(escaped).toContain('title="a&quot; data-injected=&quot;1"')
    expect(escaped).toContain('data-action="x&quot; onclick=&quot;alert(1)"')
  })

  it('renders tool and menu buttons through the shared component layer', () => {
    expect(viewerToolButton({
      tool: 'select',
      label: '范围选择',
      icon: 'area',
      caret: true,
    })).toContain('data-tool="select"')

    expect(viewerMenuButton({
      label: '矩形范围',
      description: '拖动鼠标框选',
      icon: 'rectangle',
      data: { mode: 'rect' },
    })).toContain('data-tooltip="拖动鼠标框选"')
  })

  it('renders a custom upload component while keeping a native file input for accessibility', () => {
    const upload = viewerFileUpload({
      id: 'assetFile',
      title: '上传 SHP 压缩包',
      hint: '支持 ZIP',
      accept: '.zip,application/zip',
      buttonLabel: '选择文件',
    })
    expect(upload).toContain('class="ui-upload"')
    expect(upload).toContain('class="ui-upload-input"')
    expect(upload).toContain('for="assetFile"')
    expect(upload).toContain('id="assetFileName">未选择文件</div>')
    expect(upload).toContain('data-tooltip="选择文件：上传 SHP 压缩包"')
  })

  it('omits empty upload copy while retaining the input and filename targets', () => {
    const upload = viewerFileUpload({
      id: 'layerFile',
      title: '上传文件',
      hint: '',
      accept: '.zip',
      buttonLabel: '选择文件',
      showPlaceholder: false,
    })
    expect(upload).toContain('id="layerFileDropzone"')
    expect(upload).toContain('id="layerFile" type="file"')
    expect(upload).toContain('id="layerFileName"></div>')
    expect(upload).not.toContain('ui-upload-hint')
    expect(upload).not.toContain('未选择文件')
  })
})

describe('renderViewerToolbar', () => {
  it('renders the Cesium-style shell with toolbar ARIA and a connection status slot', () => {
    const html = renderViewerToolbar({
      id: 'bar',
      label: '地图工具',
      items: [],
      status: { dotId: 'connection-dot', labelId: 'connection-label', label: '连接中', state: 'connecting' },
    })
    expect(html).toContain('class="topbar"')
    expect(html).toContain('role="toolbar"')
    expect(html).toContain('aria-label="地图工具"')
    expect(html).toContain('class="tool-actions"')
    expect(html).toContain('role="status"')
    expect(html).toContain('id="connection-dot"')
    expect(html).toContain('id="connection-label"')
    expect(html).toContain('class="connection-dot connecting"')
  })

  it('renders item ids, mode/data attributes, active and toggle state, carets, separators and hidden items', () => {
    const html = renderViewerToolbar({
      id: 'bar',
      items: [
        { id: 'none', label: '浏览', icon: 'hand', mode: 'none', active: true },
        { separator: true },
        { id: 'draw-point', label: '画点', icon: 'point', mode: 'draw-point', data: { action: 'draw' }, caret: true },
        { id: 'review-open', label: '编辑审核', icon: 'review', hidden: true },
      ],
      collapsible: true,
      collapsed: true,
    })
    expect(html).toContain('id="none"')
    expect(html).toContain('data-mode="none"')
    expect(html).toContain('class="ui-btn tool-btn active"')
    expect(html).toContain('aria-pressed="true"')
    expect(html).toContain('role="separator"')
    expect(html).toContain('data-mode="draw-point"')
    expect(html).toContain('data-action="draw"')
    expect(html).toContain('data-toolbar-item="draw-point"')
    expect(html).toContain('tool-caret-icon')
    expect(html).toMatch(/id="review-open"[^>]*hidden/)
    expect(html).toContain('class="topbar tools-collapsed"')
    expect(html).toContain('aria-expanded="false"')
  })

  it('escapes item labels and titles', () => {
    const html = renderViewerToolbar({
      items: [{ id: 'x', label: '<script>alert(1)</script>', icon: 'point', title: 'a" onfocus="alert(1)' }],
    })
    expect(html).not.toContain('<script>')
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).toContain('title="a&quot; onfocus=&quot;alert(1)"')
  })
})

describe('renderViewerToolDrawer', () => {
  const panes = [
    { id: 'view', title: '视图', content: '<p>view</p>' },
    { id: 'tools', title: '工具', subtitle: '辅助操作', content: '<p>tools</p>' },
  ]

  it('renders an open drawer with the active pane, header and ARIA state', () => {
    const html = renderViewerToolDrawer({ id: 'drawer', label: '工具面板', open: true, activePane: 'tools', panes })
    expect(html).toContain('class="tool-drawer open"')
    expect(html).toContain('role="dialog"')
    expect(html).toContain('aria-hidden="false"')
    expect(html).toContain('aria-labelledby="drawerTitle"')
    expect(html).toContain('class="viewer-drawer-title" id="drawerTitle">工具')
    expect(html).toContain('class="viewer-drawer-sub" id="drawerSubtitle">辅助操作')
    expect(html).toContain('data-tool-pane="tools"')
    expect(html).toContain('data-drawer-close="true"')
    expect(html).toMatch(/class="tool-pane active"[^>]*data-tool-pane="tools"[^>]*aria-hidden="false"/)
  })

  it('renders a closed drawer and escapes titles and subtitles', () => {
    const html = renderViewerToolDrawer({
      id: 'drawer',
      open: false,
      panes: [{ id: 'view', title: '<b>视图</b>', subtitle: '<img onerror="x">', content: '' }],
    })
    expect(html).toContain('class="tool-drawer"')
    expect(html).toContain('aria-hidden="true"')
    expect(html).not.toContain('<b>视图</b>')
    expect(html).toContain('&lt;b&gt;视图&lt;/b&gt;')
    expect(html).not.toContain('<img onerror')
    expect(html).toContain('&lt;img onerror=&quot;x&quot;&gt;')
  })
})
