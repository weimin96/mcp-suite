/** Scene checkpoint timeline + isolated, read-only Viewer preview. */
export const VIEWER_HISTORY_SCRIPT = `  // ---------- 会话场景版本历史 ----------
  var sceneHistoryRevision = 0
  var sceneHistoryFingerprint = null
  var sceneHistoryItems = []
  var sceneHistoryPreviewId = null
  var sceneHistoryLoading = false
  var sceneHistoryError = $('historyStatus')

  function historyStatus(message) {
    if (sceneHistoryError) sceneHistoryError.textContent = message || ''
  }

  function sceneHistoryRequest(path, method, body) {
    var headers = runtimeHttpHeaders()
    if (body) headers['Content-Type'] = 'application/json'
    return fetch('/api/sessions/' + encodeURIComponent(SESSION) + path, {
      method: method || 'GET',
      headers: headers,
      ...(body ? { body: JSON.stringify(body) } : {}),
    }).then(function (response) {
      return response.json().then(function (result) {
        if (!response.ok) {
          throw Object.assign(new Error(result.error || ('HTTP ' + response.status)), { status: response.status })
        }
        return result
      })
    })
  }

  function renderSceneHistory(items) {
    var list = $('historyList')
    if (!list) return
    if (!items.length) {
      list.innerHTML = '<div class="history-empty">暂无版本。完成一轮 AI 操作后可保存效果。</div>'
      return
    }
    var html = ''
    for (var i = items.length - 1; i >= 0; i--) {
      var item = items[i]
      var stamp = new Date(item.createdAt)
      var time = isNaN(stamp.getTime()) ? '' : stamp.toLocaleString('zh-CN')
      html += '<div class="history-entry">'
      html += '<span class="history-entry-number">V' + (i + 1) + '</span>'
      html += '<div class="history-entry-content"><strong>' + escapeHtml(item.label) + '</strong>'
      html += '<span>' + escapeHtml(time) + ' · ' + item.layerCount + ' 个图层</span></div>'
      html += '<button type="button" data-scene-preview="' + escapeHtml(item.id) + '" data-tooltip="预览此历史版本">查看</button>'
      html += '</div>'
    }
    list.innerHTML = html
  }

  function refreshSceneHistory() {
    return sceneHistoryRequest('/checkpoints').then(function (result) {
      sceneHistoryRevision = result.revision
      sceneHistoryFingerprint = result.sceneFingerprint
      sceneHistoryItems = result.checkpoints || []
      renderSceneHistory(sceneHistoryItems)
      historyStatus('')
      return result
    }).catch(function (error) {
      historyStatus('读取版本失败：' + (error && error.message ? error.message : String(error)))
      throw error
    })
  }

  function saveSceneHistoryVersion() {
    if (sceneHistoryLoading) return Promise.resolve()
    var input = $('historyLabel')
    var label = input && input.value.trim()
    sceneHistoryLoading = true
    historyStatus('正在保存版本…')
    return sceneHistoryRequest('/checkpoints', 'POST', {
      ...(label ? { label: label } : {}), expectedRevision: sceneHistoryRevision,
    }).then(function () {
      if (input) input.value = ''
      return refreshSceneHistory()
    }).then(function () {
      historyStatus('已保存当前地图效果版本')
    }).catch(function (err) {
      historyStatus(err && err.status === 409
        ? '地图已经发生变化，请刷新历史列表后重试'
        : '保存版本失败：' + (err && err.message ? err.message : String(err)))
    }).finally(function () { sceneHistoryLoading = false })
  }

  function sceneHistoryPreviewUrl(checkpointId) {
    var url = new URL(location.href)
    url.search = ''
    url.hash = ''
    url.searchParams.set('session', SESSION)
    url.searchParams.set('historyPreview', checkpointId)
    return url.toString()
  }

  function closeSceneHistoryPreview() {
    sceneHistoryPreviewId = null
    var overlay = $('historyPreviewOverlay')
    var frame = $('historyPreviewFrame')
    if (overlay) overlay.classList.remove('open')
    if (frame) frame.removeAttribute('src')
  }

  function openSceneHistoryPreview(checkpointId) {
    var item = sceneHistoryItems.find(function (candidate) { return candidate.id === checkpointId })
    if (!item) { historyStatus('目标版本不存在，请刷新历史列表'); return }
    sceneHistoryPreviewId = item.id
    var overlay = $('historyPreviewOverlay')
    var title = $('historyPreviewTitle')
    var frame = $('historyPreviewFrame')
    if (!overlay || !frame) return
    if (title) title.textContent = item.label
    overlay.classList.add('open')
    frame.onload = function () {
      var tokenInput = $('auth-token')
      var token = tokenInput && tokenInput.value ? tokenInput.value : mcpAppParentToken()
      if (!token) return
      // The iframe is same-origin. Supply the token through a direct function
      // call, never through the query string, history, or referrer.
      try {
        var child = frame.contentWindow
        if (child && typeof child.__cesiumHistoryAuthorize === 'function') {
          child.__cesiumHistoryAuthorize(token)
        } else if (child) {
          var auth = child.document.getElementById('auth-token')
          if (auth) auth.value = token
        }
      } catch (err) { historyStatus('无法向只读预览传递会话凭证') }
    }
    frame.src = sceneHistoryPreviewUrl(checkpointId)
    var popover = $('historyPopover')
    if (popover) popover.classList.remove('open')
  }

  function forkSceneHistoryPreview() {
    if (!sceneHistoryPreviewId || sceneHistoryLoading) return Promise.resolve()
    sceneHistoryLoading = true
    var id = sceneHistoryPreviewId
    historyStatus('正在从旧版本创建新分支…')
    return sceneHistoryRequest('/checkpoints/' + encodeURIComponent(id) + '/fork', 'POST', {
      expectedRevision: sceneHistoryRevision,
      expectedSceneFingerprint: sceneHistoryFingerprint,
    }).then(function (result) {
      closeSceneHistoryPreview()
      return refreshSceneHistory().then(function () {
        // If the live browser was not connected at commit time, project the
        // committed scene locally; a later reconnect will also converge.
        if (!result.restored) {
          return sceneHistoryRequest('/scene-current').then(function (payload) {
            return restoreMapSessionState(payload)
          })
        }
        return refreshLayers()
      })
    }).then(function () {
      historyStatus('已创建新分支版本，原有历史保持不变')
    }).catch(function (err) {
      historyStatus(err && err.status === 409
        ? '当前地图或版本已变化：新分支未创建，请刷新历史后重试'
        : '从旧版本继续失败：' + (err && err.message ? err.message : String(err)))
    }).finally(function () { sceneHistoryLoading = false })
  }

  // Standalone history iframe: no WebSocket, no browser session ownership, no
  // write-capable toolbar. It only projects an immutable checkpoint to Cesium.
  // Do not reinitialize this flag here. In the default bootstrap, Cesium's
  // bridge is ready synchronously and startConnection() runs before this
  // script section reaches its variable initializers.
  var historyPreviewLoaded
  function loadStandaloneHistoryPreview() {
    if (!HISTORY_PREVIEW_ID || historyPreviewLoaded) return Promise.resolve()
    historyPreviewLoaded = true
    setStatus('connecting')
    return sceneHistoryRequest('/checkpoints/' + encodeURIComponent(HISTORY_PREVIEW_ID) + '/restore')
      .then(function (payload) { return restoreMapSessionState(payload) })
      .then(function () {
        setStatus('connected')
        setHint('历史版本 · 只读预览')
        startDefaultCatalog()
      }).catch(function (error) {
        historyPreviewLoaded = false
        setStatus('disconnected')
        setHint('历史版本加载失败：' + (error && error.message ? error.message : String(error)))
        log('error', '历史场景读取失败：' + (error && error.message ? error.message : String(error)))
      })
  }

  var historyToggle = $('historyToggle')
  var historyPopover = $('historyPopover')
  if (historyToggle) historyToggle.addEventListener('click', function (event) {
    event.stopPropagation()
    if (!historyPopover) return
    var open = historyPopover.classList.toggle('open')
    if (open) void refreshSceneHistory().catch(function () {})
  })
  var historyClose = $('historyClose')
  if (historyClose) historyClose.addEventListener('click', function () {
    if (historyPopover) historyPopover.classList.remove('open')
  })
  var historySave = $('historySave')
  if (historySave) historySave.addEventListener('click', function () { void saveSceneHistoryVersion() })
  var historyList = $('historyList')
  if (historyList) historyList.addEventListener('click', function (event) {
    var button = event.target && event.target.closest ? event.target.closest('[data-scene-preview]') : null
    if (button) openSceneHistoryPreview(button.getAttribute('data-scene-preview'))
  })
  var historyPreviewClose = $('historyPreviewClose')
  if (historyPreviewClose) historyPreviewClose.addEventListener('click', closeSceneHistoryPreview)
  var historyPreviewFork = $('historyPreviewFork')
  if (historyPreviewFork) historyPreviewFork.addEventListener('click', function () { void forkSceneHistoryPreview() })
`
