/** Embedded Viewer runtime: layers section. */
export const VIEWER_LAYERS_SCRIPT = `  // ---------- 9. 图层列表 ----------
  function refreshLayers() {
    if (!bridge || !layerListEl) return Promise.resolve()
    return bridge.execute({ action: 'listOrderedLayers', params: {} }).then(function (res) {
      renderLayers((res && res.data && res.data.layers) || [])
    }).catch(function (err) {
      log('error', '读取图层失败：' + (err && err.message ? err.message : String(err)))
    })
  }

  function isLayerMutationCommand(action) {
    return [
      'addGeoJsonLayer',
      'addGeoJsonPrimitive',
      'addHeatmap',
      'addFlowLineLayer',
      'addBarChartLayer',
      'addPulsePointLayer',
      'addProportionalSymbolLayer',
      'addExtrudedPolygonLayer',
      'load3dTiles',
      'load3dGaussianSplat',
      'loadImageryService',
      'loadCzml',
      'loadKml',
      'playTrajectory',
      'addLabel',
      'setLayerVisibility',
      'removeLayer',
      'clearAll',
      'updateLayerStyle',
    ].indexOf(action) >= 0
  }

  function rememberLayerCommandStyle(action, params) {
    if (!params) return
    var id = params.layerId || params.id
    if (!id) return
    if (action === 'removeLayer') {
      delete layerUiStyles[id]
      return
    }
    var cached = layerUiStyles[id] || {}
    if (action === 'updateLayerStyle') {
      var buckets = ['layerStyle', 'primitiveStyle', 'heatmapStyle', 'clusterStyle', 'trajectoryStyle', 'flowStyle', 'barStyle', 'pulseStyle', 'symbolStyle', 'extrusionStyle', 'imageryStyle', 'labelStyle', 'tileStyle']
      for (var b = 0; b < buckets.length; b++) {
        var bucket = buckets[b]
        var style = params[bucket]
        if (!style) continue
        for (var styleKey in style) {
          if (!Object.prototype.hasOwnProperty.call(style, styleKey)) continue
          var cachedValue = style[styleKey]
          if (bucket === 'tileStyle' && styleKey === 'color') {
            var tileColorMatch = String(cachedValue).match(/#[0-9a-fA-F]{6}/)
            if (tileColorMatch) cachedValue = tileColorMatch[0]
          }
          if (bucket === 'tileStyle' && styleKey === 'pointSize') {
            cachedValue = Number(cachedValue)
          }
          cached[bucket + ':' + styleKey] = cachedValue
          if (bucket === 'layerStyle') cached[styleKey] = cachedValue
        }
      }
      if (params.imageryStyle && params.imageryStyle.alpha !== undefined) cached.opacity = params.imageryStyle.alpha
      if (params.labelStyle && params.labelStyle.fillColor) cached.color = params.labelStyle.fillColor
      if (params.tileStyle && params.tileStyle.color) {
        var match = String(params.tileStyle.color).match(/#[0-9a-fA-F]{6}/)
        if (match) cached.color = match[0]
      }
    }
    layerUiStyles[id] = cached
  }

  function normalizedColor(value) {
    return /^#[0-9a-fA-F]{6}$/.test(String(value || '')) ? String(value) : '#3B82F6'
  }

  function styleControlParams(input, value) {
    var id = input.getAttribute('data-id')
    var target = input.getAttribute('data-style-target')
    var paramKey = input.getAttribute('data-style-param')
    var transform = input.getAttribute('data-style-transform') || 'identity'
    var inputType = input.getAttribute('data-style-input') || input.type
    if (!id || !target || !paramKey) return null
    var transformed
    if (inputType === 'gradient') {
      var gradientField = input.closest('.layer-style-field')
      if (!gradientField) return null
      transformed = {}
      gradientField.querySelectorAll('input[data-gradient-stop]').forEach(function (gradientInput) {
        transformed[gradientInput.getAttribute('data-gradient-stop')] = gradientInput.value
      })
    } else if (transform === 'tileColor') {
      transformed = "color('" + value + "')"
    } else if (transform === 'stringNumber') {
      var stringNumeric = Number(value)
      if (!isFinite(stringNumeric)) return null
      transformed = String(stringNumeric)
    } else if (transform === 'boolean' || inputType === 'checkbox') {
      transformed = Boolean(value)
    } else if (transform === 'number' || inputType !== 'color') {
      transformed = Number(value)
      if (!isFinite(transformed)) return null
    } else {
      transformed = value
    }

    var params = { layerId: id }
    params[target] = {}
    params[target][paramKey] = transformed
    return params
  }

  function styleControlSection(control) {
    if (control.target === 'clusterStyle') return '聚合'
    if (control.target === 'labelStyle') return '标注'
    if (control.target === 'imageryStyle') return '影像'
    if (control.target === 'heatmapStyle') return '热力'
    if (control.target === 'trajectoryStyle') return '轨迹'
    if (control.target === 'flowStyle') return '飞线'
    if (control.target === 'barStyle') return '柱状'
    if (control.target === 'pulseStyle') return '动态效果'
    if (control.target === 'symbolStyle') return '比例符号'
    if (control.target === 'extrusionStyle') return '立体'
    if (control.target === 'tileStyle') return '3D 样式'
    if (control.key === 'heightOffset' || control.key === 'extrudedHeight') return '高度与立体'
    return '基础样式'
  }

  function styleCacheKey(control) {
    return control.target + ':' + (control.paramKey || control.key)
  }

  function layerLabelControls(layer) {
    if (!layer.labelField) return []
    return [
      { label: '文字颜色', key: 'labelFillColor', input: 'color', defaultValue: '#FFFFFF', target: 'labelStyle', paramKey: 'fillColor' },
      { label: '描边颜色', key: 'labelOutlineColor', input: 'color', defaultValue: '#000000', target: 'labelStyle', paramKey: 'outlineColor' },
      { label: '字号', key: 'labelFontSize', input: 'number', defaultValue: 14, target: 'labelStyle', paramKey: 'fontSize', min: 8, max: 96, step: 1, transform: 'number' },
      { label: '描边宽度', key: 'labelOutlineWidth', input: 'number', defaultValue: 2, target: 'labelStyle', paramKey: 'outlineWidth', min: 0, max: 16, step: 1, transform: 'number' },
      { label: '缩放', key: 'labelScale', input: 'range', defaultValue: 1, target: 'labelStyle', paramKey: 'scale', min: 0.1, max: 4, step: 0.1, transform: 'number' },
      { label: '显示背景', key: 'labelShowBackground', input: 'checkbox', defaultValue: false, target: 'labelStyle', paramKey: 'showBackground', transform: 'boolean' },
      { label: '背景颜色', key: 'labelBackgroundColor', input: 'color', defaultValue: '#111827', target: 'labelStyle', paramKey: 'backgroundColor' },
    ]
  }

  function styleField(control, id, current) {
    var inputType = control.input
    var attrs = ' data-style-key="' + escapeHtml(control.key) + '" data-id="' + id + '"' +
      ' data-style-target="' + escapeHtml(control.target) + '"' +
      ' data-style-param="' + escapeHtml(control.paramKey || control.key) + '"' +
      ' data-style-transform="' + escapeHtml(control.transform || 'identity') + '"' +
      ' data-style-input="' + escapeHtml(inputType) + '"' +
      ' data-default="' + escapeHtml(String(control.defaultValue)) + '"'
    if (control.min !== undefined) attrs += ' min="' + control.min + '"'
    if (control.max !== undefined) attrs += ' max="' + control.max + '"'
    if (control.step !== undefined) attrs += ' step="' + control.step + '"'

    var valueText = escapeHtml(String(current))
    if (inputType === 'gradient') {
      var gradient = current && typeof current === 'object' ? current : control.defaultValue
      var preferredStops = ['0', '0.25', '0.5', '0.75', '1']
      var stops = ''
      for (var g = 0; g < preferredStops.length; g++) {
        var stop = preferredStops[g]
        var colorValue = normalizedColor(gradient[stop] || gradient[Number(stop)] || '#3B82F6')
        stops += '<label class="layer-gradient-stop"><input type="color"' + attrs +
          ' data-gradient-stop="' + stop + '" value="' + colorValue + '"><span>' +
          Math.round(Number(stop) * 100) + '%</span></label>'
      }
      return '<div class="layer-style-field gradient-field"><label>' + control.label +
        '</label><div class="layer-gradient-control">' + stops + '</div></div>'
    }
    if (inputType === 'color') {
      return '<div class="layer-style-field color-field"><label>' + control.label +
        '</label><div class="layer-color-control"><input type="color"' + attrs + ' value="' + valueText +
        '"><code>' + valueText.toUpperCase() + '</code></div></div>'
    }
    if (inputType === 'range') {
      return '<div class="layer-style-field range-field"><label>' + control.label +
        '<span class="layer-style-value">' + valueText + '</span></label><div class="layer-range-control">' +
        '<input type="range"' + attrs + ' value="' + valueText + '">' +
        '<input type="number" class="layer-range-number"' + attrs + ' value="' + valueText + '"></div></div>'
    }
    if (inputType === 'checkbox') {
      return '<div class="layer-style-field checkbox-field"><label>' + control.label +
        '</label><label class="layer-switch"><input type="checkbox"' + attrs + (current ? ' checked' : '') +
        '><span></span></label></div>'
    }
    return '<div class="layer-style-field"><label>' + control.label + '</label><input type="' + inputType + '"' +
      attrs + ' value="' + valueText + '"></div>'
  }

  function layerStyleEditor(layer, id, type) {
    var spec = resolveLayerTypeSpec(layer.type || type)
    if (!spec) return '<div class="layer-style-empty">当前图层暂不支持可视化样式调整。</div>'
    var cached = layerUiStyles[layer.id] || {}
    if (!cached.color && layer.color) cached.color = layer.color
    if (layer.style && typeof layer.style === 'object') {
      Object.keys(layer.style).forEach(function (styleKey) {
        cached['layerStyle:' + styleKey] = layer.style[styleKey]
        cached[styleKey] = layer.style[styleKey]
      })
    }
    layerUiStyles[layer.id] = cached

    var controls = spec.controls.slice().concat(layerLabelControls(layer))
    var sections = {}
    var sectionOrder = []
    for (var i = 0; i < controls.length; i++) {
      var control = controls[i]
      var section = styleControlSection(control)
      if (!sections[section]) {
        sections[section] = []
        sectionOrder.push(section)
      }
      sections[section].push(control)
    }

    var html = ''
    for (var s = 0; s < sectionOrder.length; s++) {
      var sectionName = sectionOrder[s]
      var fields = ''
      var sectionControls = sections[sectionName]
      for (var c = 0; c < sectionControls.length; c++) {
        var control = sectionControls[c]
        var current = cached[styleCacheKey(control)]
        if (current === undefined && control.target === 'layerStyle') current = cached[control.key]
        if (current === undefined && control.target === 'clusterStyle' && layer.cluster) {
          current = layer.cluster[control.paramKey || control.key]
        }
        if (current === undefined && control.target === 'labelStyle' && layer.labelStyle) {
          current = layer.labelStyle[control.paramKey || control.key]
        }
        if (
          current === undefined
          && control.target === 'layerStyle'
          && control.key === 'fillOpacity'
          && layer.style
          && typeof layer.style.opacity === 'number'
        ) current = layer.style.opacity * 0.4
        if (
          current === undefined
          && control.target === 'layerStyle'
          && control.key === 'outlineColor'
          && layer.color
        ) current = layer.color
        if (
          current === undefined
          && control.target === 'layerStyle'
          && control.key === 'outlineWidth'
          && layer.style
          && typeof layer.style.strokeWidth === 'number'
        ) current = layer.style.strokeWidth
        if (current === undefined) current = control.defaultValue
        if (control.input === 'color') current = normalizedColor(current)
        fields += styleField(control, id, current)
      }
      html += '<section class="layer-style-section"><div class="layer-style-section-title">' + sectionName +
        '</div><div class="layer-style-grid">' + fields + '</div></section>'
    }
    return html
  }

  function styleEventPayload(params) {
    var style = {}
    var keys = ['labelStyle', 'layerStyle', 'imageryStyle', 'primitiveStyle', 'heatmapStyle', 'clusterStyle', 'trajectoryStyle', 'flowStyle', 'barStyle', 'pulseStyle', 'symbolStyle', 'extrusionStyle', 'tileStyle']
    for (var i = 0; i < keys.length; i++) {
      var key = keys[i]
      if (params[key] !== undefined) style[key] = params[key]
    }
    return { layerId: params.layerId, style: style }
  }

  function syncLayerEvent(type, payload) {
    return sendSessionEvent(type, payload).catch(function (err) {
      log('error', '图层状态同步失败：' + (err && err.message ? err.message : String(err)))
      return null
    })
  }

  function ensureBridgeMutation(result, action) {
    if (result && result.success === false) {
      throw new Error(result.error || result.message || (actionLabel(action) + '执行失败'))
    }
    return result
  }

  var visibleLayerRows = []
  var draggedLayerId = null

  function renderLayers(layers) {
    visibleLayerRows = layers.slice()
    if (!layerListEl) return
    syncAttributeTable(layers)
    sessionLayerCount = layers.length
    updateTreeCount()
    if (!layers.length) {
      layerListEl.innerHTML = '<div class="empty">暂无图层，可通过 SHP 或 GeoJSON 添加空间数据。</div>'
      return
    }
    var html = ''
    for (var i = 0; i < layers.length; i++) {
      var l = layers[i]
      var id = escapeHtml(l.id)
      var type = escapeHtml(l.type || '')
      var typeLabel = escapeHtml(layerTypeLabel(l.type || ''))
      html += '<div class="layer-tree-entry">'
      html += '<div class="layer-tree-row" data-layer-id="' + id + '">'
      html += l.orderGroup
        ? '<span class="layer-drag-handle" draggable="true" data-drag-id="' + id + '" title="拖动排序" aria-label="拖动排序">⠿</span>'
        : '<span class="layer-drag-placeholder" title="该类型暂不支持重排">·</span>'
      html += '<input type="checkbox" data-act="toggle" data-id="' + id + '" title="显示或隐藏图层" data-tooltip="显示或隐藏图层"' + (l.visible !== false ? ' checked' : '') + '>'
      html += '<span class="layer-tree-main">'
      html += '<span class="layer-tree-name">' + escapeHtml(l.name || l.id) + '</span>'
      html += '<span class="layer-tree-type">' + typeLabel + '</span>'
      html += '</span>'
      html += '<span class="layer-tree-actions">'
      if (l.orderGroup) {
        var peers = layers.filter(function (item) { return item.orderGroup === l.orderGroup })
        var peerIndex = peers.findIndex(function (item) { return item.id === l.id })
        html += '<button type="button" class="layer-order-button" data-tooltip="上移图层" data-act="order-up" data-id="' + id + '"' +
          (peerIndex <= 0 ? ' disabled' : '') + ' title="上移图层" data-tooltip="上移图层" aria-label="上移 ' + escapeHtml(l.name || l.id) + '">↑</button>'
        html += '<button type="button" class="layer-order-button" data-tooltip="下移图层" data-act="order-down" data-id="' + id + '"' +
          (peerIndex >= peers.length - 1 ? ' disabled' : '') + ' title="下移图层" data-tooltip="下移图层" aria-label="下移 ' + escapeHtml(l.name || l.id) + '">↓</button>'
      }
      if (l.id.indexOf('drawing_') === 0 && l.dataRefId) {
        html += '<button type="button" class="layer-edit-geometry" data-act="edit-geometry" data-id="' + id + '"' +
          ' title="编辑点线面顶点" data-tooltip="编辑点线面顶点">编辑</button>'
      }
      if (getAttributeSnapshot(l.id)) {
        html += UI_TEMPLATES.layerAttributes.replace(/__LAYER_ID__|__LAYER_NAME__/g, function (part) {
          return part === '__LAYER_ID__' ? id : escapeHtml(l.name || l.id)
        })
      }
      html += UI_TEMPLATES.layerAdjust.replace('__LAYER_ID__', id)
      html += '</span>'
      html += '</div>'
      html += '<div class="layer-style-editor" data-style-panel="' + id + '">'
      html += layerStyleEditor(l, id, type)
      html += '</div>'
      html += '</div>'
    }
    layerListEl.innerHTML = html
  }

  if (layerListEl) {
    layerListEl.addEventListener('click', function (e) {
      var button = e.target && e.target.closest ? e.target.closest('button[data-act]') : null
      if (!button) return
      var id = button.getAttribute('data-id')
      if (button.getAttribute('data-act') === 'order-up' || button.getAttribute('data-act') === 'order-down') {
        var row = visibleLayerRows.find(function (item) { return item.id === id })
        if (!row || !row.orderGroup) return
        var peers = visibleLayerRows.filter(function (item) { return item.orderGroup === row.orderGroup })
        var index = peers.findIndex(function (item) { return item.id === id })
        var offset = button.getAttribute('data-act') === 'order-up' ? -1 : 1
        if (index + offset >= 0 && index + offset < peers.length) {
          void changeLayerOrder(id, peers[index + offset].id)
        }
        return
      }
      if (button.getAttribute('data-act') === 'attributes') {
        var row = button.closest('.layer-tree-row')
        if (openAttributeTable({ id: id, name: row.querySelector('.layer-tree-name').textContent,
          visible: row.querySelector('[data-act="toggle"]').checked })) closeLayerPopover()
        return
      }
      if (button.getAttribute('data-act') === 'edit-geometry') {
        void openDrawingEditor(id)
        return
      }
      if (button.getAttribute('data-act') !== 'adjust') return
      var panel = layerListEl.querySelector('[data-style-panel="' + CSS.escape(id) + '"]')
      if (!panel) return
      var open = panel.classList.toggle('open')
      button.classList.toggle('active', open)
    })
    layerListEl.addEventListener('focusin', function (e) {
      var input = e.target && e.target.closest ? e.target.closest('input[data-style-key]') : null
      if (input) input.setAttribute('data-prev-value', input.type === 'checkbox' ? String(input.checked) : input.value)
    })
    layerListEl.addEventListener('input', function (e) {
      var input = e.target && e.target.closest ? e.target.closest('input[data-style-key]') : null
      if (!input) return
      var field = input.closest('.layer-style-field')
      if (!field) return
      if (input.type === 'range' || input.classList.contains('layer-range-number')) {
        var value = input.value
        field.querySelectorAll('input[data-style-key]').forEach(function (peer) {
          if (peer !== input && peer.type !== 'checkbox') peer.value = value
        })
        var valueLabel = field.querySelector('.layer-style-value')
        if (valueLabel) valueLabel.textContent = value
      }
      if (input.type === 'color') {
        var code = field.querySelector('code')
        if (code) code.textContent = input.value.toUpperCase()
      }
    })
    layerListEl.addEventListener('change', function (e) {
      var input = e.target && e.target.closest ? e.target.closest('input') : null
      if (!input) return
      if (input.getAttribute('data-act') === 'toggle') {
        var id = input.getAttribute('data-id')
        var visible = input.checked
        bridge.execute({ action: 'setLayerVisibility', params: { id: id, visible: visible } })
          .then(function (result) { return ensureBridgeMutation(result, 'setLayerVisibility') })
          .then(function () {
            syncAttributeVisibility(id, visible)
            return syncLayerEvent('layer.visibilityChanged', { layerId: id, visible: visible })
          })
          .then(function () { log('info', (visible ? '已显示图层 ' : '已隐藏图层 ') + id) })
          .catch(function (err) {
            input.checked = !visible
            log('error', '切换图层可见性失败：' + (err && err.message ? err.message : String(err)))
          })
        return
      }
      var kind = input.getAttribute('data-style-key')
      if (!kind) return
      var id = input.getAttribute('data-id')
      var nextValue = input.type === 'checkbox' ? input.checked : input.value
      var params = styleControlParams(input, nextValue)
      if (!params) return
      bridge.execute({ action: 'updateLayerStyle', params: params })
        .then(function (result) { return ensureBridgeMutation(result, 'updateLayerStyle') })
        .then(function () {
          rememberLayerCommandStyle('updateLayerStyle', params)
          input.setAttribute('data-prev-value', input.type === 'checkbox' ? String(input.checked) : input.value)
          return syncLayerEvent('layer.styleChanged', styleEventPayload(params))
        })
        .then(function () { log('info', '图层样式已更新 ' + id) })
        .catch(function (err) {
          var previous = input.getAttribute('data-prev-value')
          if (previous !== null) {
            if (input.type === 'checkbox') input.checked = previous === 'true'
            else input.value = previous
          }
          log('error', '更新图层样式失败：' + (err && err.message ? err.message : String(err)))
        })
    })
  }

  function setLayerOrderFeedback(message, isError) {
    var status = $('layerOrderStatus')
    if (status) {
      status.textContent = message
      status.dataset.error = isError ? 'true' : 'false'
    }
  }

  function changeLayerOrder(sourceId, targetId) {
    var source = visibleLayerRows.find(function (layer) { return layer.id === sourceId })
    var target = visibleLayerRows.find(function (layer) { return layer.id === targetId })
    if (!source || !target || !source.orderGroup || source.orderGroup !== target.orderGroup) {
      setLayerOrderFeedback('仅支持同类可重排图层间调整顺序', true)
      return Promise.resolve()
    }
    var original = visibleLayerRows.filter(function (layer) { return layer.orderGroup === source.orderGroup })
      .map(function (layer) { return layer.id })
    var ordered = original.slice()
    var from = ordered.indexOf(sourceId), to = ordered.indexOf(targetId)
    if (from === to) return Promise.resolve()
    ordered.splice(from, 1)
    ordered.splice(to, 0, sourceId)
    if (!ws || ws.readyState !== 1) {
      setLayerOrderFeedback('请等待会话连接后再排序', true)
      return Promise.resolve()
    }
    setLayerOrderFeedback('正在保存顺序…', false)
    return bridge.execute({ action: 'reorderLayers', params: { layerIds: ordered } })
      .then(function (result) {
        ensureBridgeMutation(result, 'reorderLayers')
        // The Runtime snapshot uses bottom-to-top layer order.
        return sendSessionEvent('layer.orderChanged', { layerIds: ordered.slice().reverse() })
      })
      .then(function () {
        setLayerOrderFeedback('图层顺序已保存', false)
        return refreshLayers()
      })
      .catch(function (err) {
        return bridge.execute({ action: 'reorderLayers', params: { layerIds: original } })
          .catch(function (rollback) {
            log('error', '图层排序回滚失败：' + (rollback && rollback.message ? rollback.message : String(rollback)))
          })
          .then(function () {
            setLayerOrderFeedback('图层排序失败：' + (err && err.message ? err.message : String(err)), true)
            return refreshLayers()
          })
      })
  }

  if (layerListEl) {
    layerListEl.addEventListener('dragstart', function (event) {
      var handle = event.target && event.target.closest ? event.target.closest('[data-drag-id]') : null
      if (!handle || !event.dataTransfer) return
      draggedLayerId = handle.getAttribute('data-drag-id')
      event.dataTransfer.setData('text/plain', draggedLayerId)
      event.dataTransfer.effectAllowed = 'move'
    })
    layerListEl.addEventListener('dragover', function (event) {
      var row = event.target && event.target.closest ? event.target.closest('[data-layer-id]') : null
      var targetId = row && row.getAttribute('data-layer-id')
      var source = visibleLayerRows.find(function (layer) { return layer.id === draggedLayerId })
      var target = visibleLayerRows.find(function (layer) { return layer.id === targetId })
      if (!source || !target || source.id === target.id || !source.orderGroup
        || source.orderGroup !== target.orderGroup) return
      event.preventDefault()
      event.dataTransfer.dropEffect = 'move'
    })
    layerListEl.addEventListener('drop', function (event) {
      var row = event.target && event.target.closest ? event.target.closest('[data-layer-id]') : null
      var targetId = row && row.getAttribute('data-layer-id')
      var sourceId = draggedLayerId
      draggedLayerId = null
      if (!targetId || !sourceId || targetId === sourceId) return
      event.preventDefault()
      void changeLayerOrder(sourceId, targetId)
    })
    layerListEl.addEventListener('dragend', function () { draggedLayerId = null })
  }

  var layerAddForm = $('layerAddForm')
  if (layerAddForm) {
    var addSource = $('layerAddSource')
    var addFile = $('layerAddFile')
    var addUrl = $('layerAddUrl')
    var addFileField = $('layerAddFileField')
    var addUrlField = $('layerAddUrlField')
    var addStatus = $('layerAddStatus')
    var addSubmit = $('layerAddSubmit')
    var geoJsonLimit = 10 * 1024 * 1024
    function setAddSource() {
      var urlMode = addSource.value === 'url'
      addFileField.hidden = urlMode
      addUrlField.hidden = !urlMode
      addFile.disabled = urlMode
      addUrl.disabled = !urlMode
      addStatus.textContent = ''
    }
    function setAddStatus(message, isError) {
      addStatus.textContent = message
      addStatus.dataset.error = isError ? 'true' : 'false'
    }
    async function readRemoteGeoJson(input) {
      var parsed = new URL(input)
      if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
        || parsed.username || parsed.password) throw new Error('请输入有效的 HTTP(S) GeoJSON URL')
      var abort = new window.AbortController()
      var timer = setTimeout(function () { abort.abort() }, 15000)
      try {
        var response = await fetch(parsed.toString(), {
          mode: 'cors', credentials: 'omit', redirect: 'error',
          referrerPolicy: 'no-referrer', signal: abort.signal,
        })
        if (!response.ok) throw new Error('外部数据读取失败（HTTP ' + response.status + '）')
        var declared = Number(response.headers.get('content-length') || 0)
        if (declared > geoJsonLimit) throw new Error('GeoJSON 超过 10 MB 上限')
        if (!response.body) throw new Error('外部数据响应为空')
        var reader = response.body.getReader()
        var parts = [], total = 0
        try {
          while (true) {
            var chunk = await reader.read()
            if (chunk.done) break
            total += chunk.value.byteLength
            if (total > geoJsonLimit) {
              await reader.cancel()
              throw new Error('GeoJSON 超过 10 MB 上限')
            }
            parts.push(chunk.value)
          }
        } finally {
          reader.releaseLock()
        }
        var bytes = new Uint8Array(total), offset = 0
        parts.forEach(function (part) { bytes.set(part, offset); offset += part.byteLength })
        return bytes
      } finally {
        clearTimeout(timer)
      }
    }
    addSource.addEventListener('change', setAddSource)
    setAddSource()
    layerAddForm.addEventListener('submit', async function (event) {
      event.preventDefault()
      if (addSubmit.disabled) return
      addSubmit.disabled = true
      var assetName = '外部数据.geojson'
      try {
        if (!ws || ws.readyState !== 1) throw new Error('请等待地图会话连接')
        var bytes
        if (addSource.value === 'file') {
          var file = addFile.files && addFile.files[0]
          if (!file) throw new Error('请选择 GeoJSON 文件')
          if (!/[.](geojson|json)$/i.test(file.name)) throw new Error('请选择 .geojson 或 .json 文件')
          if (file.size > geoJsonLimit || file.size === 0) throw new Error('文件需小于 10 MB 且不能为空')
          assetName = file.name
          bytes = new Uint8Array(await file.arrayBuffer())
        } else {
          var urlValue = addUrl.value.trim()
          if (!urlValue) throw new Error('请输入 GeoJSON URL')
          var remoteUrl = new URL(urlValue)
          assetName = decodeURIComponent(remoteUrl.pathname.split('/').pop() || '外部数据.geojson')
          if (!/[.](geojson|json)$/i.test(assetName)) assetName = '外部数据.geojson'
          setAddStatus('正在读取远程数据…', false)
          bytes = await readRemoteGeoJson(urlValue)
        }
        setAddStatus('正在保存图层…', false)
        var headers = Object.assign({}, runtimeHttpHeaders(), { 'Content-Type': 'application/geo+json' })
        var assetPath = '/api/sessions/' + encodeURIComponent(SESSION) + '/assets/geojson?filename='
          + encodeURIComponent(assetName)
        var upload = await fetch(assetPath, {
          method: 'POST', credentials: 'same-origin', headers: headers, body: bytes,
        })
        var result = await upload.json()
        if (!upload.ok || !result.assetId) {
          throw new Error(result.error || ('上传失败（HTTP ' + upload.status + '）'))
        }
        await loadAssetLayerFromRuntime({
          assetId: result.assetId,
          assetPath: '/api/assets/' + encodeURIComponent(result.assetId) + '/data.geojson?session='
            + encodeURIComponent(SESSION),
          layerId: 'asset-layer:' + result.assetId,
          name: String(result.name || assetName).replace(/[.](geojson|json)$/i, ''),
          reportEvent: true,
          strictEvent: true,
        })
        layerAddForm.reset()
        setAddSource()
        setAddStatus('图层已添加到当前会话', false)
        await refreshLayers()
      } catch (error) {
        setAddStatus('添加失败：' + (error && error.message ? error.message : String(error)), true)
      } finally {
        addSubmit.disabled = false
      }
    })
  }

  var refreshBtn = $('btnRefreshLayers')
  if (refreshBtn) refreshBtn.addEventListener('click', function () { refreshLayers(); refreshDefaultCatalog() })
  var layerToggle = $('layerToggle')
  var layerPopover = $('layerPopover')
  var layerPopoverClose = $('layerPopoverClose')
  if (layerToggle && layerPopover) {
    var closeLayerPopover = function () {
      layerPopover.classList.remove('open')
      layerToggle.classList.remove('active')
    }
    layerToggle.addEventListener('click', function (e) {
      e.stopPropagation()
      var open = layerPopover.classList.toggle('open')
      layerToggle.classList.toggle('active', open)
      if (open) { refreshLayers(); refreshDefaultCatalog() }
    })
    if (layerPopoverClose) {
      layerPopoverClose.addEventListener('click', function (e) {
        e.stopPropagation()
        closeLayerPopover()
      })
    }
    layerPopover.addEventListener('pointerdown', function (e) { e.stopPropagation() })
    document.addEventListener('pointerdown', closeLayerPopover)
  }

  var sceneModeControl = $('sceneModeControl')
  function currentSceneMode() {
    if (viewer.scene.mode === Cesium.SceneMode.SCENE2D) return '2D'
    if (viewer.scene.mode === Cesium.SceneMode.SCENE3D) return '3D'
    return 'MORPHING'
  }
  function syncSceneModeControl() {
    if (!sceneModeControl) return
    var mode = currentSceneMode()
    configureCameraControls(mode)
    sceneModeControl.querySelectorAll('[data-scene-mode]').forEach(function (button) {
      var active = button.getAttribute('data-scene-mode') === mode
      button.classList.toggle('active', active)
      button.setAttribute('aria-pressed', active ? 'true' : 'false')
    })
  }
  function setSceneModeBusy(busy) {
    if (!sceneModeControl) return
    sceneModeControl.querySelectorAll('[data-scene-mode]').forEach(function (button) {
      button.disabled = busy
    })
  }
  if (sceneModeControl) {
    syncSceneModeControl()
    viewer.scene.morphComplete.addEventListener(syncSceneModeControl)
    sceneModeControl.addEventListener('click', function (e) {
      var button = e.target && e.target.closest ? e.target.closest('[data-scene-mode]') : null
      if (!button || !bridge) return
      var mode = button.getAttribute('data-scene-mode')
      if (mode !== '2D' && mode !== '3D') return
      setSceneModeBusy(true)
      bridge.execute({ action: 'setSceneMode', params: { mode: mode, duration: 0.15 } })
        .then(function (result) {
          if (result && result.success === false) throw new Error(result.error || '场景模式切换失败')
          syncSceneModeControl()
          return syncCameraView(true)
        })
        .catch(function (err) {
          log('error', '切换地图维度失败：' + (err && err.message ? err.message : String(err)))
          syncSceneModeControl()
        })
        .finally(function () { setSceneModeBusy(false) })
    })
  }

`
