/**
 * Transitional MCP Apps wrapper for the existing Cesium runtime viewer.
 *
 * The MCP App owns only the standards-based host lifecycle. The mature viewer
 * remains served by the runtime and is embedded as a nested frame so the
 * current WebSocket/session implementation keeps working during migration.
 * Once the viewer itself speaks MCP Apps, this wrapper can disappear without
 * changing the server-side ui:// contract.
 */
export function getCesiumMcpAppHtml(options: {
  viewerOrigin: string
  sessionId: string
  parentToken: string
}): string {
  const viewerOrigin = JSON.stringify(options.viewerOrigin).replace(/</g, '\\u003c')
  const sessionId = JSON.stringify(options.sessionId).replace(/</g, '\\u003c')
  const parentToken = JSON.stringify(options.parentToken).replace(/</g, '\\u003c')

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Cesium</title>
  <style>
    html,body,#viewer{width:100%;height:100%;margin:0;border:0;background:#0a0e17}
    body{overflow:hidden}
    #hostError{position:fixed;left:12px;right:12px;bottom:12px;z-index:10;display:none;padding:8px 10px;border-radius:6px;background:#7f1d1d;color:#fff;font:12px/1.4 system-ui,sans-serif;box-shadow:0 4px 16px #0008}
  </style>
</head>
<body>
  <iframe id="viewer" title="Cesium" referrerpolicy="no-referrer"></iframe>
  <div id="hostError" role="alert"></div>
  <script>
  (function () {
    'use strict'
    var VIEWER_ORIGIN = ${viewerOrigin}
    var SESSION_ID = ${sessionId}
    var PARENT_TOKEN = ${parentToken}
    var viewer = document.getElementById('viewer')
    var nextId = 1
    var pending = Object.create(null)
    var clearFeedbackRevision = 0
    var feedbackCommandRevision = 0
    var viewerLoaded = false
    var pendingViewerCommands = []
    var REQUEST_TIMEOUT_MS = 10000
    var hostError = document.getElementById('hostError')

    function post(message) {
      window.parent.postMessage(message, '*')
    }

    function request(method, params) {
      var id = nextId++
      return new Promise(function (resolve, reject) {
        var timer = setTimeout(function () {
          delete pending[id]
          reject(new Error(method + ' 请求超时'))
        }, REQUEST_TIMEOUT_MS)
        pending[id] = { resolve: resolve, reject: reject, timer: timer }
        try {
          post({ jsonrpc: '2.0', id: id, method: method, params: params || {} })
        } catch (error) {
          clearTimeout(timer)
          delete pending[id]
          reject(error)
        }
      })
    }

    function reportHostError(error) {
      if (!hostError) return
      hostError.textContent = error && error.message ? error.message : String(error)
      hostError.style.display = 'block'
    }

    function notify(method, params) {
      post({ jsonrpc: '2.0', method: method, params: params || {} })
    }

    function mountViewer() {
      var url = new URL('/', VIEWER_ORIGIN)
      url.searchParams.set('session', SESSION_ID)
      url.searchParams.set('parentTransport', 'mcp-app')
      var fragment = new URLSearchParams()
      fragment.set('parentToken', PARENT_TOKEN)
      url.hash = fragment.toString()
      viewer.src = url.toString()
    }

    function compactCoordinate(value) {
      return Number(Number(value).toFixed(6))
    }

    function formatMapReference(message) {
      var note = message && message.note
      if (!note || typeof note.text !== 'string') return null
      var lines = ['处理要求：' + note.text]
      var selection = note.selection
      if (selection && selection.kind === 'bbox' && Array.isArray(selection.bbox)) {
        lines.push('范围：矩形 ' + JSON.stringify(selection.bbox.map(compactCoordinate)))
      } else if (selection && selection.kind === 'polygon') {
        var polygonPointCount = Array.isArray(selection.polygon)
          ? selection.polygon.length
          : Number(selection.pointCount || 0)
        lines.push('范围：多边形（' + polygonPointCount + ' 个顶点，完整几何请调用 getSelection 获取 typed ResourceLink）')
      } else if (typeof note.selectionId === 'string' && note.selectionId) {
        lines.push('选区 ID：' + note.selectionId)
      }
      if (typeof note.selectionId === 'string' && note.selectionId && !lines.some(function (line) {
        return line.indexOf('选区 ID：') === 0
      })) {
        lines.push('选区 ID：' + note.selectionId)
      }
      if (selection && typeof selection.bufferMeters === 'number') {
        lines.push('缓冲距离：' + selection.bufferMeters + ' 米')
      }
      var point = note.point
      if (
        point &&
        typeof point.longitude === 'number' &&
        isFinite(point.longitude) &&
        typeof point.latitude === 'number' &&
        isFinite(point.latitude)
      ) {
        lines.push(
          '位置：经度 ' + compactCoordinate(point.longitude) +
          '，纬度 ' + compactCoordinate(point.latitude) +
          '（WGS84）'
        )
      }
      var feature = note.feature
      if (feature && typeof feature === 'object') {
        var featureTitle = feature.name || feature.entityId || '未命名要素'
        lines.push('要素：' + featureTitle + (feature.type ? '（' + feature.type + '）' : ''))
        if (feature.layerName || feature.layerId) {
          lines.push('图层：' + (feature.layerName || feature.layerId))
        }
        if (feature.entityId) lines.push('要素 ID：' + feature.entityId)
        if (
          feature.position &&
          typeof feature.position.longitude === 'number' &&
          isFinite(feature.position.longitude) &&
          typeof feature.position.latitude === 'number' &&
          isFinite(feature.position.latitude)
        ) {
          lines.push(
            '要素位置：经度 ' + compactCoordinate(feature.position.longitude) +
            '，纬度 ' + compactCoordinate(feature.position.latitude) +
            '（WGS84）'
          )
        }
        var properties = feature.properties
        if (properties && typeof properties === 'object') {
          var pairs = []
          Object.keys(properties).slice(0, 12).forEach(function (key) {
            var value = properties[key]
            if (value === undefined) return
            var text = typeof value === 'string' ? value : JSON.stringify(value)
            if (text.length > 160) text = text.slice(0, 157) + '…'
            var safeKey = String(key)
            if (safeKey.length > 80) safeKey = safeKey.slice(0, 77) + '…'
            pairs.push(safeKey + '=' + text)
          })
          if (pairs.length) {
            lines.push('要素属性：' + pairs.join('；') + (feature.truncated ? '（已截断）' : ''))
          }
        }
      }
      var measurement = note.measurement
      if (
        measurement &&
        typeof measurement === 'object' &&
        typeof measurement.value === 'number' &&
        typeof measurement.unit === 'string'
      ) {
        lines.push(
          (measurement.mode === 'area' ? '测量面积：' : '测量距离：') +
          measurement.value + ' ' + measurement.unit
        )
        if (Array.isArray(measurement.positions) && measurement.positions.length) {
          var compactPositions = measurement.positions.slice(0, 24).map(function (item) {
            return '[' + compactCoordinate(item[0]) + ',' + compactCoordinate(item[1]) + ']'
          })
          var positionCount = Number(measurement.positionCount || measurement.positions.length)
          lines.push('测量路径：' + compactPositions.join(' → ') + (positionCount > compactPositions.length ? ' …（共 ' + positionCount + ' 个点）' : ''))
        }
      }
      var spatialQuery = note.spatialQuery
      if (spatialQuery && typeof spatialQuery === 'object') {
        if (spatialQuery.operation === 'selection-summary') {
          lines.push('空间操作：统计当前选区')
        } else if (spatialQuery.operation === 'nearest') {
          lines.push('空间操作：查询最近 ' + Number(spatialQuery.limit || 5) + ' 个相关要素')
        } else {
          lines.push('空间操作：查询周边相关要素')
        }
        if (
          spatialQuery.point &&
          typeof spatialQuery.point.longitude === 'number' &&
          typeof spatialQuery.point.latitude === 'number'
        ) {
          lines.push(
            '查询中心：经度 ' + compactCoordinate(spatialQuery.point.longitude) +
            '，纬度 ' + compactCoordinate(spatialQuery.point.latitude) +
            '（WGS84）'
          )
        }
        if (typeof spatialQuery.radiusMeters === 'number' && spatialQuery.radiusMeters > 0) {
          lines.push('查询半径：' + spatialQuery.radiusMeters + ' 米')
        }
        if (spatialQuery.sourceFeature && typeof spatialQuery.sourceFeature === 'object') {
          var source = spatialQuery.sourceFeature
          lines.push('查询来源要素：' + (source.name || source.entityId || '未命名要素'))
          if (source.layerName || source.layerId) {
            lines.push('来源图层：' + (source.layerName || source.layerId))
          }
          if (source.entityId) lines.push('来源要素 ID：' + source.entityId)
        }
      }
      var asset = note.asset
      if (asset && typeof asset.assetId === 'string' && asset.assetId) {
        lines.push('数据文件：' + (typeof asset.name === 'string' && asset.name ? asset.name : asset.assetId))
        lines.push('Asset ID：' + asset.assetId)
        if (typeof asset.layerId === 'string' && asset.layerId) lines.push('图层 ID：' + asset.layerId)
        if (typeof asset.resourceUri === 'string' && asset.resourceUri) {
          lines.push('完整几何资源：' + asset.resourceUri + '（需要完整数据时先调用 getMapAssetResource 获取 typed ResourceLink）')
        }
        var metadata = asset.metadata
        if (metadata && typeof metadata === 'object') {
          var meta = []
          if (typeof metadata.featureCount === 'number') meta.push('要素 ' + metadata.featureCount)
          if (typeof metadata.crs === 'string' && metadata.crs) meta.push('CRS ' + metadata.crs)
          if (Array.isArray(metadata.geometryTypes) && metadata.geometryTypes.length) {
            meta.push('几何 ' + metadata.geometryTypes.join('/'))
          }
          if (meta.length) lines.push('数据摘要：' + meta.join(' · '))
        }
      }
      return lines.join('\\n')
    }

    function postViewerCommand(payload) {
      if (!viewer.contentWindow) return
      viewer.contentWindow.postMessage(Object.assign({
        version: 1,
        sessionId: SESSION_ID,
        parentToken: PARENT_TOKEN,
      }, payload), '*')
    }

    function sendViewerCommand(payload) {
      if (!viewerLoaded) {
        pendingViewerCommands.push(payload)
        if (pendingViewerCommands.length > 64) pendingViewerCommands.shift()
        return
      }
      postViewerCommand(payload)
    }

    viewer.addEventListener('load', function () {
      viewerLoaded = true
      var commands = pendingViewerCommands.splice(0)
      commands.forEach(postViewerCommand)
    })

    window.addEventListener('message', function (event) {
      if (event.source === viewer.contentWindow) {
        var child = event.data
        if (!child || typeof child !== 'object') return
        if (child.parentToken !== PARENT_TOKEN || child.sessionId !== SESSION_ID || child.version !== 1) return
        if (child.type === 'cesium-mcp.add-to-draft' || child.type === 'cesium-mcp.send-to-ai') {
          var text = formatMapReference(child)
          if (!text) return
          notify('x-cesium/map-reference', {
            sessionId: SESSION_ID,
            noteId: child.note && child.note.id,
            text: text
          })
          request('ui/message', {
            role: 'user',
            content: [{ type: 'text', text: text }]
          }).catch(reportHostError)
          return
        }
        if (child.type === 'cesium-mcp.open-panel') {
          request('ui/request-display-mode', { mode: 'inline' }).catch(reportHostError)
          return
        }
        if (child.type === 'cesium-mcp.artifact-created' && child.artifact) {
          notify('x-cesium/artifact-created', {
            sessionId: SESSION_ID,
            artifact: child.artifact
          })
        }
        return
      }
      if (event.source !== window.parent) return
      var message = event.data
      if (!message || message.jsonrpc !== '2.0') return
      if (message.id != null && pending[message.id]) {
        var waiter = pending[message.id]
        delete pending[message.id]
        clearTimeout(waiter.timer)
        if (message.error) waiter.reject(new Error(message.error.message || 'MCP App request failed'))
        else waiter.resolve(message.result)
      }
      if (message.method === 'ui/notifications/host-context-changed') {
        var params = message.params || {}
        var cesium = params.cesium
        var revision = cesium && Number(cesium.clearMapFeedbackRevision || 0)
        if (revision > clearFeedbackRevision) {
          clearFeedbackRevision = revision
          sendViewerCommand({ type: 'cesium-mcp.clear-map-feedback' })
        }
        var commands = cesium && Array.isArray(cesium.feedbackCommands)
          ? cesium.feedbackCommands
          : []
        commands.forEach(function (command) {
          if (!command || typeof command !== 'object') return
          var commandRevision = Number(command.revision || 0)
          if (!Number.isFinite(commandRevision) || commandRevision <= feedbackCommandRevision) return
          feedbackCommandRevision = commandRevision
          if (command.type === 'remove-reference' && typeof command.noteId === 'string' && command.noteId) {
            sendViewerCommand({
              type: 'cesium-mcp.remove-map-reference',
              noteId: command.noteId
            })
          }
        })
      }
    })

    request('ui/initialize', {
      protocolVersion: '2026-01-26',
      appCapabilities: {},
      appInfo: { name: 'cesium-mcp-viewer', version: '1.0.0' }
    }).then(function () {
      notify('ui/notifications/initialized', {})
      mountViewer()
    }).catch(function (error) {
      document.body.textContent = error && error.message ? error.message : String(error)
    })
  })()
  </script>
</body>
</html>`
}
