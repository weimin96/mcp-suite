import { describe, expect, it } from 'vitest'

import { getCesiumMcpAppHtml } from './mcp-app-html.js'

function formatMapReference(message: unknown): string {
  const html = getCesiumMcpAppHtml({
    viewerOrigin: 'http://localhost:5174',
    sessionId: 'thread-app-a',
    parentToken: '0123456789abcdef0123456789abcdef',
  })
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? ''
  const start = script.indexOf('function compactCoordinate')
  const end = script.indexOf('function postViewerCommand')
  if (start < 0 || end <= start) throw new Error('map reference formatter not found')
  return new Function(
    'message',
    `${script.slice(start, end)}\nreturn formatMapReference(message)`,
  )(message) as string
}

describe('Cesium MCP App HTML', () => {
  it('emits syntactically valid bootstrap JavaScript', () => {
    const html = getCesiumMcpAppHtml({
      viewerOrigin: 'http://localhost:5174',
      sessionId: 'thread-app-a',
      parentToken: '0123456789abcdef0123456789abcdef',
    })
    const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1]

    expect(script).toBeTruthy()
    expect(() => new Function(script!)).not.toThrow()
  })

  it('mounts the configured Viewer origin instead of assuming the Runtime origin', () => {
    const html = getCesiumMcpAppHtml({
      viewerOrigin: 'http://localhost:5174',
      sessionId: 'thread-app-a',
      parentToken: '0123456789abcdef0123456789abcdef',
    })

    expect(html).toContain('var VIEWER_ORIGIN = "http://localhost:5174"')
    expect(html).toContain("new URL('/', VIEWER_ORIGIN)")
    expect(html).toContain("fragment.set('parentToken', PARENT_TOKEN)")
    expect(html).toContain('url.hash = fragment.toString()')
    expect(html).not.toContain("url.searchParams.set('parentToken', PARENT_TOKEN)")
    expect(html).toContain("lines.join('\\n')")
  })

  it('keeps polygon handoffs compact instead of copying every coordinate into ui/message', () => {
    const html = getCesiumMcpAppHtml({
      viewerOrigin: 'http://localhost:5174',
      sessionId: 'thread-app-a',
      parentToken: '0123456789abcdef0123456789abcdef',
    })

    expect(html).toContain("var polygonPointCount = Array.isArray(selection.polygon)")
    expect(html).toContain("polygonPointCount + ' 个顶点")
    expect(html).toContain('getSelection 获取 typed ResourceLink')
    expect(html).not.toContain('selection.polygon.map(function (point)')
    expect(html).toContain("lines.push('选区 ID：' + note.selectionId)")
    expect(html).toContain("'位置：经度 ' + compactCoordinate(point.longitude)")
    expect(html).toContain("'，纬度 ' + compactCoordinate(point.latitude)")
    expect(html).toContain("lines.push('要素：' + featureTitle")
    expect(html).toContain("measurement.mode === 'area' ? '测量面积：' : '测量距离：'")
    expect(html).toContain("measurement.positionCount || measurement.positions.length")
    expect(html).toContain("' …（共 ' + positionCount + ' 个点）'")
    expect(html).toContain("lines.push('空间操作：查询周边相关要素')")
    expect(html).toContain("'查询半径：' + spatialQuery.radiusMeters + ' 米'")
    expect(html).toContain("notify('x-cesium/map-reference'")
    expect(html).toContain("type: 'cesium-mcp.remove-map-reference'")
    expect(html).toContain("pendingViewerCommands.push(payload)")
    expect(html).toContain("viewer.addEventListener('load'")
    expect(html).toContain("feature.truncated ? '（已截断）' : ''")
  })

  it('formats uploaded map assets as compact references instead of copying GeoJSON', () => {
    const html = getCesiumMcpAppHtml({
      viewerOrigin: 'http://localhost:5174',
      sessionId: 'thread-app-a',
      parentToken: '0123456789abcdef0123456789abcdef',
    })

    expect(html).toContain("lines.push('Asset ID：' + asset.assetId)")
    expect(html).toContain("lines.push('图层 ID：' + asset.layerId)")
    expect(html).toContain('getMapAssetResource')
    expect(html).toContain("metadata.featureCount")
    expect(html).not.toContain('asset.geoJson')
  })

  it('keeps pathological feature attributes bounded before they enter the model draft', () => {
    const properties = Object.fromEntries(
      Array.from({ length: 100 }, (_, index) => [
        `${'very_long_property_name_'.repeat(8)}${index}`,
        'x'.repeat(2000),
      ]),
    )
    const text = formatMapReference({
      note: {
        text: '分析这个要素',
        feature: {
          entityId: 'feature-1',
          name: 'Large feature',
          type: 'polygon',
          properties,
          truncated: true,
        },
      },
    })

    expect(text).toContain('处理要求：分析这个要素')
    expect(text).toContain('要素属性：')
    expect(text).toContain('（已截断）')
    expect(text.length).toBeLessThan(3_500)
    expect(text).not.toContain('x'.repeat(500))
  })

  it('summarizes large polygon and measurement geometry instead of copying it into the draft', () => {
    const polygon = formatMapReference({
      note: {
        text: '分析范围',
        selectionId: 'selection-large',
        selection: {
          kind: 'polygon',
          pointCount: 50_000,
          bufferMeters: 500,
        },
      },
    })
    expect(polygon).toContain('多边形（50000 个顶点')
    expect(polygon).toContain('getSelection 获取 typed ResourceLink')
    expect(polygon).not.toContain('[[114')

    const measurement = formatMapReference({
      note: {
        text: '分析测量结果',
        measurement: {
          mode: 'distance',
          value: 1234.5,
          unit: 'm',
          positionCount: 10_000,
          positions: Array.from({ length: 24 }, (_, index) => [114 + index / 1000, 22.5]),
        },
      },
    })
    expect(measurement).toContain('共 10000 个点')
    expect(measurement.length).toBeLessThan(1_500)
  })
})
