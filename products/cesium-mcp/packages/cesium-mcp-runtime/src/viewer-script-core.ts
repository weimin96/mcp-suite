/**
 * Drawer positioning shared by openToolPanel and viewport changes. Kept as a
 * separate script section so its DOM behavior can be tested without booting Cesium.
 */
export const VIEWER_TOOL_PANEL_POSITION_SCRIPT = `  function positionToolPanel() {
    if (!toolDrawer || !activeTool) return
    var trigger = document.querySelector('[data-tool="' + activeTool + '"]')
    if (!trigger) return
    var rect = trigger.getBoundingClientRect()
    var drawerWidth = toolDrawer.offsetWidth || 280
    var viewportWidth = window.innerWidth || document.documentElement.clientWidth || 0
    var maxLeft = Math.max(10, viewportWidth - drawerWidth - 10)
    var left = Math.max(10, Math.min(rect.left, maxLeft))
    toolDrawer.style.left = left + 'px'
  }

  function scheduleToolPanelPosition() {
    if (!toolDrawer || !toolDrawer.classList.contains('open')) return
    if (typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(positionToolPanel)
      return
    }
    positionToolPanel()
  }

  window.addEventListener('resize', scheduleToolPanelPosition)
  window.addEventListener('orientationchange', scheduleToolPanelPosition)
`

