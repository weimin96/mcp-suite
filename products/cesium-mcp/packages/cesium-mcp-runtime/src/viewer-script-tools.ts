/** Embedded Viewer runtime: tools section. */
export const VIEWER_TOOLS_SCRIPT = `  // ---------- 7. 命令封装 ----------
  function actionLabel(action) {
    var labels = {
      flyTo: '飞到位置',
      setView: '设置视角',
      zoomToExtent: '缩放到范围',
      loadViewpoint: '加载视点',
      addGeoJsonLayer: '添加 GeoJSON 图层',
      addGeoJsonPrimitive: '添加高性能 GeoJSON 图层',
      addHeatmap: '添加热力图',
      addFlowLineLayer: '添加飞线 / OD 图层',
      addBarChartLayer: '添加 3D 柱状专题',
      addPulsePointLayer: '添加动态扩散点',
      listLayers: '读取图层',
      removeLayer: '删除图层',
      clearAll: '清空地图',
      setLayerVisibility: '设置图层可见性',
      updateLayerStyle: '更新图层样式',
      screenshot: '地图截图',
      selectByArea: '区域选择',
      highlight: '高亮要素',
    }
    return labels[action] || action
  }

  var legendLayerId = null

  function legendNumber(value) {
    if (typeof value !== 'number' || !isFinite(value)) return String(value)
    var abs = Math.abs(value)
    if (abs >= 1000000) return (value / 1000000).toFixed(abs >= 10000000 ? 0 : 1) + 'M'
    if (abs >= 1000) return (value / 1000).toFixed(abs >= 10000 ? 0 : 1) + 'k'
    if (Number.isInteger(value)) return String(value)
    return String(Number(value.toFixed(2)))
  }

  function hideMapLegend(layerId) {
    var el = document.getElementById('mapLegend')
    if (!el) return
    if (layerId && legendLayerId && layerId !== legendLayerId) return
    legendLayerId = null
    el.textContent = ''
    el.classList.remove('show')
  }

  function updateMapLegend(params) {
    var el = document.getElementById('mapLegend')
    if (!el) return
    var choropleth = params && params.style && params.style.choropleth
    var breaks = choropleth && Array.isArray(choropleth.breaks) ? choropleth.breaks : null
    var colors = choropleth && Array.isArray(choropleth.colors) ? choropleth.colors : null
    if (!choropleth || !breaks || !colors || !breaks.length || !colors.length) {
      if (params && (params.layerId || params.id) === legendLayerId) hideMapLegend()
      return
    }

    el.textContent = ''
    var title = document.createElement('div')
    title.className = 'map-legend-title'
    title.textContent = (params.name || '专题图') + ' · ' + (choropleth.field || '数值')
    el.appendChild(title)

    var thresholdMode = colors.length === breaks.length + 1
    for (var i = 0; i < colors.length; i++) {
      var label
      if (thresholdMode) {
        if (i === 0) label = '≤ ' + legendNumber(breaks[0])
        else if (i === colors.length - 1) label = '> ' + legendNumber(breaks[breaks.length - 1])
        else label = legendNumber(breaks[i - 1]) + ' – ' + legendNumber(breaks[i])
      } else if (breaks.length === colors.length + 1) {
        label = legendNumber(breaks[i]) + ' – ' + legendNumber(breaks[i + 1])
      } else {
        label = '等级 ' + (i + 1)
      }
      var row = document.createElement('div')
      row.className = 'map-legend-row'
      var swatch = document.createElement('span')
      swatch.className = 'map-legend-swatch'
      swatch.style.background = String(colors[i])
      var text = document.createElement('span')
      text.className = 'map-legend-label'
      text.textContent = label
      row.appendChild(swatch)
      row.appendChild(text)
      el.appendChild(row)
    }
    legendLayerId = params.layerId || params.id || null
    el.classList.add('show')
  }

  function run(action, params) {
    log('send', '\\u2192 ' + actionLabel(action))
    return bridge.execute({ action: action, params: params || {} }).then(function (res) {
      if (res && res.success === false) log('error', actionLabel(action) + '：' + (res.message || '执行失败'))
      else log('ok', actionLabel(action) + '执行完成')
      if ((!res || res.success !== false) && action === 'addGeoJsonLayer') updateMapLegend(params || {})
      if ((!res || res.success !== false) && action === 'removeLayer') {
        forgetRestoredRuntimeLayer(params && params.id)
        hideMapLegend(params && params.id)
      }
      if ((!res || res.success !== false) && action === 'clearAll') {
        clearRestoredRuntimeLayers()
        hideMapLegend()
      }
      if (isCameraMutationCommand(action) && (!res || res.success !== false)) {
        return syncCameraView(true).then(function () { return res })
      }
      return res
    }).catch(function (err) {
      log('error', actionLabel(action) + '执行失败：' + (err && err.message ? err.message : String(err)))
      throw err
    })
  }

  function loadAssetLayerFromRuntime(params) {
    if (!params || !params.assetPath) return Promise.reject(new Error('缺少数据文件路径 assetPath'))
    // Map assets are rendered from a bounded preview, but the original asset
    // stays available for GIS analysis and full-fidelity downloads.
    var assetUrl = new URL(params.assetPath, window.location.href)
    if (assetUrl.pathname.indexOf('/data.geojson') >= 0) {
      assetUrl.searchParams.set('preview', '1')
    }
    return fetch(assetUrl.toString(), { headers: runtimeHttpHeaders() })
      .then(function (response) {
        if (response.ok) {
          var simplified = response.headers.get('X-Cesium-Preview-Simplified') === 'true'
          return response.json().then(function (geoJson) {
            return { geoJson: geoJson, simplified: simplified }
          })
        }
        return response.text().then(function (text) {
          var message = text
          try {
            var errorPayload = JSON.parse(text)
            if (errorPayload && typeof errorPayload.error === 'string') message = errorPayload.error
          } catch (error) { /* server returned a non-JSON error */ }
          throw new Error(message || ('数据文件下载失败，HTTP ' + response.status))
        })
      })
      .then(function (loaded) {
        return bridge.addGeoJsonLayer({
          data: loaded.geoJson,
          id: params.layerId || undefined,
          name: params.name || params.assetId || '上传数据',
          dataRefId: params.assetId || undefined,
          renderPreview: loaded.simplified,
          autoFlyTo: params.autoFlyTo !== false,
          style: params.style || undefined,
          labelField: params.labelField || undefined,
          labelStyle: params.labelStyle || undefined,
          cluster: params.cluster || undefined,
        }).then(function (info) {
          return { success: true, data: info, simplifiedPreview: loaded.simplified }
        })
      })
      .then(function (result) {
        if (!result || result.success === false) {
          throw new Error((result && (result.error || result.message)) || 'GeoJSON 图层加载失败')
        }
        var loadedLayer = bridgeResultData(result) || {}
        rememberRestoredRuntimeLayer(
          params.layerId || loadedLayer.id,
          loadedLayer.id || params.layerId,
          params.assetId || loadedLayer.dataRefId,
        )
        var syncPromise = Promise.resolve()
        if (params.reportEvent) {
          var info = bridgeResultData(result) || {}
          var payload = {
            layerId: info.id || params.layerId,
            name: info.name || params.name,
            type: info.type,
            visible: typeof info.visible === 'boolean' ? info.visible : true,
            color: info.color,
            dataRefId: info.dataRefId || params.assetId,
            loadOptions: {
              style: params.style || undefined,
              labelField: params.labelField || undefined,
              labelStyle: params.labelStyle || undefined,
              cluster: params.cluster || undefined,
            },
          }
          syncPromise = sendSessionEvent('layer.added', payload)
          if (!params.strictEvent) {
            syncPromise = syncPromise.catch(function (err) {
              log('error', '图层新增状态同步失败：' + (err && err.message ? err.message : String(err)))
            })
          }
        }
        return syncPromise.then(function () {
          updateMapLegend(params)
          refreshLayers()
          log('ok', '数据图层已加载' + (result.simplifiedPreview ? '（简化预览，原始文件保留）' : '')
            + ' — ' + (params.name || params.assetId || '数据文件'))
          return result
        })
      })
  }

  function restoreAssetVisualizationFromRuntime(params) {
    if (!params || !params.assetPath) return Promise.reject(new Error('缺少数据文件路径 assetPath'))
    var allowedActions = [
      'addHeatmap',
      'addFlowLineLayer',
      'addBarChartLayer',
      'addPulsePointLayer',
      'addProportionalSymbolLayer',
      'addExtrudedPolygonLayer',
    ]
    var action = params.restoreAction
    if (allowedActions.indexOf(action) < 0) {
      return Promise.reject(new Error('不支持的图层恢复动作'))
    }
    return fetch(params.assetPath, { headers: runtimeHttpHeaders() })
      .then(function (response) {
        if (response.ok) return response.json()
        return response.text().then(function (text) {
          throw new Error(text || ('数据文件下载失败，HTTP ' + response.status))
        })
      })
      .then(function (geoJson) {
        var restoreParams = Object.assign({}, params.restoreParams || {}, {
          data: geoJson,
          id: params.layerId || (params.restoreParams && params.restoreParams.id) || undefined,
          name: params.name || (params.restoreParams && params.restoreParams.name) || undefined,
        })
        return bridge.execute({ action: action, params: restoreParams })
      })
      .then(function (result) {
        if (!result || result.success === false) {
          throw new Error((result && (result.error || result.message)) || '专题图层恢复失败')
        }
        var info = bridgeResultData(result) || {}
        rememberRestoredRuntimeLayer(params.layerId || info.id, info.id || params.layerId, params.assetId)
        refreshLayers()
        return result
      })
  }

  function bridgeResultData(result) {
    return result && result.data ? result.data : null
  }

  function restoreMapSessionState(params) {
    var summary = {
      success: true,
      restoredLayers: 0,
      restoredView: false,
      restoredSelection: false,
    }
    var restoreLayers = Array.isArray(params.layers) ? params.layers : []
    var restoredLayerIds = []
    var generation = ++restoreGeneration
    var repairLegacyView = false
    suppressViewSync = true
    restoreNoteRecords(params.notes)

    return bridge.execute({ action: 'listLayers', params: {} }).then(function (listed) {
      var listedData = bridgeResultData(listed)
      var existing = listedData && Array.isArray(listedData.layers) ? listedData.layers.slice() : []
      var chain = Promise.resolve()

      restoreLayers.forEach(function (layer) {
        chain = chain.then(function () {
          var current = null
          for (var i = 0; i < existing.length; i++) {
            if (existing[i].id === layer.id || existing[i].dataRefId === layer.assetId) {
              current = existing[i]
              break
            }
          }

          // A stable layer ID does not imply unchanged geometry: the asset
          // backing a drawing may have been replaced by an editor.
          if (!canReuseRestoredRuntimeLayer(layer, current)) current = null
          var ready = current
            ? Promise.resolve({ success: true, data: current })
            : layer.loadOptions && layer.loadOptions.restoreAction
              ? restoreAssetVisualizationFromRuntime({
                  assetId: layer.assetId,
                  assetPath: layer.assetPath,
                  layerId: layer.id,
                  name: layer.name,
                  restoreAction: layer.loadOptions.restoreAction,
                  restoreParams: layer.loadOptions.restoreParams,
                })
              : loadAssetLayerFromRuntime({
                  assetId: layer.assetId,
                  assetPath: layer.assetPath,
                  layerId: layer.id,
                  name: layer.name,
                  autoFlyTo: false,
                  style: layer.loadOptions && layer.loadOptions.style,
                  labelField: layer.loadOptions && layer.loadOptions.labelField,
                  labelStyle: layer.loadOptions && layer.loadOptions.labelStyle,
                  cluster: layer.loadOptions && layer.loadOptions.cluster,
                })

          return ready.then(function (loaded) {
            var info = bridgeResultData(loaded) || current || { id: layer.id }
            if (info && !current) {
              existing = existing.filter(function (item) { return item.id !== info.id })
              existing.push(info)
            }
            var actualId = info && info.id ? info.id : layer.id
            var updates = Promise.resolve()

            if (typeof layer.visible === 'boolean') {
              updates = updates.then(function () {
                return bridge.execute({
                  action: 'setLayerVisibility',
                  params: { id: actualId, visible: layer.visible },
                }).then(function (result) {
                  if (!result || result.success === false) {
                    throw new Error((result && (result.error || result.message)) || '恢复图层可见性失败')
                  }
                  return result
                })
              })
            }
            if (layer.styleUpdates && typeof layer.styleUpdates === 'object') {
              updates = updates.then(function () {
                var styleParams = { layerId: actualId }
                Object.keys(layer.styleUpdates).forEach(function (key) {
                  styleParams[key] = layer.styleUpdates[key]
                })
                return bridge.execute({ action: 'updateLayerStyle', params: styleParams }).then(function (result) {
                  if (!result || result.success === false) {
                    throw new Error((result && (result.error || result.message)) || '恢复图层样式失败')
                  }
                  rememberLayerCommandStyle('updateLayerStyle', styleParams)
                  return result
                })
              })
            }
            return updates.then(function () {
              rememberRestoredRuntimeLayer(layer.id, actualId, layer.assetId)
              restoredLayerIds.push(actualId)
              summary.restoredLayers++
            })
          })
        })
      })
      return chain.then(function () {
        return pruneObsoleteRestoredRuntimeLayers(params.layers)
      }).then(function () {
        return restoreLayerOrder(restoredLayerIds)
      }).then(function () {
        // Entity creations, including GLB models, are not asset-backed layers.
        // Reconcile them independently and only after the scene layer intent.
        return Array.isArray(params.entities)
          ? reconcileRestoredRuntimeEntities(params.entities) : Promise.resolve()
      })
    }).then(function () {
      var lastView = params.lastView
      if (
        lastView
        && !lastView.sceneMode
        && typeof lastView.height === 'number'
        && lastView.height > 25000000
      ) {
        lastView = null
        repairLegacyView = true
        log('info', '检测到旧版二维视角状态，已恢复默认三维视野。')
      }
      if (!lastView) {
        if (viewer.scene.mode === Cesium.SceneMode.SCENE3D) setPerspectiveBounds(shenzhenBounds(), 0, -45)
        else viewer.camera.setView({ destination: shenzhenBounds() })
        syncSceneModeControl()
        return null
      }
      var viewParams = {
        longitude: lastView.longitude,
        latitude: lastView.latitude,
        height: lastView.height,
        heading: lastView.heading,
        pitch: lastView.pitch,
        roll: lastView.roll,
      }
      var modePromise = lastView.sceneMode === '2D' || lastView.sceneMode === '3D'
        ? bridge.execute({ action: 'setSceneMode', params: { mode: lastView.sceneMode, duration: 0 } })
        : Promise.resolve({ success: true })
      return modePromise.then(function (modeResult) {
        if (!modeResult || modeResult.success === false) {
          throw new Error((modeResult && (modeResult.error || modeResult.message)) || '恢复地图维度失败')
        }
        syncSceneModeControl()
        if (lastView.sceneMode === '2D' && Array.isArray(lastView.bounds) && lastView.bounds.length === 4) {
          return bridge.execute({
            action: 'zoomToExtent',
            params: { bbox: lastView.bounds.slice(), duration: 0 },
          })
        }
        return bridge.execute({ action: 'setView', params: viewParams })
      }).then(function (result) {
        if (!result || result.success === false) {
          throw new Error((result && (result.error || result.message)) || '恢复视角失败')
        }
        summary.restoredView = true
      })
    }).then(function () {
      var selection = params.selection
      if (!selection || (selection.kind !== 'bbox' && selection.kind !== 'polygon')) {
        currentSelection = null
        clearCommittedSelection()
        updateNoteSelectionState()
        return null
      }
      var restored = {
        selectionId: selection.selectionId,
        kind: selection.kind,
      }
      if (selection.kind === 'bbox' && Array.isArray(selection.bbox)) restored.bbox = selection.bbox.slice()
      if (selection.kind === 'polygon' && Array.isArray(selection.polygon)) {
        restored.polygon = selection.polygon.map(function (pair) { return pair.slice() })
      }
      if (typeof selection.bufferMeters === 'number') restored.bufferMeters = selection.bufferMeters
      currentSelection = restored
      pendingMapInteraction = null
      renderCommittedSelection()
      updateNoteSelectionState()

      renderSelectionBufferControls(restored.bufferMeters || 0)
      if (restored.kind === 'bbox' && restored.bbox) {
        setHint('矩形范围 [' + fmt(restored.bbox[0], 3) + ', ' + fmt(restored.bbox[1], 3) + ', ' + fmt(restored.bbox[2], 3) + ', ' + fmt(restored.bbox[3], 3) + ']（已恢复）')
      } else if (restored.polygon) {
        setHint('多边形，共 ' + restored.polygon.length + ' 个顶点（已恢复）')
      }

      var querySelection = restored.kind === 'bbox'
        ? { kind: 'bbox', bbox: restored.bbox.slice() }
        : { kind: 'polygon', polygon: restored.polygon.map(function (pair) { return pair.slice() }) }
      if (restored.bufferMeters !== undefined) querySelection.bufferMeters = restored.bufferMeters
      summary.restoredSelection = true
      query(querySelection)
      return null
    }).then(function () {
      refreshLayers()
      log('ok', '地图会话已恢复 — 修订版本 ' + (params.revision || 0))
      return { success: true, data: summary }
    }).finally(function () {
      return new Promise(function (resolve) {
        setTimeout(function () {
          if (restoreGeneration === generation) suppressViewSync = false
          ensureViewSyncAttached()
          if (restoreGeneration === generation && repairLegacyView) {
            syncCameraView(true).finally(function () { resolve() })
          } else {
            resolve()
          }
        }, 250)
      })
    })
  }

  function uploadAssetForm(form) {
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest()
      xhr.open('POST', '/api/sessions/' + encodeURIComponent(SESSION) + '/assets')
      var headers = runtimeHttpHeaders()
      Object.keys(headers).forEach(function (name) { xhr.setRequestHeader(name, headers[name]) })
      xhr.upload.onprogress = function (event) {
        if (!assetStatusEl || !event.lengthComputable || !event.total) return
        var percent = Math.min(99, Math.round(event.loaded * 100 / event.total))
        assetStatusEl.textContent = '上传中 ' + percent + '%'
      }
      xhr.onload = function () {
        var payload = {}
        if ((xhr.getResponseHeader('content-type') || '').indexOf('application/json') >= 0) {
          try { payload = xhr.responseText ? JSON.parse(xhr.responseText) : {} } catch (err) { /* malformed server error */ }
        }
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve(payload)
        } else {
          var message = xhr.status === 413
            ? '文件超过上传限制（最大 50 MiB），请压缩或拆分后重试'
            : payload.error || ('上传失败（HTTP ' + xhr.status + '）')
          reject(new Error(message))
        }
      }
      xhr.onerror = function () { reject(new Error('数据文件上传网络错误')) }
      xhr.onabort = function () { reject(new Error('数据文件上传已取消')) }
      xhr.send(form)
    })
  }

  var selectedAssetFile = null

  function setSelectedAssetFile(file) {
    selectedAssetFile = file || null
    var nameEl = $('assetFileName')
    var dropzone = $('assetFileDropzone')
    if (nameEl) {
      nameEl.textContent = file ? file.name : '未选择文件'
      nameEl.classList.toggle('has-file', Boolean(file))
    }
    if (dropzone) dropzone.classList.toggle('has-file', Boolean(file))
    if (assetStatusEl && file) assetStatusEl.textContent = '已选择'
  }

  function bindAssetFileUpload() {
    var input = $('assetFile')
    var dropzone = $('assetFileDropzone')
    if (input) {
      input.addEventListener('change', function () {
        setSelectedAssetFile(input.files && input.files[0] ? input.files[0] : null)
      })
    }
    if (!dropzone) return
    ;['dragenter', 'dragover'].forEach(function (type) {
      dropzone.addEventListener(type, function (event) {
        event.preventDefault()
        event.stopPropagation()
        dropzone.classList.add('dragging')
      })
    })
    ;['dragleave', 'drop'].forEach(function (type) {
      dropzone.addEventListener(type, function (event) {
        event.preventDefault()
        event.stopPropagation()
        dropzone.classList.remove('dragging')
      })
    })
    dropzone.addEventListener('drop', function (event) {
      var files = event.dataTransfer && event.dataTransfer.files
      var file = files && files[0]
      if (!file) return
      if (!/[.]zip$/i.test(file.name)) {
        if (assetStatusEl) assetStatusEl.textContent = '请选择 ZIP 格式的 SHP 压缩包'
        return
      }
      setSelectedAssetFile(file)
    })
  }

  function uploadSelectedAsset() {
    var input = $('assetFile')
    var file = selectedAssetFile || (input && input.files && input.files[0])
    if (!file) {
      if (assetStatusEl) assetStatusEl.textContent = '请先选择 ZIP 文件'
      return
    }
    if (file.size > 50 * 1024 * 1024) {
      if (assetStatusEl) assetStatusEl.textContent = '文件超过 50 MiB，请压缩或拆分后重试'
      return
    }
    if (assetStatusEl) assetStatusEl.textContent = '上传中…'
    var uploadedAssetId = null
    var form = new FormData()
    form.append('file', file)
    uploadAssetForm(form).then(function (asset) {
      uploadedAssetId = asset.assetId
      if (assetStatusEl) assetStatusEl.textContent = '上传完成'
      var eventPayload = {
        assetId: asset.assetId,
        name: asset.name,
        format: asset.format,
        mimeType: asset.mimeType,
        size: asset.size,
        metadata: asset.metadata,
      }
      return sendSessionEvent('asset.uploaded', eventPayload, asset.eventId).catch(function (err) {
        log('error', '数据文件事件确认失败：' + (err && err.message ? err.message : String(err)))
      }).then(function () {
        return loadAssetLayerFromRuntime({
          assetId: asset.assetId,
          assetPath: '/api/assets/' + encodeURIComponent(asset.assetId) + '/data.geojson?session=' + encodeURIComponent(SESSION),
          layerId: 'asset-layer:' + asset.assetId,
          name: String(asset.name || file.name).replace(/[.]zip$/i, ''),
          reportEvent: true,
        })
      }).then(function (result) {
        return { asset: asset, result: result }
      })
    }).then(function (loaded) {
      if (assetStatusEl) assetStatusEl.textContent = loaded.result.simplifiedPreview
        ? '已加载简化预览（原始数据保留）' : '加载完成'
      if (input) input.value = ''
      setSelectedAssetFile(null)
      var info = bridgeResultData(loaded.result) || {}
      var assetContext = {
        assetId: loaded.asset.assetId,
        layerId: info.id || ('asset-layer:' + loaded.asset.assetId),
        name: loaded.asset.name || file.name,
        format: loaded.asset.format || 'shapefile',
        metadata: loaded.asset.metadata || {},
      }
      var anchor = assetAnchor(assetContext)
      annotationGeoAnchor = anchor ? anchor.slice() : null
      annotationAnchorPoint = annotationPointForAnchor(anchor)
      showAnnotationBar(annotationAnchorPoint, null, assetContext)
    }).catch(function (err) {
      var message = err && err.message ? err.message : String(err)
      var prefix = uploadedAssetId ? '文件已上传，地图加载失败：' : '文件上传失败：'
      if (assetStatusEl) {
        assetStatusEl.textContent = prefix + message
        assetStatusEl.title = prefix + message
      }
      log('error', prefix + message)
    })
  }

  function showArtifactResult(artifact) {
    latestArtifact = artifact
    if (artifactStatusEl) artifactStatusEl.textContent = artifact.filename || artifact.assetId || '已就绪'
    if (artifactDownloadEl) {
      artifactDownloadEl.style.display = 'inline-block'
      artifactDownloadEl.textContent = '下载 ' + (artifact.filename || '导出文件')
    }
    if (window.parent !== window) {
      postParentMessage({
        type: 'cesium-mcp.artifact-created',
        version: 1,
        sessionId: SESSION,
        artifact: {
          assetId: artifact.assetId,
          filename: artifact.filename,
          mimeType: artifact.mimeType,
          size: artifact.size,
          downloadUrl: artifact.downloadUrl,
        },
      })
    }
  }

  function requestMapExport(type) {
    if (artifactStatusEl) artifactStatusEl.textContent = '导出中…'
    var payload = { type: type }
    if (type === 'selected-features') {
      var predicateEl = $('predicate')
      payload.predicate = predicateEl ? predicateEl.value : 'intersects'
    }
    var headers = runtimeHttpHeaders()
    headers['Content-Type'] = 'application/json'
    return fetch('/api/sessions/' + encodeURIComponent(SESSION) + '/exports', {
      method: 'POST',
      headers: headers,
      body: JSON.stringify(payload),
    }).then(function (response) {
      return response.text().then(function (text) {
        var parsed
        try { parsed = text ? JSON.parse(text) : {} } catch (err) { parsed = { error: text } }
        if (!response.ok) throw new Error(parsed.error || ('导出失败，HTTP ' + response.status))
        return parsed
      })
    }).then(function (artifact) {
      showArtifactResult(artifact)
      log('ok', '地图导出已完成 — ' + (artifact.filename || artifact.assetId || type))
      return artifact
    }).catch(function (err) {
      var message = err && err.message ? err.message : String(err)
      if (artifactStatusEl) artifactStatusEl.textContent = '失败'
      log('error', '地图导出失败：' + message)
      throw err
    })
  }

  function downloadLatestArtifact(event) {
    if (event) event.preventDefault()
    if (!latestArtifact || !latestArtifact.downloadUrl) return
    fetch(latestArtifact.downloadUrl, { headers: runtimeHttpHeaders() }).then(function (response) {
      if (!response.ok) throw new Error('下载失败，HTTP ' + response.status)
      return response.blob()
    }).then(function (blob) {
      var objectUrl = URL.createObjectURL(blob)
      var link = document.createElement('a')
      link.href = objectUrl
      link.download = latestArtifact.filename || '地图导出文件'
      link.style.display = 'none'
      document.body.appendChild(link)
      link.click()
      link.remove()
      setTimeout(function () { URL.revokeObjectURL(objectUrl) }, 0)
    }).catch(function (err) {
      log('error', '导出文件下载失败：' + (err && err.message ? err.message : String(err)))
    })
  }

  function persistMapNote(text, options) {
    options = options || {}
    var noteId = options.noteId || ('note_' + Date.now() + '_' + (++noteCounter))
    var payload = { noteId: noteId, text: text }
    if (Object.prototype.hasOwnProperty.call(options, 'selectionId')) {
      payload.selectionId = options.selectionId
    }
    if (options.assetId) payload.assetId = options.assetId
    if (options.layerId) payload.layerId = options.layerId
    if (options.anchor) payload.anchor = options.anchor.slice()
    return sendSessionEvent('note.submitted', payload).then(function (ack) {
      return {
        noteId: noteId,
        text: text,
        selectionId: options.selectionId || null,
        assetId: options.assetId || null,
        layerId: options.layerId || null,
        anchor: options.anchor ? options.anchor.slice() : null,
        ack: ack,
      }
    })
  }

  function draftSelectionSnapshot(selectionId) {
    if (!selectionId || !currentSelection || currentSelection.selectionId !== selectionId) return null
    var snapshot = currentSelection.kind === 'bbox'
      ? { kind: 'bbox', bbox: currentSelection.bbox.slice() }
      : { kind: 'polygon', pointCount: currentSelection.polygon.length }
    if (typeof currentSelection.bufferMeters === 'number' && currentSelection.bufferMeters > 0) {
      snapshot.bufferMeters = currentSelection.bufferMeters
    }
    return snapshot
  }

  function submitMapNote(sendToAi, sourceInput) {
    var input = sourceInput || $('mapNote')
    var text = input ? input.value.trim() : ''
    var spatialQueryContext = input === annotationInput ? editingSpatialQueryContext : null
    if (!text && sendToAi && input === annotationInput && annotationRequiresSelection && currentSelection && currentSelection.selectionId === editingSelectionId) {
      if (selectionHandoffPending) return Promise.resolve(false)
      selectionHandoffPending = true
      updateAnnotationSubmitState()
      var selectionId = currentSelection.selectionId
      if (noteStatusEl) noteStatusEl.textContent = '同步选区中…'
      return syncSelection(currentSelection).then(function () {
        if (!currentSelection || currentSelection.selectionId !== selectionId) throw new Error('选区已变化，请重新发送')
        if (!postParentMessage({
          type: 'cesium-mcp.add-to-draft',
          version: 1,
          sessionId: SESSION,
          note: {
            id: selectionId,
            text: '请处理我在地图上框选的范围。',
            selectionId: selectionId,
            selection: draftSelectionSnapshot(selectionId),
          },
        })) throw new Error('无法访问父页面')
        if (noteStatusEl) noteStatusEl.textContent = '已加入下一次提问'
        hideAnnotationBar()
        return true
      }).catch(function (err) {
        var message = err && err.message ? err.message : String(err)
        if (noteStatusEl) noteStatusEl.textContent = '发送失败：' + message
        log('error', '发送选区失败：' + message)
        return false
      }).finally(function () {
        selectionHandoffPending = false
        updateAnnotationSubmitState()
      })
    }
    if (!text && sendToAi && spatialQueryContext) {
      if (spatialQueryContext.operation === 'selection-summary') {
        text = '统计并分析当前地图选区。'
      } else if (spatialQueryContext.operation === 'nearest') {
        text = '查询并分析该位置最近的 ' + spatialQueryContext.limit + ' 个相关要素。'
      } else {
        text = '查询并分析该位置 ' + spatialQueryContext.radiusMeters + ' 米范围内的相关要素。'
      }
    }
    if (!text) {
      if (noteStatusEl) noteStatusEl.textContent = '请先填写备注'
      if (input === annotationInput) {
        annotationInput.classList.add('required')
        updateAnnotationSubmitState()
        annotationInput.focus()
      }
      return Promise.resolve(false)
    }
    var noteId = input === annotationInput ? editingNoteId : null
    var assetContext = input === annotationInput ? editingAssetContext : null
    var pointContext = input === annotationInput ? editingPointContext : null
    var featureContext = input === annotationInput ? editingFeatureContext : null
    var measurementContext = input === annotationInput ? editingMeasurementContext : null
    var anchor = input === annotationInput
      ? (
          editingNoteAnchor ||
          (assetContext
            ? assetAnchor(assetContext)
            : featureContext && featureContext.position
              ? [featureContext.position.longitude, featureContext.position.latitude]
            : measurementContext && measurementContext.anchor
              ? measurementContext.anchor.slice()
            : spatialQueryContext && spatialQueryContext.point
              ? [spatialQueryContext.point.longitude, spatialQueryContext.point.latitude]
            : pointContext
              ? [pointContext.longitude, pointContext.latitude]
              : selectionAnchor(currentSelection))
        )
      : selectionAnchor(currentSelection)
    var selectionId = input === annotationInput
      ? (assetContext
          ? null
          : featureContext
            ? null
          : measurementContext
            ? null
          : spatialQueryContext && spatialQueryContext.selectionId
            ? spatialQueryContext.selectionId
          : spatialQueryContext
            ? null
          : pointContext
            ? null
          : (editingSelectionId || (currentSelection && currentSelection.selectionId ? currentSelection.selectionId : null)))
      : (currentSelection && currentSelection.selectionId ? currentSelection.selectionId : null)
    if (input === annotationInput && !noteId && !assetContext && !pointContext && !featureContext && !measurementContext && !spatialQueryContext && (!selectionId || !anchor)) {
      if (noteStatusEl) noteStatusEl.textContent = '请先选择地图位置或范围'
      return Promise.resolve(false)
    }
    if (noteStatusEl) noteStatusEl.textContent = '保存中…'
    return persistMapNote(text, {
      noteId: noteId,
      selectionId: selectionId,
      assetId: assetContext && assetContext.assetId,
      layerId: assetContext && assetContext.layerId ||
        featureContext && featureContext.layerId ||
        spatialQueryContext && spatialQueryContext.sourceFeature && spatialQueryContext.sourceFeature.layerId,
      anchor: anchor,
    }).then(function (saved) {
      if (saved.anchor) {
        var existingNote = noteRecords.find(function (item) { return item.id === saved.noteId })
        var feedbackKind = measurementContext
          ? 'measurement'
          : spatialQueryContext
            ? 'spatial-query'
            : (existingNote && existingNote.feedbackKind) || null
        upsertNoteRecord({
          id: saved.noteId,
          text: saved.text,
          selectionId: saved.selectionId,
          assetId: saved.assetId,
          layerId: saved.layerId,
          anchor: saved.anchor,
          feedbackKind: feedbackKind,
        })
      }
      if (input) input.value = ''
      if (!sendToAi) {
        if (noteStatusEl) noteStatusEl.textContent = '已保存'
        log('ok', '地图备注已保存 — ' + saved.noteId)
        if (input === annotationInput) hideAnnotationBar()
        return true
      }

      var delivered = postParentMessage({
        type: 'cesium-mcp.add-to-draft',
        version: 1,
        sessionId: SESSION,
        note: {
          id: saved.noteId,
          text: text,
          selectionId: saved.selectionId,
          selection: draftSelectionSnapshot(saved.selectionId),
          point: pointContext
            ? {
                longitude: pointContext.longitude,
                latitude: pointContext.latitude,
              }
            : null,
          feature: featureContext
            ? {
                entityId: featureContext.entityId,
                name: featureContext.name,
                type: featureContext.type,
                layerId: featureContext.layerId,
                layerName: featureContext.layerName,
                featureIndex: featureContext.featureIndex,
                position: featureContext.position,
                properties: featureContext.properties,
                truncated: featureContext.truncated,
              }
            : null,
          measurement: measurementContext
            ? {
                mode: measurementContext.mode,
                value: measurementContext.value,
                unit: measurementContext.unit,
                positions: measurementContext.positions.slice(0, 24),
                positionCount: measurementContext.positions.length,
            }
            : null,
          spatialQuery: spatialQueryContext
            ? {
                operation: spatialQueryContext.operation,
                radiusMeters: spatialQueryContext.radiusMeters,
                limit: spatialQueryContext.limit,
                point: spatialQueryContext.point,
                selectionId: spatialQueryContext.selectionId || null,
                sourceFeature: spatialQueryContext.sourceFeature || null,
              }
            : null,
          asset: assetReferenceSnapshot(assetContext),
        },
      })
      if (!delivered) {
        if (noteStatusEl) noteStatusEl.textContent = '已保存；无法访问父页面'
        log('error', '备注已保存，但“发送给智能体”需要嵌入到可信来源的父页面中')
        if (input === annotationInput) hideAnnotationBar()
        return true
      }
      if (noteStatusEl) noteStatusEl.textContent = '已加入下一次提问'
      log('ok', '地图备注已加入父页面下一次提问 — ' + saved.noteId)
      if (input === annotationInput) hideAnnotationBar()
      return true
    }).catch(function (err) {
      var message = err && err.message ? err.message : String(err)
      if (noteStatusEl) noteStatusEl.textContent = '失败'
      log('error', '地图备注处理失败：' + message)
      return false
    })
  }

  /**
   * 示例数据 —— 深圳。
   *
   * 各几何类型拆成独立图层，便于单独验证渲染、样式、图层树和空间选择。
   * 坐标只用于功能演示，不作为测绘数据使用。
   */
  var SAMPLE_POINTS = {
    type: 'FeatureCollection',
    features: [
      { type: 'Feature', properties: { name: '深圳市民中心' }, geometry: { type: 'Point', coordinates: [114.0648, 22.5455] } },
      { type: 'Feature', properties: { name: '平安金融中心' }, geometry: { type: 'Point', coordinates: [114.0505, 22.5364] } },
      { type: 'Feature', properties: { name: '深圳湾公园' }, geometry: { type: 'Point', coordinates: [113.9421, 22.5095] } },
      { type: 'Feature', properties: { name: '莲花山公园' }, geometry: { type: 'Point', coordinates: [114.0588, 22.5629] } },
      { type: 'Feature', properties: { name: '深圳北站' }, geometry: { type: 'Point', coordinates: [114.0296, 22.6099] } },
    ],
  }

  var SAMPLE_LINES = {
    type: 'FeatureCollection',
    features: [
      { type: 'Feature', properties: { name: '深南大道示意' }, geometry: { type: 'LineString', coordinates: [[113.9340, 22.5270], [113.9900, 22.5350], [114.0500, 22.5400], [114.1180, 22.5480]] } },
      { type: 'Feature', properties: { name: '滨海大道示意' }, geometry: { type: 'LineString', coordinates: [[113.9200, 22.5000], [113.9720, 22.5070], [114.0300, 22.5100], [114.0800, 22.5160]] } },
      { type: 'Feature', properties: { name: '北环大道示意' }, geometry: { type: 'LineString', coordinates: [[113.9650, 22.5650], [114.0200, 22.5750], [114.0850, 22.5790], [114.1450, 22.5850]] } },
    ],
  }

  var SAMPLE_OD_LINES = {
    type: 'FeatureCollection',
    features: [
      { type: 'Feature', properties: { name: '福田 → 南山' }, geometry: { type: 'LineString', coordinates: [[114.0648, 22.5455], [113.9450, 22.5320]] } },
      { type: 'Feature', properties: { name: '福田 → 深圳北站' }, geometry: { type: 'LineString', coordinates: [[114.0648, 22.5455], [114.0296, 22.6099]] } },
      { type: 'Feature', properties: { name: '福田 → 罗湖' }, geometry: { type: 'LineString', coordinates: [[114.0648, 22.5455], [114.1260, 22.5480]] } },
      { type: 'Feature', properties: { name: '福田 → 宝安' }, geometry: { type: 'LineString', coordinates: [[114.0648, 22.5455], [113.8830, 22.5550]] } },
    ],
  }

  var SAMPLE_POLYGONS = {
    type: 'FeatureCollection',
    features: [
      { type: 'Feature', properties: { name: '莲花山片区示意' }, geometry: { type: 'Polygon', coordinates: [[[114.0510, 22.5540], [114.0700, 22.5540], [114.0700, 22.5700], [114.0510, 22.5700], [114.0510, 22.5540]]] } },
      { type: 'Feature', properties: { name: '深圳湾片区示意' }, geometry: { type: 'Polygon', coordinates: [[[113.9250, 22.4950], [113.9600, 22.4950], [113.9600, 22.5200], [113.9250, 22.5200], [113.9250, 22.4950]]] } },
      { type: 'Feature', properties: { name: '福田中心区示意' }, geometry: { type: 'Polygon', coordinates: [[[114.0450, 22.5280], [114.0750, 22.5280], [114.0750, 22.5520], [114.0450, 22.5520], [114.0450, 22.5280]]] } },
    ],
  }

  function sampleHeatmapData() {
    var features = []
    for (var y = 0; y < 11; y++) {
      for (var x = 0; x < 15; x++) {
        var longitude = 113.925 + x * 0.016
        var latitude = 22.49 + y * 0.012
        var dx1 = longitude - 114.055
        var dy1 = latitude - 22.545
        var dx2 = longitude - 113.965
        var dy2 = latitude - 22.515
        var weight = 1
          + 12 * Math.exp(-(dx1 * dx1 / 0.0018 + dy1 * dy1 / 0.0010))
          + 7 * Math.exp(-(dx2 * dx2 / 0.0012 + dy2 * dy2 / 0.0008))
        features.push({
          type: 'Feature',
          properties: { weight: Math.round(weight * 100) / 100 },
          geometry: { type: 'Point', coordinates: [longitude, latitude] },
        })
      }
    }
    return { type: 'FeatureCollection', features: features }
  }

  /** 平移到某个取景框（Reset / China overview 共用）。 */
  function flyToBounds(bounds) {
    if (viewer.scene.mode === Cesium.SceneMode.SCENE3D) {
      setPerspectiveBounds(bounds, 0, -45)
    } else {
      viewer.camera.flyTo({ destination: bounds, duration: 0.6 })
    }
    return Promise.resolve()
  }

  var quickActions = {
    china: function () { return flyToBounds(chinaBounds()) },
    shanghai: function () { return run('flyTo', { longitude: 121.4737, latitude: 31.2304, height: 20000, pitch: -40 }) },
    'sample-point': function () {
      return run('addGeoJsonLayer', {
        id: 'sample_point_' + Date.now(),
        name: '深圳示例 · 点',
        data: SAMPLE_POINTS,
        style: { color: '#2563eb', opacity: 0.9, pointSize: 7 },
      }).then(refreshLayers)
    },
    'sample-cluster': function () {
      return run('addGeoJsonLayer', {
        id: 'sample_cluster_' + Date.now(),
        name: '深圳示例 · 聚合点',
        data: sampleHeatmapData(),
        style: { color: '#7c3aed', opacity: 0.9, pointSize: 6 },
        cluster: { enabled: true, pixelRange: 52, minimumClusterSize: 3 },
      }).then(refreshLayers)
    },
    'sample-line': function () {
      return run('addGeoJsonLayer', {
        id: 'sample_line_' + Date.now(),
        name: '深圳示例 · 线',
        data: SAMPLE_LINES,
        style: { color: '#ef4444', opacity: 0.9, strokeWidth: 4 },
      }).then(refreshLayers)
    },
    'sample-polygon': function () {
      return run('addGeoJsonLayer', {
        id: 'sample_polygon_' + Date.now(),
        name: '深圳示例 · 面',
        data: SAMPLE_POLYGONS,
        style: { color: '#22c55e', opacity: 0.65, strokeWidth: 2 },
      }).then(refreshLayers)
    },
    'sample-heatmap': function () {
      return run('addHeatmap', {
        id: 'sample_heatmap_' + Date.now(),
        name: '深圳示例 · GPU 热力图',
        data: sampleHeatmapData(),
        mode: 'kernel',
        radius: 34,
        blur: 0.85,
        intensity: 1.1,
        weightField: 'weight',
      }).then(refreshLayers)
    },
    'sample-grid-heatmap': function () {
      return run('addHeatmap', {
        id: 'sample_grid_heatmap_' + Date.now(),
        name: '深圳示例 · 网格热力',
        data: sampleHeatmapData(),
        mode: 'grid',
        cellSize: 34,
        intensity: 1.15,
        weightField: 'weight',
      }).then(refreshLayers)
    },
    'sample-hex-heatmap': function () {
      return run('addHeatmap', {
        id: 'sample_hex_heatmap_' + Date.now(),
        name: '深圳示例 · 蜂窝热力',
        data: sampleHeatmapData(),
        mode: 'hex',
        cellSize: 38,
        intensity: 1.15,
        weightField: 'weight',
      }).then(refreshLayers)
    },
    'sample-flow-line': function () {
      return run('addFlowLineLayer', {
        id: 'sample_flow_' + Date.now(),
        name: '深圳示例 · 动态飞线',
        data: SAMPLE_LINES,
        mode: 'flow',
        color: '#38bdf8',
        width: 3,
        glowPower: 0.3,
        arcHeight: 5000,
        speed: 0.35,
        pointSize: 7,
      }).then(refreshLayers)
    },
    'sample-od-line': function () {
      return run('addFlowLineLayer', {
        id: 'sample_od_' + Date.now(),
        name: '深圳示例 · OD 迁徙线',
        data: SAMPLE_OD_LINES,
        mode: 'od',
        color: '#f97316',
        width: 3,
        glowPower: 0.35,
        arcHeight: 9000,
        speed: 0.45,
        pointSize: 8,
      }).then(refreshLayers)
    },
    'sample-bar-3d': function () {
      return run('addBarChartLayer', {
        id: 'sample_bar_' + Date.now(),
        name: '深圳示例 · 3D 柱状专题',
        data: sampleHeatmapData(),
        valueField: 'weight',
        color: '#22c55e',
        opacity: 0.85,
        width: 900,
        maxHeight: 9000,
      }).then(refreshLayers)
    },
    'sample-pulse-point': function () {
      return run('addPulsePointLayer', {
        id: 'sample_pulse_' + Date.now(),
        name: '深圳示例 · 动态扩散点',
        data: sampleHeatmapData(),
        valueField: 'weight',
        color: '#f43f5e',
        opacity: 0.9,
        pointSize: 8,
        pulseScale: 2,
        speed: 0.8,
      }).then(refreshLayers)
    },
    reset: function () { return flyToBounds(shenzhenBounds()) },
    'point-note': function () {
      startPointNoteMode()
      return Promise.resolve()
    },
    'identify-note': function () {
      startIdentifyMode()
      return Promise.resolve()
    },
    screenshot: function () { return run('screenshot', {}).then(showScreenshot) },
    clear: function () { return clearAll() },
  }

  var quickGrid = document.querySelector('[data-quick]')
  if (quickGrid) {
    document.addEventListener('click', function (e) {
      var btn = e.target && e.target.closest ? e.target.closest('[data-quick]') : null
      if (!btn) return
      var fn = quickActions[btn.getAttribute('data-quick')]
      if (fn) fn().catch(function () { /* run() 已记日志 */ })
    })
  }

  function clearAll() {
    return run('clearAll', {}).then(function (res) {
      if (res && res.success === false) {
        throw new Error(res.error || res.message || '清空地图失败')
      }
      var events = [sendSessionEvent('layers.cleared', {})]
      if (currentSelection) events.push(sendSessionEvent('selection.cleared', {}))
      return Promise.all(events)
    }).then(function () {
      currentSelection = null
      selectionSync = null
      lastResult = null
      clearCommittedSelection()
      clearActiveMeasurement()
      clearActiveSpatialQuery()
      hideAnnotationBar()
      return refreshLayers()
    }).then(function () {
      log('info', '已清空全部图层和实体')
    })
  }

  function showScreenshot(res) {
    var dataUrl = res && res.data && res.data.dataUrl
    if (!dataUrl) return
    var img = $('shotImg'), card = $('shot')
    if (img) img.src = dataUrl
    if (card) card.classList.add('show')
  }

  var shotDownload = $('shotDownload')
  if (shotDownload) shotDownload.addEventListener('click', function () {
    var img = $('shotImg')
    if (!img || !img.src) return
    var a = document.createElement('a')
    a.href = img.src
    a.download = 'cesium_viewer_' + Date.now() + '.png'
    a.click()
  })
  var shotClose = $('shotClose')
  if (shotClose) shotClose.addEventListener('click', function () {
    var card = $('shot')
    if (card) card.classList.remove('show')
  })

`
