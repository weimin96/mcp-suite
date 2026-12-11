/** Embedded Viewer runtime: selection section. */
export const VIEWER_SELECTION_SCRIPT = `  // ---------- 8. 选区 ----------
  var selMode = 'none'
  var selHandler = null
  var savedControls = null
  var polyCartesians = []
  var cursorWindow = null
  var draft = null
  var lastResult = null
  var currentSelection = null
  var selectionSync = null
  var selectionCounter = 0
  var identifyRequestId = 0
  var measureCartesians = []
  var measureCursorWindow = null
  var activeMeasurementIds = []
  var activeSpatialPrimitive = null

  function escapeHtml(value) {
    return String(value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  }

  function fmt(value, digits) {
    return Number(value).toFixed(digits === undefined ? 4 : digits)
  }

  function selectionKindLabel(kind) {
    return kind === 'bbox' ? '矩形' : (kind === 'polygon' ? '多边形' : kind)
  }

  function predicateLabel(predicate) {
    if (predicate === 'intersects') return '相交'
    if (predicate === 'contains') return '包含'
    if (predicate === 'centroid-in') return '质心在选区内'
    return predicate
  }

  function geometryTypeLabel(type) {
    var labels = {
      Point: '点',
      MultiPoint: '多点',
      LineString: '线',
      MultiLineString: '多线',
      Polygon: '面',
      MultiPolygon: '多面',
    }
    return labels[type] || type
  }

  function normalizeLayerType(type) {
    return String(type || '').trim().toLowerCase()
  }

  function resolveLayerTypeSpec(type) {
    var normalized = normalizeLayerType(type)
    for (var i = 0; i < LAYER_TYPE_REGISTRY.length; i++) {
      var exact = LAYER_TYPE_REGISTRY[i].exact || []
      for (var j = 0; j < exact.length; j++) {
        if (normalizeLayerType(exact[j]) === normalized) return LAYER_TYPE_REGISTRY[i]
      }
    }
    for (var k = 0; k < LAYER_TYPE_REGISTRY.length; k++) {
      var includes = LAYER_TYPE_REGISTRY[k].includes || []
      for (var n = 0; n < includes.length; n++) {
        if (normalized.indexOf(normalizeLayerType(includes[n])) >= 0) return LAYER_TYPE_REGISTRY[k]
      }
    }
    return null
  }

  function layerTypeLabel(type) {
    var spec = resolveLayerTypeSpec(type)
    return spec ? spec.label : type
  }

  function pickAt(point) {
    return viewer.camera.pickEllipsoid(new Cesium.Cartesian2(point.x, point.y), viewer.scene.globe.ellipsoid)
  }

  function lockCamera() {
    var cc = viewer.scene.screenSpaceCameraController
    savedControls = {
      rotate: cc.enableRotate, translate: cc.enableTranslate, tilt: cc.enableTilt,
      look: cc.enableLook, zoom: cc.enableZoom,
    }
    cc.enableRotate = false
    cc.enableTranslate = false
    cc.enableTilt = false
    cc.enableLook = false
    cc.enableZoom = false
  }

  function unlockCamera() {
    if (!savedControls) return
    var cc = viewer.scene.screenSpaceCameraController
    cc.enableRotate = savedControls.rotate
    cc.enableTranslate = savedControls.translate
    cc.enableTilt = savedControls.tilt
    cc.enableLook = savedControls.look
    cc.enableZoom = savedControls.zoom
    savedControls = null
  }

  function clearOverlays() {
    if (rectEl) { rectEl.style.display = 'none'; rectEl.style.width = '0px'; rectEl.style.height = '0px' }
    if (svgEl) svgEl.innerHTML = ''
  }

  function updateModeButtons() {
    var btns = document.querySelectorAll('[data-mode]')
    for (var i = 0; i < btns.length; i++) {
      btns[i].classList.toggle('on', btns[i].getAttribute('data-mode') === selMode)
    }
    var identifyButton = document.querySelector('[data-quick="identify-note"]')
    if (identifyButton) {
      var identifying = selMode === 'identify'
      identifyButton.classList.toggle('active', identifying)
      identifyButton.setAttribute('aria-pressed', identifying ? 'true' : 'false')
    }
    if (finishBtn) finishBtn.style.display = selMode === 'polygon' ? 'block' : 'none'
    var finishMeasure = $('btnFinishMeasure')
    if (finishMeasure) {
      finishMeasure.style.display = (selMode === 'measure-distance' || selMode === 'measure-area') ? 'block' : 'none'
    }
    var measuring = selMode === 'measure-distance' || selMode === 'measure-area'
    var actions = $('measurementActions')
    if (actions) actions.classList.toggle('show', measuring)
    var undo = $('measurementUndo')
    if (undo) undo.disabled = !measuring || measureCartesians.length === 0
    var finish = $('measurementFinish')
    if (finish) finish.disabled = !measuring || measureCartesians.length < (selMode === 'measure-area' ? 3 : 2)
    updateDrawingControls()
  }

  function undoMeasurementPoint() {
    if (selMode !== 'measure-distance' && selMode !== 'measure-area') return
    if (measureCartesians.length) measureCartesians.pop()
    paintMeasurement()
    updateModeButtons()
    setHint('已添加 ' + measureCartesians.length + ' 个测量点')
  }

  function exitMode() {
    if (drawingSaving) return
    identifyRequestId++
    hideIdentifyClusterPicker()
    selMode = 'none'
    resetDrawingDraft()
    draft = null
    polyCartesians = []
    measureCartesians = []
    measureCursorWindow = null
    cursorWindow = null
    // destroy() 推迟一拍：exitMode 会在 ScreenSpaceEventHandler 自己的回调里被调用，
    // 在派发过程中拆掉监听器在部分 Cesium 版本上不安全。
    var pending = selHandler
    selHandler = null
    if (pending) setTimeout(function () { try { pending.destroy() } catch (err) { /* ignore */ } }, 0)
    unlockCamera()
    if (viewer.scene.canvas) viewer.scene.canvas.style.cursor = ''
    clearOverlays()
    updateModeButtons()
  }

  function inspectIdentifiedEntity(entity, clickAnchor, requestId) {
    revealAttributeEntity(entity)
    var entityId = String(entity.id)
    var layerContext = identifyEntityLayer(entity)
    var anchorCartesian = pickAt(clickAnchor)
    var anchor = null
    if (anchorCartesian) {
      var anchorCartographic = Cesium.Cartographic.fromCartesian(anchorCartesian)
      if (anchorCartographic) {
        anchor = {
          longitude: Cesium.Math.toDegrees(anchorCartographic.longitude),
          latitude: Cesium.Math.toDegrees(anchorCartographic.latitude),
        }
      }
    }
    annotationAnchorPoint = clickAnchor
    setHint('正在读取要素属性…')
    bridge.execute({ action: 'getEntityProperties', params: { entityId: entityId } }).then(function (res) {
      if (selMode !== 'identify' || requestId !== identifyRequestId) return
      if (!res || res.success === false || !res.data) throw new Error((res && (res.error || res.message)) || '读取要素失败')
      var info = res.data
      var compactedProperties = compactFeatureProperties(info.properties)
      var featureContext = {
        entityId: entityId,
        name: featureDisplayName(info.name, info.properties, entityId),
        type: info.type || null,
        layerId: layerContext.layerId,
        layerName: layerContext.layerName,
        featureIndex: layerContext.featureIndex,
        position: info.position || anchor,
        properties: compactedProperties.properties,
        displayProperties: info.properties || {},
        graphicProperties: info.graphicProperties || {},
        description: info.description || null,
        displayTruncated: Boolean(info.truncated),
        truncated: Boolean(info.truncated || compactedProperties.truncated),
      }
      setHint('已识别 ' + (featureContext.name || entityId) + ' · 可继续点选其他要素')
      showAnnotationBar(clickAnchor, null, null, null, featureContext, null)
    }).catch(function (err) {
      if (selMode !== 'identify' || requestId !== identifyRequestId) return
      setHint('要素识别失败')
      log('error', '要素识别失败：' + (err && err.message ? err.message : String(err)))
    })
  }

  function identifyCandidatesAt(position) {
    var picked = viewer.scene.pick(position)
    var pickedId = picked && (picked.id || (picked.primitive && picked.primitive.id))
    var candidates = []
    var seen = new Set()
    function addCandidate(item) {
      if (!item || typeof item !== 'object' || !item.id || item.__cesiumMcpNoteMarker) return
      var id = String(item.id)
      if (id.indexOf('user_measure_') === 0 || id.indexOf('user_spatial_') === 0) return
      if (seen.has(id)) return
      seen.add(id)
      candidates.push(item)
    }
    if (Array.isArray(pickedId)) {
      pickedId.forEach(addCandidate)
      return candidates
    }
    addCandidate(pickedId)
    // Overlapping independently-rendered points are not Cesium clusters;
    // pick() sees just the top one. drillPick() collects actual objects under
    // this pixel. Deduplicate label/billboard hits for the same Entity.
    if (viewer.scene.drillPick && (!pickedId || pickedId.billboard || pickedId.point)) {
      try {
        viewer.scene.drillPick(position, 64).forEach(function (hit) {
          var entity = hit && (hit.id || (hit.primitive && hit.primitive.id))
          if (Array.isArray(entity)) entity.forEach(addCandidate)
          else if (entity && (entity.point || entity.billboard)) addCandidate(entity)
        })
      } catch (err) { /* Single-feature picking still works without drillPick. */ }
    }
    return candidates
  }

  function setMode(mode) {
    if (drawingSaving) return
    if (mode === 'none') { exitMode(); setHint('空闲'); return }
    if (mode === selMode) { exitMode(); setHint('空闲'); return }
    exitMode()
    annotationGeoAnchor = null
    selMode = mode
    // 识别是连续浏览操作，不能像范围绘制一样锁住地图平移和缩放。
    if (mode !== 'identify') lockCamera()
    if (viewer.scene.canvas) viewer.scene.canvas.style.cursor = 'crosshair'
    selHandler = new Cesium.ScreenSpaceEventHandler(viewer.scene.canvas)

    if (mode === 'spatial-nearby' || mode === 'spatial-nearest') {
      selHandler.setInputAction(function (m) {
        var cartesian = pickAt(m.position)
        if (!cartesian) {
          setHint('查询中心未落到地球表面')
          return
        }
        var cartographic = Cesium.Cartographic.fromCartesian(cartesian)
        if (!cartographic) return
        var point = {
          longitude: Cesium.Math.toDegrees(cartographic.longitude),
          latitude: Cesium.Math.toDegrees(cartographic.latitude),
        }
        var sourceFeature = compactPickedFeature(m.position)
        var operation = mode === 'spatial-nearest' ? 'nearest' : 'nearby'
        var radiusMeters = spatialRadiusMeters()
        var limit = spatialLimitValue()
        annotationAnchorPoint = { x: m.position.x, y: m.position.y }
        exitMode()
        showSpatialRadius(point, radiusMeters)
        setHint(
          operation === 'nearest'
            ? '最近 ' + limit + ' 个要素 · 最大半径 ' + radiusMeters + 'm'
            : '周边查询半径 ' + radiusMeters + 'm'
        )
        showAnnotationBar(
          annotationAnchorPoint,
          null,
          null,
          null,
          null,
          null,
          {
            operation: operation,
            radiusMeters: radiusMeters,
            limit: limit,
            point: point,
            sourceFeature: sourceFeature,
          },
        )
      }, Cesium.ScreenSpaceEventType.LEFT_CLICK)
      setHint(mode === 'spatial-nearest' ? '单击地图选择最近查询中心' : '单击地图选择周边查询中心')
    } else if (mode === 'identify') {
      selHandler.setInputAction(function (m) {
        var requestId = ++identifyRequestId
        hideIdentifyClusterPicker()
        var candidates = identifyCandidatesAt(m.position)
        if (candidates.length > 1) {
          showIdentifyClusterPicker(candidates, { x: m.position.x, y: m.position.y })
          setHint('已识别 ' + candidates.length + ' 个重叠要素，选择项目查看属性')
          return
        }
        var entity = candidates[0] || null
        if (
          !entity ||
          !entity.id ||
          entity.__cesiumMcpNoteMarker ||
          String(entity.id).indexOf('user_measure_') === 0 ||
          String(entity.id).indexOf('user_spatial_') === 0
        ) {
          hideAnnotationBar()
          setHint('未识别到可分析要素')
          return
        }
        hideAnnotationBar()
        inspectIdentifiedEntity(entity, { x: m.position.x, y: m.position.y }, requestId)
      }, Cesium.ScreenSpaceEventType.LEFT_CLICK)
      setHint('单击地图要素进行识别')
    } else if (mode === 'point') {
      selHandler.setInputAction(function (m) {
        var cartesian = pickAt(m.position)
        if (!cartesian) {
          setHint('点位未落到地球表面')
          return
        }
        var cartographic = Cesium.Cartographic.fromCartesian(cartesian)
        if (!cartographic) return
        var longitude = Cesium.Math.toDegrees(cartographic.longitude)
        var latitude = Cesium.Math.toDegrees(cartographic.latitude)
        annotationGeoAnchor = [longitude, latitude]
        annotationAnchorPoint = { x: m.position.x, y: m.position.y }
        exitMode()
        setHint('点位 ' + fmt(longitude, 6) + ', ' + fmt(latitude, 6))
        showAnnotationBar(
          annotationAnchorPoint,
          null,
          null,
          { longitude: longitude, latitude: latitude },
        )
      }, Cesium.ScreenSpaceEventType.LEFT_CLICK)
      setHint('单击地图选择位置')
    } else if (mode === 'draw-point' || mode === 'draw-line' || mode === 'draw-polygon') {
      bindDrawingMode(mode)
    } else if (mode === 'draw-edit') {
      bindDrawingEditMode()
    } else if (mode === 'measure-distance' || mode === 'measure-area') {
      selHandler.setInputAction(function (m) {
        var cartesian = pickAt(m.position)
        if (!cartesian) return
        measureCartesians.push(cartesian)
        paintMeasurement()
        updateModeButtons()
        var minimum = mode === 'measure-area' ? 3 : 2
        setHint('已添加 ' + measureCartesians.length + ' 个测量点' + (measureCartesians.length >= minimum ? ' — 右键或按回车完成' : ''))
      }, Cesium.ScreenSpaceEventType.LEFT_CLICK)
      selHandler.setInputAction(function (m) {
        measureCursorWindow = { x: m.endPosition.x, y: m.endPosition.y }
        paintMeasurement()
      }, Cesium.ScreenSpaceEventType.MOUSE_MOVE)
      selHandler.setInputAction(function () { finishMeasurement() }, Cesium.ScreenSpaceEventType.RIGHT_CLICK)
      setHint(mode === 'measure-area' ? '单击添加面积顶点' : '单击添加距离测量点')
    } else if (mode === 'rect') {
      selHandler.setInputAction(function (m) {
        draft = { x: m.position.x, y: m.position.y }
        paintRect(draft, draft)
      }, Cesium.ScreenSpaceEventType.LEFT_DOWN)
      selHandler.setInputAction(function (m) {
        if (draft) paintRect(draft, m.endPosition)
      }, Cesium.ScreenSpaceEventType.MOUSE_MOVE)
      selHandler.setInputAction(function (m) {
        if (!draft) return
        var end = { x: m.position.x, y: m.position.y }
        var dragDistance = Math.hypot(end.x - draft.x, end.y - draft.y)
        if (dragDistance < 8) {
          draft = null
          annotationGeoAnchor = null
          if (rectEl) {
            rectEl.style.display = 'none'
            rectEl.style.width = '0px'
            rectEl.style.height = '0px'
          }
          setHint('请拖动鼠标绘制矩形范围')
          return
        }
        var anchorCartesian = pickAt(end)
        if (anchorCartesian) {
          var anchorCartographic = Cesium.Cartographic.fromCartesian(anchorCartesian)
          if (anchorCartographic) {
            annotationGeoAnchor = [
              Cesium.Math.toDegrees(anchorCartographic.longitude),
              Cesium.Math.toDegrees(anchorCartographic.latitude),
            ]
          }
        }
        annotationAnchorPoint = end
        var box = bboxFromCorners(draft, end)
        exitMode()
        if (!box) { setHint('选区未落到地球表面'); return }
        setHint('矩形范围 [' + fmt(box[0], 3) + ', ' + fmt(box[1], 3) + ', ' + fmt(box[2], 3) + ', ' + fmt(box[3], 3) + ']')
        commitSelection({ kind: 'bbox', bbox: box })
      }, Cesium.ScreenSpaceEventType.LEFT_UP)
      setHint('在地球上拖动绘制矩形')
    } else {
      selHandler.setInputAction(function (m) {
        var cartesian = pickAt(m.position)
        if (!cartesian) return
        polyCartesians.push(cartesian)
        paintPolygon()
        setHint('已添加 ' + polyCartesians.length + ' 个顶点 — 右键或按回车键完成')
      }, Cesium.ScreenSpaceEventType.LEFT_CLICK)
      selHandler.setInputAction(function (m) {
        cursorWindow = { x: m.endPosition.x, y: m.endPosition.y }
        paintPolygon()
      }, Cesium.ScreenSpaceEventType.MOUSE_MOVE)
      selHandler.setInputAction(function () { finishPolygon() }, Cesium.ScreenSpaceEventType.RIGHT_CLICK)
      setHint('单击添加顶点')
    }
    updateModeButtons()
  }

  function startPointNoteMode() {
    closeToolPanel()
    setMode('point')
  }

  function startIdentifyMode() {
    closeToolPanel()
    setMode('identify')
  }

  function spatialRadiusMeters() {
    var input = $('spatialRadius')
    var value = input ? Number(input.value) : 500
    if (!isFinite(value) || value <= 0) return 500
    return Math.max(1, Math.min(value, 1000000))
  }

  function spatialLimitValue() {
    var input = $('spatialLimit')
    var value = input ? Math.round(Number(input.value)) : 5
    if (!isFinite(value) || value <= 0) return 5
    return Math.max(1, Math.min(value, 100))
  }

  function renderSelectionBufferControls(value) {
    var bufferInput = $('buffer')
    var meters = Math.max(0, Math.min(Number(value) || 0, 1000000))
    if (bufferInput) bufferInput.value = String(meters)
    document.querySelectorAll('#selectionBufferPresets [data-buffer]').forEach(function (button) {
      button.classList.toggle('active', Number(button.getAttribute('data-buffer')) === meters)
    })
    return meters
  }

  function setSelectionBufferMeters(value) {
    var meters = renderSelectionBufferControls(value)
    if (!currentSelection || !currentSelection.selectionId) return
    if (meters > 0) currentSelection.bufferMeters = meters
    else delete currentSelection.bufferMeters
    selectionSync = null
    syncSelection(currentSelection)
    query(selectionWithOptions(currentSelection))
    updateNoteSelectionState()
  }

  function setSpatialRadiusMeters(value) {
    var radiusInput = $('spatialRadius')
    var meters = Math.max(1, Math.min(Number(value) || 500, 1000000))
    if (radiusInput) radiusInput.value = String(meters)
    document.querySelectorAll('#spatialRadiusPresets [data-radius]').forEach(function (button) {
      button.classList.toggle('active', Number(button.getAttribute('data-radius')) === meters)
    })
  }

  function compactPickedFeature(position) {
    var picked = viewer.scene.pick(position)
    var entity = picked && picked.id && typeof picked.id === 'object'
      ? picked.id
      : (picked && picked.primitive && picked.primitive.id && typeof picked.primitive.id === 'object' ? picked.primitive.id : null)
    if (
      !entity ||
      !entity.id ||
      entity.__cesiumMcpNoteMarker ||
      String(entity.id).indexOf('user_measure_') === 0 ||
      String(entity.id).indexOf('user_spatial_') === 0
    ) return null
    var layer = identifyEntityLayer(entity)
    return {
      entityId: String(entity.id),
      name: entity.name ? String(entity.name) : null,
      layerId: layer.layerId,
      layerName: layer.layerName,
      featureIndex: layer.featureIndex,
    }
  }

  function showSpatialRadius(point, radiusMeters) {
    clearActiveSpatialQuery()
    var ground = viewer.scene.groundPrimitives
    if (!ground || !Cesium.GroundPrimitive || !Cesium.EllipseGeometry) return
    try {
      activeSpatialPrimitive = ground.add(new Cesium.GroundPrimitive({
        geometryInstances: new Cesium.GeometryInstance({
          geometry: new Cesium.EllipseGeometry({
            center: Cesium.Cartesian3.fromDegrees(point.longitude, point.latitude),
            semiMajorAxis: radiusMeters,
            semiMinorAxis: radiusMeters,
            vertexFormat: Cesium.PerInstanceColorAppearance.VERTEX_FORMAT,
          }),
          attributes: {
            color: Cesium.ColorGeometryInstanceAttribute.fromColor(
              Cesium.Color.fromCssColorString('#2f7df6').withAlpha(0.14),
            ),
          },
        }),
        appearance: new Cesium.PerInstanceColorAppearance({ translucent: true, flat: true }),
      }))
      viewer.scene.requestRender()
    } catch (err) {
      activeSpatialPrimitive = null
      log('error', '缓冲范围可视化失败：' + (err && err.message ? err.message : String(err)))
    }
  }

  function clearActiveSpatialQuery() {
    if (!activeSpatialPrimitive) return
    var ground = viewer.scene.groundPrimitives
    if (ground) ground.remove(activeSpatialPrimitive)
    activeSpatialPrimitive = null
    if (viewer && viewer.scene) viewer.scene.requestRender()
  }

  function startSpatialQuery(action) {
    closeToolPanel()
    if (action === 'selection-summary') {
      if (!currentSelection || !currentSelection.selectionId) {
        setHint('请先完成矩形或多边形范围选择')
        return
      }
      var anchor = selectionAnchor(currentSelection)
      annotationAnchorPoint = annotationPointForAnchor(anchor)
      showAnnotationBar(
        annotationAnchorPoint,
        null,
        null,
        null,
        null,
        null,
        {
          operation: 'selection-summary',
          radiusMeters: currentSelection.bufferMeters || 0,
          limit: spatialLimitValue(),
          point: anchor ? { longitude: anchor[0], latitude: anchor[1] } : null,
          selectionId: currentSelection.selectionId,
        },
      )
      setHint('已引用当前选区用于统计')
      return
    }
    clearActiveSpatialQuery()
    setMode(action === 'nearest' ? 'spatial-nearest' : 'spatial-nearby')
  }

  function identifyEntityLayer(entity) {
    var dsColl = viewer.dataSources
    if (!dsColl) return { layerId: null, layerName: null, featureIndex: null, categoryField: null }
    for (var i = 0; i < dsColl.length; i++) {
      var ds = dsColl.get(i)
      var values = ds && ds.entities ? ds.entities.values : []
      var index = values.indexOf(entity)
      if (index >= 0) {
        return {
          layerId: ds.__cesiumMcpLayerId || null,
          layerName: ds.name || null,
          featureIndex: index,
          categoryField: ds.__cesiumMcpCategoryField || null,
        }
      }
    }
    return { layerId: null, layerName: null, featureIndex: null, categoryField: null }
  }

  function compactFeatureProperties(properties) {
    if (!properties || typeof properties !== 'object') {
      return { properties: {}, truncated: false }
    }
    var result = {}
    var allKeys = Object.keys(properties)
    var keys = allKeys.slice(0, 12)
    var truncated = allKeys.length > keys.length
    var remaining = 1600
    for (var i = 0; i < keys.length; i++) {
      var key = keys[i]
      var safeKey = String(key)
      if (safeKey.length > 80) {
        safeKey = safeKey.slice(0, 77) + '…'
        truncated = true
      }
      var value = properties[key]
      var compactValue = value
      if (value === null || typeof value === 'number' || typeof value === 'boolean') {
        compactValue = value
      } else if (typeof value === 'string') {
        if (value.length > 160) truncated = true
        compactValue = value.length > 160 ? value.slice(0, 157) + '…' : value
      } else if (value !== undefined) {
        try {
          var encoded = JSON.stringify(value)
          if (encoded.length > 160) truncated = true
          compactValue = encoded.length > 160 ? encoded.slice(0, 157) + '…' : encoded
        } catch (err) {
          var fallback = String(value)
          if (fallback.length > 160) truncated = true
          compactValue = fallback.slice(0, 160)
        }
      }
      if (compactValue === undefined) continue
      var encodedValue = typeof compactValue === 'string'
        ? compactValue
        : JSON.stringify(compactValue)
      var cost = safeKey.length + encodedValue.length + 2
      if (cost > remaining) {
        truncated = true
        break
      }
      result[safeKey] = compactValue
      remaining -= cost
    }
    return { properties: result, truncated: truncated }
  }

  function featureDisplayName(name, properties, entityId) {
    var isOpaque = function (value) {
      return !value || value === entityId || /^(?:要素[-_: ]*)?(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f-]{12,})$/i.test(value)
    }
    if (typeof name === 'string' && name.trim() && !isOpaque(name.trim())) return name.trim()
    var keys = Object.keys(properties || {})
    var priority = ['项目名称', '项目名', '工程名称', '楼盘名称', '名称',
      'name', 'name_cn', 'name_zh', 'project_name', 'display_name', 'title', 'label']
    var normalizedKey = function (key) { return key.toLocaleLowerCase().replace(/[\\s_-]/g, '') }
    var candidates = priority.flatMap(function (wanted) {
      return keys.filter(function (key) { return normalizedKey(key) === normalizedKey(wanted) })
    })
    var fallbackKey = keys.find(function (key) {
      return /(名称|name)$/i.test(key)
    })
    if (fallbackKey && candidates.indexOf(fallbackKey) < 0) candidates.push(fallbackKey)
    for (var i = 0; i < candidates.length; i++) {
      var candidate = properties[candidates[i]]
      if (typeof candidate === 'string' && candidate.trim() && !isOpaque(candidate.trim())) return candidate.trim()
    }
    return name || entityId
  }

  function paintMeasurement() {
    if (!svgEl) return
    var points = []
    for (var i = 0; i < measureCartesians.length; i++) {
      var win = projectToWindow(measureCartesians[i])
      if (win) points.push([win.x, win.y])
    }
    var html = ''
    if (points.length >= 1) {
      var body = points.map(function (point) { return point[0].toFixed(1) + ',' + point[1].toFixed(1) }).join(' ')
      if (measureCursorWindow) {
        body += ' ' + measureCursorWindow.x.toFixed(1) + ',' + measureCursorWindow.y.toFixed(1)
      }
      if (selMode === 'measure-area' && points.length >= 2) {
        html += '<polygon class="poly-fill" points="' + body + '"></polygon>'
      }
      html += '<polyline class="poly-line" points="' + body + '"></polyline>'
      for (var j = 0; j < points.length; j++) {
        html += '<circle class="poly-pt" cx="' + points[j][0].toFixed(1) + '" cy="' + points[j][1].toFixed(1) + '" r="3.5"></circle>'
      }
    }
    svgEl.innerHTML = html
  }

  function finishMeasurement() {
    var mode = selMode === 'measure-area' ? 'area' : 'distance'
    var minimum = mode === 'area' ? 3 : 2
    if (measureCartesians.length < minimum) {
      setHint(mode === 'area' ? '面积测量至少需要 3 个点' : '距离测量至少需要 2 个点')
      return
    }
    var positions = []
    for (var i = 0; i < measureCartesians.length; i++) {
      var c = Cesium.Cartographic.fromCartesian(measureCartesians[i])
      if (!c) continue
      positions.push([
        Cesium.Math.toDegrees(c.longitude),
        Cesium.Math.toDegrees(c.latitude),
        c.height,
      ])
    }
    if (positions.length < minimum) return
    var lastWindow = projectToWindow(measureCartesians[measureCartesians.length - 1])
    annotationAnchorPoint = lastWindow ? { x: lastWindow.x, y: lastWindow.y } : null
    var anchor = positions[Math.floor(positions.length / 2)]
    var measureId = 'user_measure_' + Date.now()
    exitMode()
    setHint('正在计算测量结果…')
    bridge.execute({
      action: 'measure',
      params: {
        mode: mode,
        positions: positions,
        showOnMap: true,
        id: measureId,
      },
    }).then(function (res) {
      if (!res || res.success === false || !res.data) throw new Error((res && res.message) || '测量失败')
      activeMeasurementIds.push({ id: measureId, points: positions.length })
      var result = res.data
      var context = {
        id: measureId,
        mode: mode,
        value: result.value,
        unit: result.unit,
        positions: positions.map(function (item) { return [item[0], item[1]] }),
        anchor: anchor ? [anchor[0], anchor[1]] : null,
      }
      setHint((mode === 'area' ? '面积 ' : '距离 ') + result.value + ' ' + result.unit)
      showAnnotationBar(annotationAnchorPoint, null, null, null, null, context)
    }).catch(function (err) {
      setHint('测量失败')
      log('error', '测量失败：' + (err && err.message ? err.message : String(err)))
    })
  }

  function clearActiveMeasurement() {
    while (activeMeasurementIds.length) {
      var item = activeMeasurementIds.pop()
      viewer.entities.removeById(item.id)
      viewer.entities.removeById(item.id + '_label')
      for (var i = 0; i < item.points; i++) {
        viewer.entities.removeById(item.id + '_point_' + i)
        if (i + 1 < item.points) viewer.entities.removeById(item.id + '_segment_' + i)
      }
    }
    if (viewer && viewer.scene) viewer.scene.requestRender()
  }

  function paintRect(a, b) {
    if (!rectEl) return
    var left = Math.min(a.x, b.x), top = Math.min(a.y, b.y)
    rectEl.style.display = 'block'
    rectEl.style.left = left + 'px'
    rectEl.style.top = top + 'px'
    rectEl.style.width = Math.abs(a.x - b.x) + 'px'
    rectEl.style.height = Math.abs(a.y - b.y) + 'px'
  }

  /**
   * 屏幕矩形 → 经纬度包围盒。
   *
   * 取**四个屏幕角**而不是两个对角：相机带俯仰时，屏幕矩形投到椭球上是个四边形，
   * 只用两个对角会漏掉另外两个角撑出去的部分。四个角都投影后取 min/max，
   * 得到的是"必然包含所见区域"的外包盒，口径可解释。
   *
   * 经度使用最短圆弧包围。如果选区跨 180° 经线，则返回 west > east，
   * 与 selectByArea 的跨日期变更线 bbox 语义保持一致。
   */
  function bboxFromCorners(a, b) {
    var x1 = Math.min(a.x, b.x), x2 = Math.max(a.x, b.x)
    var y1 = Math.min(a.y, b.y), y2 = Math.max(a.y, b.y)
    var corners = [[x1, y1], [x2, y1], [x2, y2], [x1, y2]]
    var lons = [], lats = []
    for (var i = 0; i < corners.length; i++) {
      var cartesian = pickAt({ x: corners[i][0], y: corners[i][1] })
      if (!cartesian) continue
      var c = Cesium.Cartographic.fromCartesian(cartesian)
      if (!c) continue
      lons.push(Cesium.Math.toDegrees(c.longitude))
      lats.push(Cesium.Math.toDegrees(c.latitude))
    }
    if (lons.length < 3) return null
    var lonBounds = minimalLongitudeBounds(lons)
    return [
      lonBounds[0], Math.min.apply(null, lats),
      lonBounds[1], Math.max.apply(null, lats),
    ]
  }

  function projectToWindow(cartesian) {
    var transforms = Cesium.SceneTransforms
    if (!transforms) return null
    var fn = transforms.worldToWindowCoordinates || transforms.wgs84ToWindowCoordinates
    if (typeof fn !== 'function') return null
    try { return fn(viewer.scene, cartesian) } catch (err) { return null }
  }

  var selectionFillPrimitive = null
  var selectionLinePrimitive = null
  var committedSelectionUsesFallback = false
  var committedSelectionGeneration = 0

  function currentSelectionCoordinates() {
    if (!currentSelection) return null
    if (currentSelection.kind === 'bbox' && Array.isArray(currentSelection.bbox)) {
      var west = currentSelection.bbox[0]
      var south = currentSelection.bbox[1]
      var east = currentSelection.bbox[2]
      var north = currentSelection.bbox[3]
      return [[west, south], [east, south], [east, north], [west, north]]
    }
    if (currentSelection.kind === 'polygon' && Array.isArray(currentSelection.polygon)) {
      return currentSelection.polygon
    }
    return null
  }

  function clearCommittedSelection() {
    committedSelectionGeneration++
    var ground = viewer.scene.groundPrimitives
    if (ground && selectionFillPrimitive) ground.remove(selectionFillPrimitive)
    if (ground && selectionLinePrimitive) ground.remove(selectionLinePrimitive)
    selectionFillPrimitive = null
    selectionLinePrimitive = null
    committedSelectionUsesFallback = false
    if (selectionSvgEl) selectionSvgEl.innerHTML = ''
  }

  function renderCommittedSelectionFallback(coordinates) {
    if (!selectionSvgEl || !coordinates) return
    var points = []
    for (var i = 0; i < coordinates.length; i++) {
      var pair = coordinates[i]
      var cartesian = Cesium.Cartesian3.fromDegrees(pair[0], pair[1])
      var win = projectToWindow(cartesian)
      if (win && isFinite(win.x) && isFinite(win.y)) points.push([win.x, win.y])
    }
    if (points.length < 3) return
    var body = points.map(function (point) { return point[0].toFixed(1) + ',' + point[1].toFixed(1) }).join(' ')
    var closed = body + ' ' + points[0][0].toFixed(1) + ',' + points[0][1].toFixed(1)
    var html = '<polygon class="selection-fill" points="' + body + '"></polygon>'
    html += '<polyline class="selection-line" points="' + closed + '"></polyline>'
    for (var j = 0; j < points.length; j++) {
      html += '<circle class="selection-pt" cx="' + points[j][0].toFixed(1) + '" cy="' + points[j][1].toFixed(1) + '" r="3.2"></circle>'
    }
    selectionSvgEl.innerHTML = html
  }

  function renderCommittedSelection() {
    clearCommittedSelection()
    var coordinates = currentSelectionCoordinates()
    if (!coordinates || coordinates.length < 3) return
    var generation = committedSelectionGeneration
    committedSelectionUsesFallback = true
    renderCommittedSelectionFallback(coordinates)
    var positions = coordinates.map(function (pair) {
      return Cesium.Cartesian3.fromDegrees(pair[0], pair[1])
    })
    var closedPositions = positions.concat([positions[0]])
    var ground = viewer.scene.groundPrimitives

    try {
      if (!ground || !Cesium.GroundPrimitive || !Cesium.GroundPolylinePrimitive) throw new Error('ground primitives unavailable')
      var fillColor = Cesium.Color.fromCssColorString('#2f7df6').withAlpha(0.12)
      var lineColor = Cesium.Color.fromCssColorString('#2f7df6').withAlpha(0.95)
      selectionFillPrimitive = ground.add(new Cesium.GroundPrimitive({
        geometryInstances: new Cesium.GeometryInstance({
          geometry: new Cesium.PolygonGeometry({
            polygonHierarchy: new Cesium.PolygonHierarchy(positions),
            vertexFormat: Cesium.PerInstanceColorAppearance.VERTEX_FORMAT,
          }),
          attributes: {
            color: Cesium.ColorGeometryInstanceAttribute.fromColor(fillColor),
          },
        }),
        appearance: new Cesium.PerInstanceColorAppearance({ translucent: true, flat: true }),
      }))
      selectionLinePrimitive = ground.add(new Cesium.GroundPolylinePrimitive({
        geometryInstances: new Cesium.GeometryInstance({
          geometry: new Cesium.GroundPolylineGeometry({
            positions: closedPositions,
            width: 3,
          }),
          attributes: {
            color: Cesium.ColorGeometryInstanceAttribute.fromColor(lineColor),
          },
        }),
        appearance: new Cesium.PolylineColorAppearance({ translucent: true }),
      }))
      var waitForGroundReady = function () {
        if (generation !== committedSelectionGeneration) return
        var fillReady = !selectionFillPrimitive || selectionFillPrimitive.ready !== false
        var lineReady = !selectionLinePrimitive || selectionLinePrimitive.ready !== false
        if (fillReady && lineReady) {
          committedSelectionUsesFallback = false
          if (selectionSvgEl) selectionSvgEl.innerHTML = ''
          return
        }
        requestAnimationFrame(waitForGroundReady)
      }
      requestAnimationFrame(waitForGroundReady)
    } catch (err) {
      committedSelectionUsesFallback = true
      log('error', '选区地图高亮降级为屏幕覆盖层：' + (err && err.message ? err.message : String(err)))
    }
  }

  var committedSelectionRenderPending = false
  function scheduleCommittedSelectionRender() {
    if (!committedSelectionUsesFallback || committedSelectionRenderPending) return
    committedSelectionRenderPending = true
    requestAnimationFrame(function () {
      committedSelectionRenderPending = false
      renderCommittedSelectionFallback(currentSelectionCoordinates())
    })
  }
  viewer.camera.changed.addEventListener(scheduleCommittedSelectionRender)
  viewer.camera.moveEnd.addEventListener(scheduleCommittedSelectionRender)
  window.addEventListener('resize', scheduleCommittedSelectionRender)

  function paintPolygon() {
    if (!svgEl) return
    var points = []
    for (var i = 0; i < polyCartesians.length; i++) {
      var win = projectToWindow(polyCartesians[i])
      if (win) points.push(win.x.toFixed(1) + ',' + win.y.toFixed(1))
    }
    var html = ''
    if (points.length >= 2) {
      var body = points.join(' ')
      if (cursorWindow) body += ' ' + cursorWindow.x.toFixed(1) + ',' + cursorWindow.y.toFixed(1)
      html += '<polygon class="poly-fill" points="' + body + '"></polygon>'
      html += '<polyline class="poly-line" points="' + body + '"></polyline>'
    }
    for (var j = 0; j < points.length; j++) {
      var pair = points[j].split(',')
      html += '<circle class="poly-pt" cx="' + pair[0] + '" cy="' + pair[1] + '" r="3.5"></circle>'
    }
    svgEl.innerHTML = html
  }

  function finishPolygon() {
    if (polyCartesians.length < 3) { setHint('至少需要 3 个顶点'); return }
    var lastWindow = projectToWindow(polyCartesians[polyCartesians.length - 1])
    if (lastWindow) annotationAnchorPoint = { x: lastWindow.x, y: lastWindow.y }
    var lastCartesian = polyCartesians[polyCartesians.length - 1]
    var lastCartographic = lastCartesian ? Cesium.Cartographic.fromCartesian(lastCartesian) : null
    if (lastCartographic) {
      annotationGeoAnchor = [
        Cesium.Math.toDegrees(lastCartographic.longitude),
        Cesium.Math.toDegrees(lastCartographic.latitude),
      ]
    }
    var ring = []
    for (var i = 0; i < polyCartesians.length; i++) {
      var c = Cesium.Cartographic.fromCartesian(polyCartesians[i])
      if (!c) continue
      ring.push([Cesium.Math.toDegrees(c.longitude), Cesium.Math.toDegrees(c.latitude)])
    }
    exitMode()
    if (ring.length < 3) { setHint('无法将顶点解析为经纬度'); return }
    setHint('多边形，共 ' + ring.length + ' 个顶点')
    commitSelection({ kind: 'polygon', polygon: ring })
  }

  function selectionWithOptions(selection) {
    var bufferEl = $('buffer')
    var result = selection.kind === 'bbox'
      ? { kind: 'bbox', bbox: selection.bbox.slice() }
      : { kind: 'polygon', polygon: selection.polygon.map(function (pair) { return pair.slice() }) }
    var buffer = bufferEl ? parseFloat(bufferEl.value) : NaN
    if (isFinite(buffer) && buffer > 0) result.bufferMeters = buffer
    return result
  }

  function syncSelection(eventPayload) {
    if (selectionSync && selectionSync.id === eventPayload.selectionId) return selectionSync.promise
    var promise = sendSessionEvent('selection.changed', eventPayload)
    selectionSync = { id: eventPayload.selectionId, promise: promise }
    promise.then(function (ack) {
      log('ok', '选区已同步 — ' + eventPayload.selectionId + (ack && ack.duplicate ? '（重复事件）' : ''))
    }, function (err) {
      if (selectionSync && selectionSync.id === eventPayload.selectionId) selectionSync = null
      log('error', '选区同步失败：' + (err && err.message ? err.message : String(err)))
    })
    return promise
  }

  function commitSelection(selection) {
    var querySelection = selectionWithOptions(selection)
    var selectionId = 'selection_' + Date.now() + '_' + (++selectionCounter)
    var eventPayload = {
      selectionId: selectionId,
      kind: querySelection.kind,
    }
    if (querySelection.kind === 'bbox') eventPayload.bbox = querySelection.bbox.slice()
    else eventPayload.polygon = querySelection.polygon.map(function (pair) { return pair.slice() })
    if (querySelection.bufferMeters !== undefined) eventPayload.bufferMeters = querySelection.bufferMeters
    if (pendingMapInteraction && pendingMapInteraction.interactionId) {
      eventPayload.interactionId = pendingMapInteraction.interactionId
    }

    currentSelection = eventPayload
    pendingMapInteraction = null
    renderCommittedSelection()
    updateNoteSelectionState()
    syncSelection(eventPayload)
    query(querySelection)
    closeToolPanel()
    showAnnotationBar(annotationAnchorPoint)
  }

  function clearSelection() {
    exitMode()
    currentSelection = null
    selectionSync = null
    lastResult = null
    clearCommittedSelection()
    hideAnnotationBar()
    updateNoteSelectionState()
    setHint('空闲')
    if (resultEl) resultEl.innerHTML = '选择一种框选方式，然后在地球上绘制。可先运行 <span class="dim">加载示例 GeoJSON</span> 准备可选数据。'
    sendSessionEvent('selection.cleared', {}).then(function () {
      log('ok', '选区已清除')
    }).catch(function (err) {
      log('error', '清除选区状态同步失败：' + (err && err.message ? err.message : String(err)))
    })
  }

  function clearMapFeedbackAfterSubmit() {
    var noteIds = noteRecords.map(function (note) { return note.id })
    noteRecords = []
    renderNoteMarkers()
    var mapNoteInput = $('mapNote')
    if (mapNoteInput) mapNoteInput.value = ''
    if (annotationInput) annotationInput.value = ''
    if (currentSelection) clearSelection()
    else {
      hideAnnotationBar()
      updateNoteSelectionState()
    }
    clearActiveMeasurement()
    clearActiveSpatialQuery()
    for (var i = 0; i < noteIds.length; i++) {
      sendSessionEvent('note.deleted', { noteId: noteIds[i] }).catch(function (err) {
        log('error', '清理地图备注状态失败：' + (err && err.message ? err.message : String(err)))
      })
    }
    if (noteStatusEl) noteStatusEl.textContent = '已发送，地图备注和选区已清除'
    log('ok', '对话已发送，地图备注和选区已清除')
  }

  function removeMapFeedbackReference(noteId) {
    var note = noteRecords.find(function (item) { return item.id === noteId })
    // A selection-only handoff uses the selection ID as the reference ID;
    // no note.submitted record exists for that entry.
    if (!note) {
      if (currentSelection && currentSelection.selectionId === noteId) clearSelection()
      return
    }
    var selectionId = note.selectionId || null
    if (note.feedbackKind === 'measurement') clearActiveMeasurement()
    if (note.feedbackKind === 'spatial-query') clearActiveSpatialQuery()
    removeNoteRecord(noteId).then(function () {
      if (
        selectionId &&
        currentSelection &&
        currentSelection.selectionId === selectionId &&
        !noteRecords.some(function (item) { return item.selectionId === selectionId })
      ) {
        clearSelection()
      } else if (editingNoteId === noteId) {
        hideAnnotationBar()
      }
      if (noteStatusEl) noteStatusEl.textContent = '已移除地图引用'
      log('ok', '地图引用已移除 — ' + noteId)
    })
  }

  function handleParentMessage(event) {
    var token = mcpAppParentToken()
    if (token) {
      if (event.source !== window.parent) return
      var appPayload = event.data
      if (!appPayload || typeof appPayload !== 'object') return
      if (appPayload.parentToken !== token || appPayload.version !== 1 || appPayload.sessionId !== SESSION) return
      if (appPayload.type === 'cesium-mcp.clear-map-feedback') clearMapFeedbackAfterSubmit()
      if (appPayload.type === 'cesium-mcp.remove-map-reference' && typeof appPayload.noteId === 'string') {
        removeMapFeedbackReference(appPayload.noteId)
      }
      return
    }
    var origin = parentMessageOrigin()
    if (!origin || event.origin !== origin || event.source !== window.parent) return
    var payload = event.data
    if (!payload || typeof payload !== 'object') return
    if (payload.version !== 1 || payload.sessionId !== SESSION) return
    if (payload.type === 'cesium-mcp.clear-map-feedback') clearMapFeedbackAfterSubmit()
    if (payload.type === 'cesium-mcp.remove-map-reference' && typeof payload.noteId === 'string') {
      removeMapFeedbackReference(payload.noteId)
    }
  }

  window.addEventListener('message', handleParentMessage)

  function query(selection) {
    var selectEl = $('predicate')
    var params = { selection: selection, predicate: selectEl ? selectEl.value : 'intersects' }
    log('send', '\\u2192 区域选择（' + selectionKindLabel(selection.kind) + '）')
    bridge.execute({ action: 'selectByArea', params: params }).then(function (res) {
      if (!res || res.success === false) throw new Error((res && res.message) || '区域选择失败')
      lastResult = res.data
      renderResult(res.data)
      log('ok', '区域选择完成')
    }).catch(function (err) {
      var message = err && err.message ? err.message : String(err)
      log('error', '区域选择失败：' + message)
      if (resultEl) resultEl.innerHTML = '<div class="res-empty">选择失败：' + escapeHtml(message) + '</div>'
    })
  }

  function renderResult(r) {
    if (!resultEl) return
    if (!r) { resultEl.innerHTML = '<div class="res-empty">暂无结果。</div>'; return }
    var html = '<div class="res-big">匹配 <b>' + r.matchedCount + '</b> 个 <span class="dim">/ 已扫描 ' + r.scannedCount + ' 个</span></div>'
    var meta = []
    if (r.area) meta.push('面积 ' + fmt(r.area.value, 1) + ' ' + r.area.unit)
    meta.push(r.scannedLayerCount + ' 个图层')
    meta.push('空间关系：' + predicateLabel(r.predicate))
    if (r.truncated) meta.push('结果已达到数量上限')
    html += '<div class="res-meta">' + escapeHtml(meta.join(' · ')) + '</div>'
    if (r.bounds) {
      html += '<div class="res-mono">边界 ' + fmt(r.bounds.west, 4) + ', ' + fmt(r.bounds.south, 4) + ', ' + fmt(r.bounds.east, 4) + ', ' + fmt(r.bounds.north, 4) + '</div>'
    }
    var matched = r.matched || []
    if (matched.length) {
      html += '<div class="res-list">'
      var shown = Math.min(matched.length, 8)
      for (var i = 0; i < shown; i++) {
        var f = matched[i]
        var name = f.label || f.id || ('要素 #' + f.featureIndex)
        html += '<div class="res-row">'
        html += '<span class="res-type">' + escapeHtml(geometryTypeLabel(f.geometryType || '?')) + '</span>'
        html += '<span class="res-name">' + escapeHtml(name) + '</span>'
        if (f.distanceMeters !== undefined) html += '<span class="res-layer">' + fmt(f.distanceMeters, 0) + ' m</span>'
        html += '<span class="res-layer">' + escapeHtml(f.layerId) + '</span>'
        html += '</div>'
      }
      if (matched.length > shown) html += '<div class="res-row dim">另有 ' + (matched.length - shown) + ' 个结果</div>'
      html += '</div>'
    } else {
      html += '<div class="res-empty">没有匹配结果。可扩大选区、切换空间关系或设置缓冲距离。</div>'
    }
    resultEl.innerHTML = html
  }

  function highlightResults() {
    if (!lastResult || !lastResult.matched || !lastResult.matched.length) { setHint('没有可高亮的结果'); return }
    var count = 0
    var chain = lastResult.matched.reduce(function (acc, ref) {
      return acc.then(function () {
        return bridge.execute({
          action: 'highlight',
          params: { layerId: ref.layerId, featureIndex: ref.featureIndex, color: '#FF6A3D' },
        }).then(function () { count++ }).catch(function () { })
      })
    }, Promise.resolve())
    chain.then(function () {
      setHint('已高亮 ' + count + ' 个要素')
      log('ok', '已高亮 ' + count + ' 个要素')
    })
  }

  function clearHighlight() {
    bridge.execute({ action: 'highlight', params: { clear: true } }).then(function () {
      setHint('高亮已清除')
      log('ok', '高亮已清除')
    }).catch(function (err) {
      log('error', '清除高亮失败：' + (err && err.message ? err.message : String(err)))
    })
  }

`