/** Embedded Viewer runtime: core section. */
export const VIEWER_CORE_SCRIPT = `  var HISTORY_PREVIEW_ID = new URLSearchParams(location.search).get('historyPreview')
  if (HISTORY_PREVIEW_ID) document.body.classList.add('history-readonly')
  // ---------- 默认视野 ----------
  // 打开就是深圳市域全貌；中国全图保留为快捷操作（China overview）。
  var CHINA_WEST = 73
  var CHINA_EAST = 136
  var CHINA_SOUTH = 17
  var CHINA_NORTH = 54
  // 深圳市域（不含深汕特别合作区）的经纬范围，取自深圳政府在线「地理」页：
  // 东经 113°43′~114°38′、北纬 22°24′~22°52′（同一来源称东西长 92km、南北窄 44km）。
  // 深汕特别合作区在汕尾境内、距市域约 90km，并进来会把取景框撑到看不出是深圳，故排除。
  var SZ_WEST = 113.7167
  var SZ_EAST = 114.6333
  var SZ_SOUTH = 22.4
  var SZ_NORTH = 22.8667
  var VIEW_MARGIN = 0.04

  /**
   * 取景框：顶部工具栏不再占用地图横向空间，因此只需要给范围四周留少量余量。
   */
  function visibleBounds(west, south, east, north) {
    var margin = (east - west) * VIEW_MARGIN
    var latMargin = (north - south) * VIEW_MARGIN
    return Cesium.Rectangle.fromDegrees(west - margin, south - latMargin, east + margin, north + latMargin)
  }

  function shenzhenBounds() { return visibleBounds(SZ_WEST, SZ_SOUTH, SZ_EAST, SZ_NORTH) }
  function chinaBounds() { return visibleBounds(CHINA_WEST, CHINA_SOUTH, CHINA_EAST, CHINA_NORTH) }

  var $ = function (id) { return document.getElementById(id) }
  var bootEl = $('boot')
  var logEl = $('log')
  var layerListEl = $('layerList')
  var layerCountEl = $('layerCount')
  var resultEl = $('selResult')
  var hintEl = $('selHint')
  var rectEl = $('rectOvl')
  var svgEl = $('ovl')
  var selectionSvgEl = $('selectionOvl')
  var finishBtn = $('btnFinish')
  var assetStatusEl = $('assetStatus')
  var artifactStatusEl = $('artifactStatus')
  var artifactDownloadEl = $('artifactDownload')
  var noteStatusEl = $('noteStatus')
  var pillText = $('pillText')
  var connText = $('connText')
  var connChip = $('connChip')
  var toolDrawer = $('toolDrawer')
  var toolDrawerTitle = $('toolDrawerTitle')
  var toolDrawerSub = $('toolDrawerSub')
  var noteSelectionContext = $('noteSelectionContext')
  var noteSelectionStatus = $('noteSelectionStatus')
  var selectionBadge = $('selectionBadge')
  var annotationBar = $('annotationBar')
  var annotationInput = $('annotationInput')
  var annotationSubmit = $('annotationSubmit')
  var annotationContext = $('annotationContext')
  var annotationHeadingText = $('annotationHeadingText')
  var annotationFeatureDetails = $('annotationFeatureDetails')
  var noteMarkerCollection = null
  var noteMarkerHandler = null
  var annotationAnchorPoint = null
  var annotationGeoAnchor = null
  var noteRecords = []
  var editingNoteId = null
  var editingNoteAnchor = null
  var editingSelectionId = null
  var editingAssetContext = null
  var editingPointContext = null
  var editingFeatureContext = null
  var editingMeasurementContext = null
  var editingSpatialQueryContext = null
  var annotationRequiresSelection = false
  var selectionHandoffPending = false

  var TOOL_META = {
    draw: ['地图绘图', '在地图上绘制点、线和多边形'],
    select: ['范围选择', '在地图上框选空间范围'],
    measure: ['地图测量', '逐点测量距离或面积'],
    spatial: ['空间查询', '周边、最近或当前选区统计'],
    assets: ['数据文件', '上传 SHP 或导出当前地图内容'],
    more: ['更多工具', ''],
  }
  var activeTool = null

${VIEWER_TOOL_PANEL_POSITION_SCRIPT}

  function closeToolPanel() {
    activeTool = null
    if (toolDrawer) toolDrawer.classList.remove('open')
    if (toolDrawer) toolDrawer.classList.remove('select-mode')
    document.querySelectorAll('[data-tool]').forEach(function (button) { button.classList.remove('active') })
  }

  function openToolPanel(name) {
    if (!TOOL_META[name] || !toolDrawer) return
    activeTool = name
    toolDrawer.classList.add('open')
    toolDrawer.classList.toggle('select-mode', name === 'select')
    if (toolDrawerTitle) toolDrawerTitle.textContent = TOOL_META[name][0]
    if (toolDrawerSub) toolDrawerSub.textContent = TOOL_META[name][1]
    document.querySelectorAll('[data-tool-pane]').forEach(function (pane) {
      pane.classList.toggle('active', pane.getAttribute('data-tool-pane') === name)
    })
    document.querySelectorAll('[data-tool]').forEach(function (button) {
      button.classList.toggle('active', button.getAttribute('data-tool') === name)
    })
    positionToolPanel()
  }

  function selectionAnchor(selection) {
    if (!selection) return null
    if (selection.kind === 'bbox' && Array.isArray(selection.bbox)) {
      var west = selection.bbox[0]
      var east = selection.bbox[2]
      var eastAdjusted = east < west ? east + 360 : east
      var longitude = (west + eastAdjusted) / 2
      if (longitude > 180) longitude -= 360
      return [longitude, (selection.bbox[1] + selection.bbox[3]) / 2]
    }
    if (selection.kind === 'polygon' && Array.isArray(selection.polygon) && selection.polygon.length) {
      var lon = 0
      var lat = 0
      for (var i = 0; i < selection.polygon.length; i++) {
        lon += selection.polygon[i][0]
        lat += selection.polygon[i][1]
      }
      return [lon / selection.polygon.length, lat / selection.polygon.length]
    }
    return null
  }

  function assetAnchor(asset) {
    var bbox = asset && asset.metadata && asset.metadata.bbox
    if (!Array.isArray(bbox) || bbox.length !== 4) return null
    var west = Number(bbox[0])
    var south = Number(bbox[1])
    var east = Number(bbox[2])
    var north = Number(bbox[3])
    if (![west, south, east, north].every(isFinite)) return null
    var eastAdjusted = east < west ? east + 360 : east
    var longitude = (west + eastAdjusted) / 2
    if (longitude > 180) longitude -= 360
    return [longitude, (south + north) / 2]
  }

  function assetReferenceSnapshot(asset) {
    if (!asset || !asset.assetId) return null
    var metadata = asset.metadata || {}
    var compactMetadata = {}
    if (typeof metadata.featureCount === 'number') compactMetadata.featureCount = metadata.featureCount
    if (typeof metadata.crs === 'string') compactMetadata.crs = metadata.crs
    if (Array.isArray(metadata.geometryTypes)) compactMetadata.geometryTypes = metadata.geometryTypes.slice(0, 16)
    if (Array.isArray(metadata.bbox) && metadata.bbox.length === 4) {
      compactMetadata.bbox = metadata.bbox.map(function (value) {
        return Number(Number(value).toFixed(6))
      })
    }
    return {
      assetId: asset.assetId,
      layerId: asset.layerId || null,
      name: asset.name || null,
      format: asset.format || null,
      resourceUri: 'cesium://session/assets/' + encodeURIComponent(asset.assetId),
      metadata: compactMetadata,
    }
  }

  function annotationPointForAnchor(anchor) {
    if (!anchor || typeof Cesium === 'undefined' || !viewer) return null
    var cartesian = Cesium.Cartesian3.fromDegrees(anchor[0], anchor[1])
    var win = projectToWindow(cartesian)
    return win ? { x: win.x, y: win.y } : null
  }

  function updateAnnotationSubmitState() {
    if (!annotationSubmit || !annotationInput) return
    var valid = annotationInput.value.trim().length > 0 ||
      Boolean(annotationRequiresSelection && editingSelectionId) ||
      Boolean(editingSpatialQueryContext)
    annotationSubmit.disabled = !valid || selectionHandoffPending
    annotationInput.classList.toggle('required', !valid && document.activeElement === annotationInput)
  }

  // Embedded map panes can shrink after a note opens; keep its editor within the iframe.
  function keepAnnotationInViewport() {
    if (!annotationBar || !annotationBar.classList.contains('show')) return
    var x = parseFloat(annotationBar.style.left)
    var y = parseFloat(annotationBar.style.top)
    if (!isFinite(x)) x = 10
    if (!isFinite(y)) y = 62
    var maxX = Math.max(10, window.innerWidth - annotationBar.offsetWidth - 10)
    var maxY = Math.max(62, window.innerHeight - annotationBar.offsetHeight - 24)
    annotationBar.style.left = Math.max(10, Math.min(x, maxX)) + 'px'
    annotationBar.style.top = Math.max(62, Math.min(y, maxY)) + 'px'
  }

  function showAnnotationBar(point, note, assetContext, pointContext, featureContext, measurementContext, spatialQueryContext) {
    if (!annotationBar) return
    editingNoteId = note && note.id ? note.id : null
    editingAssetContext = assetContext || (note && note.assetId
      ? {
          assetId: note.assetId,
          layerId: note.layerId || null,
          name: note.assetName || null,
          format: note.assetFormat || null,
          metadata: note.assetMetadata || {},
        }
      : null)
    editingPointContext = pointContext || (
      note && note.anchor && !note.selectionId && !note.assetId
        ? { longitude: note.anchor[0], latitude: note.anchor[1] }
        : null
    )
    editingFeatureContext = featureContext || null
    editingMeasurementContext = measurementContext || null
    editingSpatialQueryContext = spatialQueryContext || null
    editingNoteAnchor = note && note.anchor
      ? note.anchor.slice()
      : editingAssetContext
        ? assetAnchor(editingAssetContext)
      : editingFeatureContext && editingFeatureContext.position
        ? [editingFeatureContext.position.longitude, editingFeatureContext.position.latitude]
      : editingMeasurementContext && editingMeasurementContext.anchor
        ? editingMeasurementContext.anchor.slice()
      : editingSpatialQueryContext && editingSpatialQueryContext.point
        ? [editingSpatialQueryContext.point.longitude, editingSpatialQueryContext.point.latitude]
      : editingPointContext
        ? [editingPointContext.longitude, editingPointContext.latitude]
      : annotationGeoAnchor
        ? annotationGeoAnchor.slice()
        : selectionAnchor(currentSelection)
    editingSelectionId = note && note.selectionId
      ? note.selectionId
      : editingAssetContext
        ? null
      : editingFeatureContext
        ? null
      : editingMeasurementContext
        ? null
      : editingSpatialQueryContext && editingSpatialQueryContext.selectionId
        ? editingSpatialQueryContext.selectionId
      : editingSpatialQueryContext
        ? null
      : editingPointContext
        ? null
      : currentSelection && currentSelection.selectionId
        ? currentSelection.selectionId
        : null
    annotationRequiresSelection = !editingNoteId && !editingAssetContext && !editingPointContext && !editingFeatureContext && !editingMeasurementContext && !editingSpatialQueryContext
    if (annotationRequiresSelection && !editingSelectionId) return

    annotationAnchorPoint = point || annotationPointForAnchor(editingNoteAnchor)
    annotationBar.classList.add('show')
    annotationBar.classList.toggle('global', !annotationAnchorPoint)
    annotationBar.classList.remove('anchor-right')
    var width = annotationBar.offsetWidth || 320
    var height = annotationBar.offsetHeight || 44
    var x
    var y
    if (annotationAnchorPoint) {
      if (annotationAnchorPoint.x + 15 + width <= window.innerWidth - 10) {
        x = annotationAnchorPoint.x + 15
      } else {
        x = annotationAnchorPoint.x - width - 15
        annotationBar.classList.add('anchor-right')
      }
      y = annotationAnchorPoint.y - height / 2
    } else {
      x = 20
      y = 63
    }
    x = Math.max(10, Math.min(x, window.innerWidth - width - 10))
    y = Math.max(62, Math.min(y, window.innerHeight - height - 24))
    annotationBar.style.left = x + 'px'
    annotationBar.style.top = y + 'px'
    if (annotationInput) {
      annotationInput.value = note && note.text ? note.text : ''
      annotationInput.placeholder = editingAssetContext
        ? '填写对这个 SHP 的处理要求，确认后加入下一次提问…'
        : editingPointContext
          ? Number(editingPointContext.longitude).toFixed(6) + ', ' + Number(editingPointContext.latitude).toFixed(6) + ' · 填写备注…'
        : editingFeatureContext
          ? '填写对这个要素的处理要求…'
        : editingMeasurementContext
          ? '填写对这个测量结果的处理要求…'
        : editingSpatialQueryContext
          ? '可补充要查询的对象，例如学校、人口或设施…'
        : '填写处理要求，确认后加入下一次提问…'
      annotationInput.classList.remove('required')
      updateAnnotationSubmitState()
      setTimeout(function () {
        annotationInput.focus()
        if (editingNoteId) annotationInput.select()
      }, 0)
    }
    if (annotationContext) {
      var contextLabel = ''
      if (editingAssetContext) {
        contextLabel = 'SHP · ' + (editingAssetContext.name || editingAssetContext.assetId || '数据')
      } else if (editingFeatureContext) {
        contextLabel = editingFeatureContext.name || editingFeatureContext.entityId || editingFeatureContext.type || '未命名'
      } else if (editingMeasurementContext) {
        contextLabel = (editingMeasurementContext.mode === 'area' ? '面积 · ' : '距离 · ') +
          editingMeasurementContext.value + ' ' + editingMeasurementContext.unit
      } else if (editingSpatialQueryContext) {
        if (editingSpatialQueryContext.operation === 'selection-summary') {
          contextLabel = '选区统计'
        } else if (editingSpatialQueryContext.operation === 'nearest') {
          contextLabel = '最近 ' + editingSpatialQueryContext.limit + ' 个'
        } else {
          contextLabel = '周边 · ' + editingSpatialQueryContext.radiusMeters + 'm'
        }
      } else if (editingPointContext) {
        contextLabel = Number(editingPointContext.longitude).toFixed(5) + ', ' + Number(editingPointContext.latitude).toFixed(5)
      } else if (editingSelectionId && currentSelection) {
        contextLabel = currentSelection.kind === 'bbox' ? '矩形范围' : '多边形范围'
      }
      annotationContext.textContent = contextLabel
      annotationContext.title = contextLabel
      annotationContext.classList.toggle('show', Boolean(contextLabel))
    }
    if (annotationHeadingText) annotationHeadingText.textContent = editingFeatureContext ? '要素信息' : '地图备注'
    if (annotationBar) annotationBar.classList.toggle('inspecting', Boolean(editingFeatureContext))
    if (annotationFeatureDetails) {
      annotationFeatureDetails.replaceChildren()
      annotationFeatureDetails.classList.toggle('show', Boolean(editingFeatureContext))
      if (editingFeatureContext) {
        var details = editingFeatureContext
        function fieldRow(key, raw, container) {
          if (raw === undefined) return
          var row = document.createElement('div')
          row.className = 'annotation-feature-row'
          var label = document.createElement('span')
          label.className = 'annotation-feature-key'
          label.textContent = key
          var value = document.createElement('span')
          value.className = 'annotation-feature-value annotation-feature-long'
          value.textContent = raw === null ? '—' : typeof raw === 'object' ? JSON.stringify(raw) : String(raw)
          row.appendChild(label)
          row.appendChild(value)
          container.appendChild(row)
        }
        function featureSection(title, values, collapsed) {
          if (!values || !Object.keys(values).length) return
          var section = collapsed ? document.createElement('details') : document.createElement('div')
          if (collapsed) {
            var summary = document.createElement('summary')
            summary.className = 'annotation-feature-group-title'
            summary.textContent = title + ' (' + Object.keys(values).length + ')'
            section.appendChild(summary)
          } else {
            var heading = document.createElement('div')
            heading.className = 'annotation-feature-group-title'
            heading.textContent = title
            section.appendChild(heading)
          }
          Object.keys(values).forEach(function (key) { fieldRow(key, values[key], section) })
          annotationFeatureDetails.appendChild(section)
        }
        var basic = {}
        if (details.type) basic['几何类型'] = details.type
        if (details.position) {
          basic['坐标'] = [details.position.longitude, details.position.latitude]
            .map(function (value) { return Number(value).toFixed(6) }).join(', ')
        }
        featureSection('基本信息', basic, false)
        featureSection('业务属性', details.displayProperties || details.properties || {}, false)
        featureSection('图形属性', details.graphicProperties, true)
        if (details.description) featureSection('描述', { 内容: details.description }, true)
        if (details.displayTruncated) fieldRow('提示', '部分字段超出接口返回上限，已截断', annotationFeatureDetails)
      }
    }
    keepAnnotationInViewport()
    renderNoteMarkers()
  }

  function hideAnnotationBar() {
    annotationAnchorPoint = null
    annotationGeoAnchor = null
    editingNoteId = null
    editingNoteAnchor = null
    editingSelectionId = null
    editingAssetContext = null
    editingPointContext = null
    editingFeatureContext = null
    editingMeasurementContext = null
    editingSpatialQueryContext = null
    annotationRequiresSelection = false
    if (annotationBar) {
      annotationBar.classList.remove('show')
      annotationBar.classList.remove('inspecting')
    }
    if (annotationInput) annotationInput.classList.remove('required')
    if (annotationContext) {
      annotationContext.textContent = ''
      annotationContext.classList.remove('show')
    }
    if (annotationHeadingText) annotationHeadingText.textContent = '地图备注'
    if (annotationFeatureDetails) {
      annotationFeatureDetails.replaceChildren()
      annotationFeatureDetails.classList.remove('show')
    }
    renderNoteMarkers()
  }

  function removeNoteRecord(noteId) {
    noteRecords = noteRecords.filter(function (note) { return note.id !== noteId })
    renderNoteMarkers()
    return sendSessionEvent('note.deleted', { noteId: noteId }).catch(function (err) {
      log('error', '删除地图备注失败：' + (err && err.message ? err.message : String(err)))
    })
  }

  function cancelAnnotation() {
    var noteId = editingNoteId
    var selectionId = editingSelectionId
    if (editingAssetContext && !noteId) {
      hideAnnotationBar()
      return
    }
    if (editingPointContext && !noteId) {
      hideAnnotationBar()
      return
    }
    if (editingFeatureContext && !noteId) {
      hideAnnotationBar()
      return
    }
    if (editingMeasurementContext && !noteId) {
      clearActiveMeasurement()
      hideAnnotationBar()
      return
    }
    if (editingSpatialQueryContext && !noteId) {
      clearActiveSpatialQuery()
      hideAnnotationBar()
      return
    }
    var shouldClearSelection = Boolean(currentSelection && (!selectionId || currentSelection.selectionId === selectionId))
    if (noteId) {
      removeNoteRecord(noteId).then(function () {
        if (shouldClearSelection) clearSelection()
        else hideAnnotationBar()
      })
      return
    }
    if (currentSelection) {
      clearSelection()
      return
    }
    hideAnnotationBar()
  }

  function upsertNoteRecord(note) {
    var index = noteRecords.findIndex(function (item) { return item.id === note.id })
    if (index >= 0) noteRecords[index] = note
    else noteRecords.push(note)
    renderNoteMarkers()
  }

  function restoreNoteRecords(notes) {
    noteRecords = Array.isArray(notes)
      ? notes.filter(function (note) {
          return note && note.id && note.text && Array.isArray(note.anchor) && note.anchor.length === 2
        }).map(function (note) {
          return {
            id: note.id,
            text: note.text,
            selectionId: note.selectionId || null,
            assetId: note.assetId || null,
            layerId: note.layerId || null,
            anchor: note.anchor.slice(),
          }
        })
      : []
    renderNoteMarkers()
  }

  function renderNoteMarkers() {
    if (!viewer || typeof Cesium === 'undefined') return
    if (!noteMarkerCollection) {
      noteMarkerCollection = viewer.scene.primitives.add(new Cesium.BillboardCollection())
    }
    if (!noteMarkerHandler) {
      noteMarkerHandler = new Cesium.ScreenSpaceEventHandler(viewer.scene.canvas)
      noteMarkerHandler.setInputAction(function (movement) {
        if (selMode !== 'none') return
        var picked = viewer.scene.pick(movement.position)
        var markerId = picked && (picked.id || (picked.primitive && picked.primitive.id))
        if (!markerId || !markerId.__cesiumMcpNoteMarker) return
        var note = noteRecords.find(function (item) { return item.id === markerId.noteId })
        if (!note) return
        showAnnotationBar({ x: movement.position.x, y: movement.position.y }, note)
      }, Cesium.ScreenSpaceEventType.LEFT_CLICK)
    }
    noteMarkerCollection.removeAll()
    for (var i = 0; i < noteRecords.length; i++) {
      var note = noteRecords[i]
      noteMarkerCollection.add({
        position: Cesium.Cartesian3.fromDegrees(note.anchor[0], note.anchor[1]),
        image: createNoteMarkerImage(i + 1, editingNoteId === note.id),
        width: 26,
        height: 26,
        verticalOrigin: Cesium.VerticalOrigin.CENTER,
        horizontalOrigin: Cesium.HorizontalOrigin.CENTER,
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
        id: { __cesiumMcpNoteMarker: true, noteId: note.id },
      })
    }
    viewer.scene.requestRender()
  }

  function createNoteMarkerImage(number, active) {
    var dpr = Math.min(window.devicePixelRatio || 1, 2)
    var size = Math.round(30 * dpr)
    var canvas = document.createElement('canvas')
    canvas.width = size
    canvas.height = size
    var ctx = canvas.getContext('2d')
    var center = size / 2
    ctx.beginPath()
    ctx.arc(center, center, center - 2 * dpr, 0, Math.PI * 2)
    ctx.fillStyle = active ? '#111827' : '#2f7df6'
    ctx.fill()
    ctx.lineWidth = 2 * dpr
    ctx.strokeStyle = '#ffffff'
    ctx.stroke()
    ctx.fillStyle = '#ffffff'
    ctx.font = '600 ' + Math.round(11 * dpr) + 'px sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(String(number), center, center + 0.5 * dpr)
    return canvas
  }

  function updateNoteSelectionState() {
    var bound = Boolean(currentSelection && currentSelection.selectionId)
    if (selectionBadge) selectionBadge.classList.toggle('on', bound)
    if (noteSelectionContext) noteSelectionContext.classList.toggle('bound', bound)
    if (!noteSelectionStatus) return
    if (!bound) {
      noteSelectionStatus.textContent = '未选择地图范围，备注将作为全局地图上下文保存。'
      return
    }
    var kind = currentSelection.kind === 'bbox' ? '矩形范围' : '多边形范围'
    noteSelectionStatus.textContent = '已绑定当前' + kind + '；备注会和这个选区一起进入地图上下文。'
  }

  function bootMsg(text) { var el = $('bootMsg'); if (el) el.textContent = text }
  function bootFail(text) {
    if (bootEl) bootEl.classList.add('failed')
    bootMsg(text)
  }
  function bootDone() {
    if (!bootEl) return
    bootEl.classList.add('done')
    setTimeout(function () { bootEl.style.display = 'none' }, 460)
  }

  function log(kind, text) {
    if (!logEl) return
    var row = document.createElement('div')
    row.className = 'log-row ' + kind
    var time = document.createElement('span')
    time.className = 'log-time'
    time.textContent = new Date().toLocaleTimeString('en-GB', { hour12: false })
    var body = document.createElement('span')
    body.className = 'log-body'
    body.textContent = text
    row.appendChild(time)
    row.appendChild(body)
    logEl.appendChild(row)
    logEl.scrollTop = logEl.scrollHeight
    while (logEl.children.length > 160) logEl.removeChild(logEl.firstChild)
  }

  function setHint(text) {
    if (!hintEl) return
    hintEl.textContent = text
    hintEl.classList.toggle('show', Boolean(text) && text !== '空闲')
  }

  function setStatus(state) {
    var status = {
      connecting: ['连接中', 'connecting'],
      'socket-open': ['已连接，就绪未确认', ''],
      restoring: ['恢复中', 'connecting'],
      ready: ['已就绪', 'connected'],
      failed: ['恢复失败', 'disconnected'],
      disconnected: ['已断开', 'disconnected'],
      replaced: ['会话已被接管', 'disconnected'],
      restricted: ['连接受限', 'disconnected'],
      connected: ['已连接', 'connected'],
    }[state]
    var label = status[0], tone = status[1]
    var d1 = $('dot'), d2 = $('dot2')
    if (d1) d1.className = 'dot ' + tone
    if (d2) d2.className = 'dot ' + tone
    if (pillText) pillText.textContent = label
    if (connText) connText.textContent = label
    if (connChip) { connChip.className = 'chip ' + tone; connChip.textContent = label }
  }

  var sessLabel = $('sessionLabel')
  if (sessLabel) sessLabel.textContent = '会话：' + SESSION

  // ---------- 1. 依赖守卫 ----------
  if (typeof Cesium === 'undefined') {
    bootFail('CesiumJS 加载失败。请检查网络或代理设置后重新加载页面。')
    return
  }

  // ---------- 2. 场景初始化 ----------
  // 天地图矢量与中文注记优先；没有天地图 Token 时使用 OSM。
  // 下面始终保留 Cesium 网格作为瓦片不可达时的视觉兜底。
  var DEFAULT_TILE_URL = TDT_TOKEN
    ? 'https://t{s}.tianditu.gov.cn/vec_w/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=vec&STYLE=default&TILEMATRIXSET=w&FORMAT=tiles&TILECOL={x}&TILEROW={y}&TILEMATRIX={z}&tk=' + encodeURIComponent(TDT_TOKEN)
    : 'https://tile.openstreetmap.org/{z}/{x}/{y}.png'
  var DEFAULT_TDT_LABEL_URL = 'https://t{s}.tianditu.gov.cn/cva_w/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=cva&STYLE=default&TILEMATRIXSET=w&FORMAT=tiles&TILECOL={x}&TILEROW={y}&TILEMATRIX={z}&tk=' + encodeURIComponent(TDT_TOKEN)
  var TDT_SUBDOMAINS = ['0', '1', '2', '3', '4', '5', '6', '7']

  var viewer
  try {
    if (TOK) Cesium.Ion.defaultAccessToken = TOK
    var options = {
      baseLayerPicker: false,
      geocoder: false,
      homeButton: false,
      sceneModePicker: false,
      navigationHelpButton: false,
      animation: false,
      timeline: false,
      fullscreenButton: false,
      infoBox: false,
      selectionIndicator: false,
      shouldAnimate: false,
      contextOptions: { webgl: { preserveDrawingBuffer: true } },
    }
    // Cesium Ion Token 只决定是否加载世界地形；底图始终遵循天地图 / OSM 配置。
    options.baseLayer = false
    if (TOK) {
      options.terrain = Cesium.Terrain.fromWorldTerrain()
    }

    viewer = new Cesium.Viewer('c', options)
    viewer.scene.backgroundColor = Cesium.Color.fromCssColorString('#0a0e17')
    if (viewer.scene.globe) viewer.scene.globe.baseColor = Cesium.Color.fromCssColorString('#223047')
    if (viewer.scene.skyBox) viewer.scene.skyBox.show = false
    if (viewer.scene.screenSpaceCameraController) {
      viewer.scene.screenSpaceCameraController.inertiaSpin = 0
      viewer.scene.screenSpaceCameraController.inertiaTranslate = 0
      viewer.scene.screenSpaceCameraController.inertiaZoom = 0
    }
    viewer.imageryLayers.addImageryProvider(new Cesium.GridImageryProvider({
        color: Cesium.Color.fromCssColorString('#2f5480'),
        glowColor: Cesium.Color.fromCssColorString('#0d1726'),
        backgroundColor: Cesium.Color.fromCssColorString('#172235'),
        cells: 4,
    }))
    viewer.imageryLayers.addImageryProvider(new Cesium.UrlTemplateImageryProvider({
      url: DEFAULT_TILE_URL,
      subdomains: TDT_TOKEN ? TDT_SUBDOMAINS : undefined,
      maximumLevel: TDT_TOKEN ? 18 : 19,
      credit: new Cesium.Credit(TDT_TOKEN ? '天地图' : '© OpenStreetMap contributors'),
    }))
    if (TDT_TOKEN) {
      viewer.imageryLayers.addImageryProvider(new Cesium.UrlTemplateImageryProvider({
        url: DEFAULT_TDT_LABEL_URL,
        subdomains: TDT_SUBDOMAINS,
        maximumLevel: 18,
        credit: new Cesium.Credit('天地图注记'),
      }))
    }
  } catch (err) {
    bootFail('地图查看器启动失败：' + (err && err.message ? err.message : String(err)))
    return
  }

  function configureCameraControls(mode) {
    var cc = viewer.scene.screenSpaceCameraController
    if (!cc) return
    cc.enableRotate = true
    cc.enableTranslate = true
    cc.enableZoom = true
    cc.enableTilt = mode === '3D'
    cc.enableLook = mode === '3D'
    cc.rotateEventTypes = Cesium.CameraEventType.LEFT_DRAG
    cc.translateEventTypes = Cesium.CameraEventType.LEFT_DRAG
    cc.zoomEventTypes = [Cesium.CameraEventType.WHEEL, Cesium.CameraEventType.PINCH]
    cc.tiltEventTypes = mode === '3D' ? Cesium.CameraEventType.RIGHT_DRAG : undefined
    cc.maximumTiltAngle = mode === '3D' ? Cesium.Math.toRadians(70) : undefined
  }

  function setPerspectiveBounds(bounds, headingDegrees, pitchDegrees) {
    viewer.camera.setView({ destination: bounds })
    var fitHeight = Math.max(1000, viewer.camera.positionCartographic.height)
    var center = Cesium.Rectangle.center(bounds)
    var target = Cesium.Cartesian3.fromRadians(center.longitude, center.latitude, 0)
    var heading = Cesium.Math.toRadians(headingDegrees === undefined ? 0 : headingDegrees)
    var pitch = Cesium.Math.toRadians(pitchDegrees === undefined ? -45 : pitchDegrees)
    var range = fitHeight * 0.48 / Math.max(0.2, Math.abs(Math.sin(pitch)))
    viewer.camera.lookAt(target, new Cesium.HeadingPitchRange(heading, pitch, range))
    viewer.camera.lookAtTransform(Cesium.Matrix4.IDENTITY)
  }

  configureCameraControls('3D')
  viewer.scene.canvas.addEventListener('contextmenu', function (event) { event.preventDefault() })

  // ---------- 3. 鼠标读数 ----------
  var coordEl = $('coords')
  var altEl = $('camAlt')

  function updateAlt() {
    if (!altEl) return
    var h = viewer.camera.positionCartographic.height
    altEl.textContent = '高度 ' + (h >= 1000 ? (h / 1000).toFixed(1) + ' km' : Math.round(h) + ' m')
  }

  var cursorHandler = new Cesium.ScreenSpaceEventHandler(viewer.scene.canvas)
  cursorHandler.setInputAction(function (movement) {
    var cartesian = viewer.camera.pickEllipsoid(movement.endPosition, viewer.scene.globe.ellipsoid)
    if (cartesian && coordEl) {
      var c = Cesium.Cartographic.fromCartesian(cartesian)
      coordEl.textContent = Cesium.Math.toDegrees(c.longitude).toFixed(4) + '°, ' + Cesium.Math.toDegrees(c.latitude).toFixed(4) + '°'
    }
    updateAlt()
  }, Cesium.ScreenSpaceEventType.MOUSE_MOVE)

  // 高度是相机自身的属性，开场就该有值 —— 让默认视野的高度直接读得出来，
  // 不必先拿鼠标在画布上划一下。坐标则必须等指针落到地球上才有意义，保持空。
  updateAlt()
  viewer.camera.changed.addEventListener(updateAlt)

  // ---------- 4. WebSocket 状态 ----------
  /**
   * 当前活跃连接。
   *
   * **这一节的位置是刻意的，别往下搬。** /bridge.js 是 <head> 里的阻塞脚本，
   * 页面加载到顶层代码时它必然已经就绪，于是 waitForBridge 会**同步**回调 ——
   * 也就是说 connect() 会在本文件剩下的顶层语句执行完之前就把 socket 建好。
   * 曾经把 var ws = null 写在启动序列之后，结果 connect() 建好 socket、脚本
   * 继续往下又把这一行执行了一遍，引用被重置为 null：页面显示 Connected、命令
   * 也收得到，但**回包一个字节都发不出去**，每个 AI 指令都要干等到 30 秒超时。
   */
  var ws = null
  var reconnectTimer = null
  var browserEventCounter = 0
  var browserEventRequestCounter = 0
  var pendingEventAcks = {}
  var EVENT_ACK_TIMEOUT_MS = 5000
  var pendingMapInteraction = null
  var layerUiStyles = {}
  var noteCounter = 0
  var latestArtifact = null
  // 启动默认视角的 moveEnd 可能晚于 WebSocket 建立。首次 restore/ready
  // 握手完成前禁止把这类启动事件写回 MapSession。
  var suppressViewSync = true
  var viewSyncAttached = false
  var userCameraInteractionPending = false
  var restoreGeneration = 0
  /**
   * 最近若干次断开的时间戳。
   *
   * 一个 session 在 runtime 里只能绑一个浏览器 —— 后来的连接会把先来的顶掉
   * （见 _setupWss 里"同名 session 已存在，关闭旧连接"那条日志）。于是两个页面
   * 同时用 session=default 时，两边会各按 3 秒的节奏重连、互相顶掉，形成永不
   * 收敛的乒乓。无脑重连在这里是错误的解法，所以 30 秒内断到第 4 次就停下来
   * 把原因说清楚，由人去开一个新的 session。
   */
  var recentCloses = []
  var FLAP_WINDOW_MS = 30000
  var FLAP_LIMIT = 4

  // ---------- 5. 等待 bridge bundle ----------
  var bridge = null
  waitForBridge(60, function (ready) {
    if (!ready) {
      bootFail('桥接组件加载失败。运行时服务应提供 /bridge.js，请检查浏览器控制台。')
      return
    }
    try {
      bridge = new CesiumMcpBridge.CesiumBridge(viewer)
    } catch (err) {
      bootFail('桥接组件无法连接地图查看器：' + (err && err.message ? err.message : String(err)))
      return
    }
    bootDone()
    log('info', '地图查看器已就绪 — 会话“' + SESSION + '”')
    setStatus('connecting')
    startConnection()
    refreshLayers()
  })

  function waitForBridge(tries, done) {
    if (typeof CesiumMcpBridge !== 'undefined') { done(true); return }
    if (tries <= 0) { done(false); return }
    setTimeout(function () { waitForBridge(tries - 1, done) }, 120)
  }

`
