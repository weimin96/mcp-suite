/** Browser-owned interactive geometry edits, using the same draft and overlay as creation. */
export const VIEWER_DRAWING_EDIT_SCRIPT = `  // ---------- 已保存 GeoJSON 几何编辑 ----------
  var editingDrawing = null
  var drawingEditHistory = []
  var drawingEditTool = 'move'
  var drawingDrag = null
  var drawingEditLoadEpoch = 0

  function resetEditingDraft() {
    editingDrawing = null
    drawingEditHistory = []
    drawingDrag = null
    drawingEditTool = 'move'
    drawingEditLoadEpoch++
  }

  function editDrawingCoordinates() {
    return drawCartesians.map(function (cartesian) {
      var cartographic = Cesium.Cartographic.fromCartesian(cartesian)
      if (!cartographic) throw new Error('无法读取顶点经纬度')
      return [Cesium.Math.toDegrees(cartographic.longitude), Cesium.Math.toDegrees(cartographic.latitude)]
    })
  }

  function drawingEditGeometry() {
    if (!editingDrawing) throw new Error('没有正在编辑的图层')
    var points = editDrawingCoordinates()
    if (editingDrawing.type === 'Point') return { type: 'Point', coordinates: points[0] }
    if (editingDrawing.type === 'LineString') return { type: 'LineString', coordinates: points }
    return { type: 'Polygon', coordinates: [points.concat([points[0].slice()])] }
  }

  function nearestDrawingVertex(windowPosition) {
    var best = { index: -1, distance: 16 }
    for (var i = 0; i < drawCartesians.length; i++) {
      var p = projectToWindow(drawCartesians[i])
      if (!p) continue
      var distance = Math.hypot(p.x - windowPosition.x, p.y - windowPosition.y)
      if (distance < best.distance) best = { index: i, distance: distance }
    }
    return best.index
  }

  function nearestDrawingSegment(windowPosition) {
    var best = { index: -1, distance: 15 }
    var count = drawCartesians.length
    if (count < 2) return -1
    var segments = editingDrawing && editingDrawing.type === 'Polygon' ? count : count - 1
    for (var i = 0; i < segments; i++) {
      var a = projectToWindow(drawCartesians[i])
      var b = projectToWindow(drawCartesians[(i + 1) % count])
      if (!a || !b) continue
      var dx = b.x - a.x
      var dy = b.y - a.y
      var length = dx * dx + dy * dy
      var t = length > 0 ? Math.max(0, Math.min(1,
        ((windowPosition.x - a.x) * dx + (windowPosition.y - a.y) * dy) / length)) : 0
      var distance = Math.hypot(a.x + t * dx - windowPosition.x, a.y + t * dy - windowPosition.y)
      if (distance < best.distance) best = { index: i, distance: distance }
    }
    return best.index
  }

  function recordDrawingEdit(previous) {
    drawingEditHistory.push(previous)
    if (drawingEditHistory.length > 100) drawingEditHistory.shift()
    paintDrawingDraft()
    updateDrawingControls()
    setHint('已修改顶点，点击“保存修改”提交')
  }

  function undoEditedDrawing() {
    if (!editingDrawing || drawingSaving || !drawingEditHistory.length) return
    drawCartesians = drawingEditHistory.pop()
    paintDrawingDraft()
    updateDrawingControls()
    setHint('已撤销上一步几何编辑')
  }

  function setDrawingEditTool(tool) {
    if (!editingDrawing || drawingSaving || (tool !== 'move' && tool !== 'insert' && tool !== 'delete')) return
    if (editingDrawing.type === 'Point' && tool !== 'move') return
    drawingEditTool = tool
    drawingDrag = null
    updateDrawingControls()
    setHint(tool === 'move' ? '拖动已有顶点调整位置' : tool === 'insert'
      ? '单击线段添加新顶点' : '单击已有顶点删除')
  }

  function bindDrawingEditMode() {
    selHandler.setInputAction(function (m) {
      if (drawingSaving || drawingEditTool !== 'move') return
      var index = nearestDrawingVertex(m.position)
      if (index < 0) { setHint('请在顶点附近按下鼠标并拖动'); return }
      drawingDrag = { index: index, previous: drawCartesians.slice(), changed: false }
    }, Cesium.ScreenSpaceEventType.LEFT_DOWN)
    selHandler.setInputAction(function (m) {
      if (drawingSaving || !drawingDrag) return
      var cartesian = pickAt(m.endPosition)
      if (!cartesian) return
      drawCartesians[drawingDrag.index] = cartesian
      drawingDrag.changed = true
      paintDrawingDraft()
    }, Cesium.ScreenSpaceEventType.MOUSE_MOVE)
    selHandler.setInputAction(function () {
      if (!drawingDrag) return
      var drag = drawingDrag
      drawingDrag = null
      if (drag.changed) recordDrawingEdit(drag.previous)
    }, Cesium.ScreenSpaceEventType.LEFT_UP)
    selHandler.setInputAction(function (m) {
      if (!editingDrawing || drawingSaving || drawingEditTool === 'move') return
      var position = m.position
      if (drawingEditTool === 'insert') {
        if (drawCartesians.length >= 2000) { setHint('单次编辑不超过 2000 个顶点'); return }
        var segment = nearestDrawingSegment(position)
        if (segment < 0) { setHint('请单击线段附近插入顶点'); return }
        var point = pickAt(position)
        if (!point) return
        var before = drawCartesians.slice()
        drawCartesians.splice(segment + 1, 0, point)
        recordDrawingEdit(before)
        return
      }
      if (drawingEditTool === 'delete') {
        var index = nearestDrawingVertex(position)
        if (index < 0) { setHint('请单击顶点附近删除'); return }
        var minimum = editingDrawing.type === 'Polygon' ? 3 : 2
        if (drawCartesians.length <= minimum) {
          setHint('至少保留 ' + minimum + ' 个顶点')
          return
        }
        var previous = drawCartesians.slice()
        drawCartesians.splice(index, 1)
        recordDrawingEdit(previous)
      }
    }, Cesium.ScreenSpaceEventType.LEFT_CLICK)
  }

  function openDrawingEditor(layerId) {
    if (drawingSaving || !layerId) return Promise.resolve()
    var attempt = ++drawingEditLoadEpoch
    setHint('正在加载图层几何…')
    return fetch('/api/sessions/' + encodeURIComponent(SESSION) + '/drawings/' + encodeURIComponent(layerId), {
      headers: runtimeHttpHeaders(),
    }).then(function (response) {
      return response.json().then(function (data) {
        if (!response.ok) throw new Error(data.error || ('无法读取图层，HTTP ' + response.status))
        return data
      })
    }).then(function (layer) {
      if (attempt !== drawingEditLoadEpoch) return
      if (!layer.geometry || ['Point', 'LineString', 'Polygon'].indexOf(layer.geometry.type) < 0) {
        throw new Error('不支持编辑此图层几何类型')
      }
      var points = layer.geometry.type === 'Point' ? [layer.geometry.coordinates]
        : layer.geometry.type === 'LineString' ? layer.geometry.coordinates
        : layer.geometry.coordinates[0].slice(0, -1)
      setMode('draw-edit')
      editingDrawing = {
        id: layer.layerId,
        assetId: layer.assetId,
        type: layer.geometry.type,
        requestId: 'e' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 14),
      }
      drawCartesians = points.map(function (pair) { return Cesium.Cartesian3.fromDegrees(pair[0], pair[1]) })
      var name = $('drawName')
      if (name) name.value = layer.name || ''
      var color = $('drawColor')
      if (color && /^#[0-9a-fA-F]{6}$/.test(layer.color || '')) color.value = layer.color
      var popover = $('layerPopover')
      if (popover) popover.classList.remove('open')
      var toggle = $('layerToggle')
      if (toggle) toggle.classList.remove('active')
      paintDrawingDraft()
      updateDrawingControls()
      setHint('已进入顶点编辑；拖动、插入或删除顶点，然后保存修改')
    }).catch(function (err) {
      setHint('打开几何编辑失败：' + (err && err.message ? err.message : String(err)))
      log('error', '读取绘图几何失败：' + (err && err.message ? err.message : String(err)))
    })
  }

  function saveEditedDrawing() {
    if (!editingDrawing || drawingSaving) return Promise.resolve()
    if (!drawingEditHistory.length) {
      exitMode()
      setHint('几何没有变化，已结束编辑')
      return Promise.resolve()
    }
    var geometry
    try { geometry = drawingEditGeometry() }
    catch (err) { setHint('几何错误：' + (err && err.message ? err.message : String(err))); return Promise.resolve() }
    var editing = editingDrawing
    var path = '/api/sessions/' + encodeURIComponent(SESSION) + '/drawings/' + encodeURIComponent(editing.id)
    drawingSaving = true
    updateDrawingControls()
    setHint('正在保存几何修改…')
    return fetch(path, {
      method: 'PUT',
      headers: Object.assign({ 'Content-Type': 'application/json' }, runtimeHttpHeaders()),
      body: JSON.stringify({
        expectedAssetId: editing.assetId,
        requestId: editing.requestId,
        geometry: geometry,
      }),
    }).then(function (response) {
      return response.json().then(function (data) {
        if (!response.ok) {
          var message = data.error || ('修改失败，HTTP ' + response.status)
          if (response.status === 409) message = '图层已被其他操作修改，请取消编辑后重新打开；当前修改未覆盖他人的版本'
          throw new Error(message)
        }
        return data
      })
    }).then(function (saved) {
      drawingSaving = false
      exitMode()
      // Keep the durable MapSession commit authoritative; Viewer rendering is
      // a projection and does not emit another layer mutation event.
      return loadAssetLayerFromRuntime({
        assetId: saved.assetId,
        assetPath: saved.assetPath,
        layerId: saved.layerId,
        name: saved.name,
        style: saved.style,
        autoFlyTo: false,
        reportEvent: false,
      }).then(function () {
        setHint('已更新图层几何')
        log('ok', '已保存图层顶点编辑：' + saved.name)
      }).catch(function (err) {
        setHint('几何已保存，地图显示失败；重新连接可恢复')
        log('error', '图层已更新，渲染失败：' + (err && err.message ? err.message : String(err)))
      })
    }).catch(function (err) {
      drawingSaving = false
      updateDrawingControls()
      setHint(err && err.message ? err.message : String(err))
      log('error', '修改图层几何失败：' + (err && err.message ? err.message : String(err)))
    })
  }
`
