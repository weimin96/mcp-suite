import { describe, expect, it } from 'vitest'
import { viewerButton, viewerFileUpload, viewerIcon, viewerMenuButton, viewerToolButton } from './viewer-ui.js'

describe('viewer-ui', () => {
  it('uses one SVG icon system instead of text glyphs', () => {
    const icon = viewerIcon('layers')
    expect(icon).toContain('<svg')
    expect(icon).toContain('viewBox="0 0 16 16"')
    expect(icon).toContain('stroke="currentColor"')
  })

  it('renders shared button variants with accessible labels', () => {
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

    const fallback = viewerButton({
      label: '导出 PNG',
      icon: 'download',
    })
    expect(fallback).toContain('data-tooltip="导出 PNG"')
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
    expect(upload).toContain('id="assetFileName"')
    expect(upload).toContain('data-tooltip="选择文件：上传 SHP 压缩包"')
  })
})
