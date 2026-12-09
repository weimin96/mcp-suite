/** Embedded Viewer runtime: mouse-authored GeoJSON geometry section. */
export const VIEWER_DRAWING_SCRIPT = `  // ---------- 鼠标绘图：一套草稿状态，服务端持久化为 GeoJSON ----------
  var drawCartesians = []
  var drawCursorWindow = null
  var drawingSaving = false
  var drawingRequestId = null

  function drawingMode() {
    return selMode === 'draw-point' || selMode === 'draw-line' || selMode === 'draw-polygon' || selMode === 'draw-edit'
  }

  function minimumDrawingVertices() {
    return selMode === 'draw-polygon' || (editingDrawing && editingDrawing.type === 'Polygon') ? 3
      : selMode === 'draw-line' || (editingDrawing && editingDrawing.type === 'LineString') ? 2 : 1
  }

  function resetDrawingDraft() {
    drawCartesians = []
    drawCursorWindow = null
    drawingRequestId = null
    resetEditingDraft()
  }

  function updateDrawingControls() {
    var actions = $('drawingActions')
    if (!actions) return
    actions.classList.toggle('show', drawingMode())
    var undo = $('drawingUndo')
    var finish = $('drawingFinish')
    var cancel = $('drawingCancel')
    if (undo) undo.disabled = drawingSaving || drawCartesians.length === 0
    if (finish) finish.disabled = drawingSaving || !drawingMode() || drawCartesians.length < minimumDrawingVertices()
    if (cancel) cancel.disabled = drawingSaving
    var editOps = $('drawingEditOps')
    if (editOps) {
      editOps.classList.toggle('show', selMode === 'draw-edit')
      editOps.querySelectorAll('[data-drawing-edit]').forEach(function (button) {
        button.disabled = drawingSaving || (editingDrawing && editingDrawing.type === 'Point' && button.getAttribute('data-drawing-edit') !== 'move')
        button.classList.toggle('active', button.getAttribute('data-drawing-edit') === drawingEditTool)
      })
    }
    var drawingName = $('drawName')
    var drawingColor = $('drawColor')
    if (drawingName) drawingName.disabled = selMode === 'draw-edit'
    if (drawingColor) drawingColor.disabled = selMode === 'draw-edit'
    if (finish) finish.textContent = selMode === 'draw-edit' ? '保存修改' : '完成绘图'
    if (undo) {
      undo.textContent = selMode === 'draw-edit' ? '撤销修改' : '撤销顶点'
      if (selMode === 'draw-edit') undo.disabled = drawingSaving || !drawingEditHistory.length
    }
  }

  function paintDrawingDraft() {
    if (!svgEl) return
    var points = []
    for (var i = 0; i < drawCartesians.length; i++) {
      var projected = projectToWindow(drawCartesians[i])
      if (projected) points.push([projected.x, projected.y])
    }
    var html = ''
    if (points.length) {
      var body = points.map(function (item) {
        return item[0].toFixed(1) + ',' + item[1].toFixed(1)
      }).join(' ')
      if (drawCursorWindow && selMode !== 'draw-point') {
        body += ' ' + drawCursorWindow.x.toFixed(1) + ',' + drawCursorWindow.y.toFixed(1)
      }
      if ((selMode === 'draw-polygon' || (editingDrawing && editingDrawing.type === 'Polygon')) && points.length >= 2) {
        html += '<polygon class="poly-fill" points="' + body + '"></polygon>'
      }
      if (points.length >= 2 || (drawCursorWindow && selMode !== 'draw-point')) {
        html += '<polyline class="poly-line" points="' + body + '"></polyline>'
      }
      for (var j = 0; j < points.length; j++) {
        html += '<circle class="poly-pt" cx="' + points[j][0].toFixed(1)
          + '" cy="' + points[j][1].toFixed(1) + '" r="3.5"></circle>'
      }
    }
    svgEl.innerHTML = html
  }

  function undoDrawingVertex() {
    if (!drawingMode() || drawingSaving) return
    if (selMode === 'draw-edit') { undoEditedDrawing(); return }
    if (drawCartesians.length) drawCartesians.pop()
    paintDrawingDraft()
    updateDrawingControls()
    setHint('已保留 ' + drawCartesians.length + ' 个顶点')
  }

  function bindDrawingMode(mode) {
    selHandler.setInputAction(function (m) {
      if (drawingSaving) return
      var cartesian = pickAt(m.position)
      if (!cartesian) {
        setHint('点击位置未落在地图表面')
        return
      }
      if (drawCartesians.length >= 2000) {
        setHint('单次绘图顶点不能超过 2000 个')
        return
      }
      drawCartesians.push(cartesian)
      paintDrawingDraft()
      updateDrawingControls()
      if (mode === 'draw-point') {
        void finishDrawGeometry()
        return
      }
      setHint('已添加 ' + drawCartesians.length + ' 个顶点；右键或按回车完成')
    }, Cesium.ScreenSpaceEventType.LEFT_CLICK)
    if (mode !== 'draw-point') {
      selHandler.setInputAction(function (m) {
        if (drawingSaving) return
        drawCursorWindow = { x: m.endPosition.x, y: m.endPosition.y }
        paintDrawingDraft()
      }, Cesium.ScreenSpaceEventType.MOUSE_MOVE)
      selHandler.setInputAction(function () { void finishDrawGeometry() }, Cesium.ScreenSpaceEventType.RIGHT_CLICK)
    }
    setHint(mode === 'draw-point' ? '单击地图添加点图层'
      : mode === 'draw-line' ? '单击添加折线顶点；右键或回车完成' : '单击添加多边形顶点；右键或回车完成')
  }

  function drawingGeoJsonGeometry(mode, cartesians) {
    var coordinates = cartesians.map(function (cartesian) {
      var c = Cesium.Cartographic.fromCartesian(cartesian)
      if (!c) throw new Error('无法解析绘图顶点坐标')
      return [Cesium.Math.toDegrees(c.longitude), Cesium.Math.toDegrees(c.latitude)]
    })
    if (mode === 'draw-point') return { type: 'Point', coordinates: coordinates[0] }
    if (mode === 'draw-line') return { type: 'LineString', coordinates: coordinates }
    // Close a Polygon ring using the exact original coordinates.
    return { type: 'Polygon', coordinates: [coordinates.concat([coordinates[0].slice()])] }
  }

  function finishDrawGeometry() {
    if (!drawingMode() || drawingSaving) return Promise.resolve()
    if (selMode === 'draw-edit') return saveEditedDrawing()
    var minimum = minimumDrawingVertices()
    if (drawCartesians.length < minimum) {
      setHint('至少需要 ' + minimum + ' 个顶点才能保存')
      return Promise.resolve()
    }
    var geometry
    try {
      geometry = drawingGeoJsonGeometry(selMode, drawCartesians)
    } catch (err) {
      setHint(err && err.message ? err.message : String(err))
      return Promise.resolve()
    }
    var nameEl = $('drawName')
    var colorEl = $('drawColor')
    // Keep one stable id for all retries of this draft. The server replies
    // with the existing committed asset instead of creating duplicates.
    if (!drawingRequestId) drawingRequestId = 'd' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 14)
    var payload = { geometry: geometry, requestId: drawingRequestId }
    if (nameEl && nameEl.value.trim()) payload.name = nameEl.value.trim()
    if (colorEl) payload.color = colorEl.value
    drawingSaving = true
    updateDrawingControls()
    setHint('正在保存绘图…')
    return fetch('/api/sessions/' + encodeURIComponent(SESSION) + '/drawings', {
      method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json' }, runtimeHttpHeaders()),
      body: JSON.stringify(payload),
    }).then(function (response) {
      return response.json().then(function (data) {
        if (!response.ok) throw new Error(data.error || ('绘图保存失败，HTTP ' + response.status))
        return data
      })
    }).then(function (saved) {
      drawingSaving = false
      exitMode()
      // Server has already committed asset + layer as one MapSession mutation.
      // Do not emit a second layer.added event or create a duplicate on render failure.
      return loadAssetLayerFromRuntime({
        assetId: saved.assetId,
        assetPath: saved.assetPath,
        layerId: saved.layerId,
        name: saved.name,
        style: saved.style,
        autoFlyTo: false,
        reportEvent: false,
      }).then(function () {
        setHint('已保存图层：' + saved.name)
        log('ok', '绘图已保存到地图会话：' + saved.name)
      }).catch(function (err) {
        setHint('图层已保存，地图显示失败；重新连接可恢复')
        log('error', '已保存绘图，但渲染失败：' + (err && err.message ? err.message : String(err)))
      })
    }).catch(function (err) {
      drawingSaving = false
      updateDrawingControls()
      setHint('保存失败：' + (err && err.message ? err.message : String(err)))
      log('error', '绘图保存失败：' + (err && err.message ? err.message : String(err)))
    })
  }
`
