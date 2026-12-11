/** Embedded Viewer runtime: layers section. */
export const VIEWER_LAYERS_SCRIPT = `  // ---------- 9. 图层列表 ----------
  function refreshLayers() {
    if (!bridge || !layerListEl) return Promise.resolve()
    return bridge.execute({ action: 'listLayers', params: {} }).then(function (res) {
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

  function renderLayers(layers) {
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
      html += '<div class="layer-tree-row">'
      html += '<input type="checkbox" data-act="toggle" data-id="' + id + '" title="显示或隐藏图层" data-tooltip="显示或隐藏图层"' + (l.visible !== false ? ' checked' : '') + '>'
      html += '<span class="layer-tree-main">'
      html += '<span class="layer-tree-name">' + escapeHtml(l.name || l.id) + '</span>'
      html += '<span class="layer-tree-type">' + typeLabel + '</span>'
      html += '</span>'
      html += '<span class="layer-tree-actions">'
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
