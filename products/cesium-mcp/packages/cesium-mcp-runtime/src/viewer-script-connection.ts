import { VIEWER_REPLACED_CLOSE_CODE } from '@mcp-suite/map-connection/browser'

/** Embedded Viewer runtime: connection section. */
export const VIEWER_CONNECTION_SCRIPT = `  // ---------- 6. WebSocket ----------
  // WebSocket 状态声明必须位于启动序列之前。

  function tokenProtocols() {
    var appToken = mcpAppParentToken()
    if (appToken) {
      var appRaw = new TextEncoder().encode(appToken)
      var appB64 = btoa(String.fromCharCode.apply(null, appRaw))
        .replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '')
      return ['cesium-mcp', 'cesium-token.' + appB64]
    }
    var input = $('auth-token')
    if (!input) return ['cesium-mcp']
    if (!input.value) return null
    var raw = new TextEncoder().encode(input.value)
    var b64 = btoa(String.fromCharCode.apply(null, raw))
      .replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '')
    return ['cesium-mcp', 'cesium-token.' + b64]
  }

  function wsUrl() {
    var origin = window.__CESIUM_MCP_RUNTIME_ORIGIN__
    var base
    if (origin) {
      try {
        var runtimeUrl = new URL(origin, location.href)
        base = (runtimeUrl.protocol === 'https:' ? 'wss://' : 'ws://') + runtimeUrl.host
      } catch (err) {}
    }
    if (!base) base = (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host
    return base + '?session=' + encodeURIComponent(SESSION)
      + '&client=runtime-viewer-v1' + '&readiness=1'
  }

  function runtimeHttpHeaders() {
    var headers = { 'X-Cesium-Session-Id': SESSION }
    var input = $('auth-token')
    if (input && input.value) headers.Authorization = 'Bearer ' + input.value
    else {
      var appToken = mcpAppParentToken()
      if (appToken) headers.Authorization = 'Bearer ' + appToken
    }
    return headers
  }

  function parentMessageOrigin() {
    if (window.parent === window) return null
    var explicit = new URLSearchParams(location.search).get('parentOrigin')
    if (explicit) {
      try {
        var parsed = new URL(explicit)
        if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.origin === explicit) return parsed.origin
      } catch (err) { /* invalid parentOrigin */ }
      return null
    }
    if (!document.referrer) return null
    try {
      var referrer = new URL(document.referrer)
      if (referrer.protocol === 'http:' || referrer.protocol === 'https:') return referrer.origin
    } catch (err) { /* invalid referrer */ }
    return null
  }

  function mcpAppParentToken() {
    if(typeof nativeTicket!=='undefined'&&nativeTicket)return nativeTicket
    var params = new URLSearchParams(location.search)
    if (params.get('parentTransport') !== 'mcp-app') return null
    var fragment = new URLSearchParams(location.hash.replace(/^#/, ''))
    var token = fragment.get('parentToken')
    return token && token.length >= 16 ? token : null
  }

  function postParentMessage(payload) {
    if (window.parent === window) return false
    var token = mcpAppParentToken()
    if (token) {
      window.parent.postMessage(Object.assign({}, payload, { parentToken: token }), '*')
      return true
    }
    var origin = parentMessageOrigin()
    if (!origin) return false
    window.parent.postMessage(payload, origin)
    return true
  }

  function requestParentMapOpen() {
    postParentMessage({ type: 'cesium-mcp.open-panel', version: 1, sessionId: SESSION })
  }

  function waitForVisibleMap() {
    return new Promise(function (resolve, reject) {
      var startedAt = Date.now()
      function check() {
        var bounds = viewer.scene.canvas.getBoundingClientRect()
        if (document.visibilityState === 'visible' && bounds.right > 0 && bounds.left < window.innerWidth && bounds.bottom > 0 && bounds.top < window.innerHeight) {
          resolve()
        } else if (Date.now() - startedAt >= 5000) {
          reject(new Error('地图面板未显示，无法截图'))
        } else {
          setTimeout(check, 100)
        }
      }
      check()
    })
  }

  function failPendingEventAcks(socket, message) {
    Object.keys(pendingEventAcks).forEach(function (requestId) {
      var pending = pendingEventAcks[requestId]
      if (!pending || pending.socket !== socket) return
      clearTimeout(pending.timer)
      delete pendingEventAcks[requestId]
      pending.reject(new Error(message))
    })
  }

  function settleSessionEventReply(socket, msg) {
    if (!msg || !msg.id) return false
    var pending = pendingEventAcks[msg.id]
    if (!pending || pending.socket !== socket) return false
    clearTimeout(pending.timer)
    delete pendingEventAcks[msg.id]
    if (msg.error) {
      pending.reject(new Error(msg.error.message || '会话事件被拒绝'))
    } else if (pending.requiresAck && (!msg.result || msg.result.accepted !== true || msg.result.eventId !== pending.eventId)) {
      pending.reject(new Error('会话事件未收到有效确认'))
    } else {
      pending.resolve(msg.result || { accepted: true, eventId: pending.eventId })
    }
    return true
  }

  function sendSessionEvent(type, payload, eventId, commandSocket) {
    var socket = commandSocket || ws
    if (!socket || socket !== ws || socket.readyState !== 1) {
      return Promise.reject(new Error('WebSocket 尚未连接'))
    }
    var stableEventId = eventId || ('event_' + Date.now() + '_' + (++browserEventCounter))
    var requestId = 'browser_req_' + (++browserEventRequestCounter)
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () {
        delete pendingEventAcks[requestId]
        reject(new Error('会话事件确认超时'))
      }, EVENT_ACK_TIMEOUT_MS)
      pendingEventAcks[requestId] = {
        socket: socket,
        eventId: stableEventId,
        requiresAck: Boolean(commandSocket),
        resolve: resolve,
        reject: reject,
        timer: timer,
      }
      try {
        socket.send(JSON.stringify({
          jsonrpc: '2.0',
          id: requestId,
          method: 'session.event',
          params: {
            eventId: stableEventId,
            type: type,
            payload: payload || {},
          },
        }))
      } catch (err) {
        clearTimeout(timer)
        delete pendingEventAcks[requestId]
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  function markUserCameraInteraction() {
    userCameraInteractionPending = true
  }

  viewer.scene.canvas.addEventListener('pointerdown', markUserCameraInteraction)
  viewer.scene.canvas.addEventListener('wheel', markUserCameraInteraction, { passive: true })
  viewer.scene.canvas.addEventListener('touchstart', markUserCameraInteraction, { passive: true })

  function syncCameraView(force) {
    if (suppressViewSync || !ws || ws.readyState !== 1) return Promise.resolve()
    if (!force && !userCameraInteractionPending) return Promise.resolve()
    userCameraInteractionPending = false
    var view = bridge && bridge.getView ? bridge.getView() : null
    if (!view) return Promise.resolve()
    return sendSessionEvent('view.changed', view).catch(function (err) {
      log('error', '视角同步失败：' + (err && err.message ? err.message : String(err)))
    })
  }

  // A successful bridge result confirms the camera change. The event ACK confirms its save.
  async function confirmCommandCameraView(socket, result) {
    try {
      if (socket !== ws || socket.readyState !== 1) throw new Error('原 WebSocket 连接已断开')
      if (suppressViewSync) throw new Error('地图会话正在恢复')
      userCameraInteractionPending = false
      var view = bridge && bridge.getView ? bridge.getView() : null
      if (!view) throw new Error('无法读取当前视角')
      await sendSessionEvent('view.changed', view, undefined, socket)
      return result
    } catch (err) {
      var message = '相机已应用，视角保存未确认：' + (err && err.message ? err.message : String(err))
      log('error', message)
      return { success: false, cameraApplied: true, viewSaveStatus: 'unconfirmed', error: message }
    }
  }

  function isCameraMutationCommand(action) {
    return action === 'flyTo'
      || action === 'setView'
      || action === 'zoomToExtent'
      || action === 'loadViewpoint'
      || action === 'setSceneMode'
  }

  function ensureViewSyncAttached() {
    if (viewSyncAttached) return
    viewer.camera.moveEnd.addEventListener(syncCameraView)
    viewSyncAttached = true
  }

  function connect() {
    if (ws && ws.readyState <= 1) return
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null }
    var protocols = tokenProtocols()
    if (!protocols) {
      setStatus('connecting')
      if (pillText) pillText.textContent = '需要连接密钥'
      if (connText) connText.textContent = '请输入连接密钥'
      return
    }
    setStatus('connecting')
    // 本连接的私有引用：回包只认它，不认模块级的 ws。ws 表达的是"当前活跃连接"
    // 这一语义，任何中途的重置都不该让已经收到的命令悄悄丢掉回包。
    var socket
    try {
      socket = new WebSocket(wsUrl(), protocols)
    } catch (err) {
      setStatus('disconnected')
      log('error', '无法创建 WebSocket 连接：' + (err && err.message ? err.message : String(err)))
      return
    }
    ws = socket
    // A previous socket's restore must not release camera sync for this connection.
    restoreGeneration++
    suppressViewSync = true
    userCameraInteractionPending = false
    var urlEl = $('connUrl')
    if (urlEl) urlEl.textContent = wsUrl()

    /** 只往这条连接回包；写不出去就记一条，别再让调用方干等 30 秒。 */
    function reply(payload) {
      try {
        if (socket.readyState === 1) { socket.send(JSON.stringify(payload)); return true }
      } catch (err) { /* fall through */ }
      log('error', '响应未发送：与运行时服务的连接已断开')
      return false
    }

    socket.onopen = function () {
      if (ws !== socket) return
      setStatus('socket-open')
      log('info', 'WebSocket 已连接')
      startDefaultCatalog()
    }

    socket.onmessage = function (event) {
      if (ws !== socket) return
      var msg
      try { msg = JSON.parse(event.data) } catch (err) { return }
      if (msg && handleCatalogReply(socket, msg)) return
      if (settleSessionEventReply(socket, msg)) return
      if (!msg || !msg.method) return
      if (msg.method === 'session.readiness') {
        if (msg.jsonrpc !== '2.0' || msg.id !== undefined || !msg.params || socket.readyState !== 1) return
        var phase = msg.params.phase
        if (phase === 'restoring' || phase === 'ready' || phase === 'failed') setStatus(phase)
        if (phase === 'failed') log('error', '运行时未能完成会话恢复，可点击“重新连接”。')
        return
      }
      if (msg.method === 'session.restoreState') {
        restoreMapSessionState(msg.params || {}).then(function (result) {
          if (msg.id) reply({ id: msg.id, result: result || { success: true } })
        }).catch(function (err) {
          var restoreMessage = err && err.message ? err.message : String(err)
          if (msg.id) reply({ id: msg.id, error: { message: restoreMessage } })
          log('error', '地图会话恢复失败：' + restoreMessage)
        })
        return
      }
      if (msg.method === 'session.exportSelectedFeatures') {
        try {
          var exported = bridge.exportSelectedFeaturesGeoJson(msg.params || {})
          if (msg.id) reply({ id: msg.id, result: { success: true, data: exported } })
        } catch (err) {
          var exportMessage = err && err.message ? err.message : String(err)
          if (msg.id) reply({ id: msg.id, error: { message: exportMessage } })
          log('error', '选中要素导出失败：' + exportMessage)
        }
        return
      }
      if (msg.method === 'session.loadAssetLayer') {
        loadAssetLayerFromRuntime(msg.params || {}).then(function (result) {
          if (msg.id) reply({ id: msg.id, result: result || { success: true } })
        }).catch(function (err) {
          var message = err && err.message ? err.message : String(err)
          if (msg.id) reply({ id: msg.id, error: { message: message } })
          log('error', '数据文件加载失败：' + message)
        })
        return
      }
      if (msg.method === 'session.requestInteraction') {
        pendingMapInteraction = msg.params || {}
        requestParentMapOpen()
        log('info', '收到地图交互请求：' + (pendingMapInteraction.mode || pendingMapInteraction.type || '未知类型'))
        if (msg.id) {
          reply({
            id: msg.id,
            result: {
              success: true,
              interactionId: pendingMapInteraction.interactionId,
            },
          })
        }
        if (pendingMapInteraction.type === 'select-area') {
          setMode(pendingMapInteraction.mode === 'bbox' ? 'rect' : 'polygon')
          closeToolPanel()
          if (pendingMapInteraction.prompt) setHint(pendingMapInteraction.prompt)
        }
        return
      }
      log('recv', '\\u2190 ' + actionLabel(msg.method))
      if (msg.method === 'screenshot' || isLayerMutationCommand(msg.method) || isCameraMutationCommand(msg.method)) requestParentMapOpen()
      Promise.resolve()
        .then(function () {
          if (isCameraMutationCommand(msg.method) && (ws !== socket || socket.readyState !== 1)) {
            throw new Error('原 WebSocket 连接已断开')
          }
          if (msg.method === 'screenshot') {
            return waitForVisibleMap().then(function () { return bridge.execute({ action: msg.method, params: msg.params || {} }) })
          }
          if (msg.method === 'setBasemap' && TDT_TOKEN && msg.params &&
              (msg.params.basemap === 'tianditu_vec' || msg.params.basemap === 'tianditu_img') &&
              !msg.params.token && !msg.params.url) {
            // Only inject the configured key for TianDiTu; explicit command keys still take priority.
            return bridge.execute({ action: msg.method, params: Object.assign({}, msg.params, { token: TDT_TOKEN }) })
          }
          return bridge.execute({ action: msg.method, params: msg.params || {} })
        })
        .then(function (result) {
          if (!result || result.success !== false) {
            rememberLayerCommandStyle(msg.method, msg.params || {})
            if (['addMarker', 'addPolyline', 'addPolygon', 'addModel'].indexOf(msg.method) >= 0) {
              var entityCreated = bridgeResultData(result) || {}
              if (entityCreated.entityId) {
                var creation = Object.assign({}, msg.params || {}, { entityId: entityCreated.entityId })
                rememberRestoredRuntimeEntity(entityCreated.entityId,
                  JSON.stringify([msg.method, creation, {}]))
              }
            } else if (msg.method === 'updateEntity' && msg.params && msg.params.entityId) {
              // A restore will compare against the final authoritative command
              // intent; unknown signature forces an exact replay on restore.
              rememberRestoredRuntimeEntity(msg.params.entityId, null)
            } else if (msg.method === 'removeEntity' && msg.params) {
              forgetRestoredRuntimeEntity(msg.params.entityId)
            }
            if (msg.method === 'removeLayer') {
              if (msg.params && typeof msg.params.id === 'string') {
                Object.keys(restoredRuntimeEntities).forEach(function (id) {
                  if (msg.params.id.endsWith('_' + id)) forgetRestoredRuntimeEntity(id)
                })
              }
              forgetRestoredRuntimeLayer(msg.params && msg.params.id)
            } else if (msg.method === 'clearAll') {
              clearRestoredRuntimeLayers()
              clearRestoredRuntimeEntities()
            } else if ([
              'addHeatmap', 'addFlowLineLayer', 'addBarChartLayer',
              'addPulsePointLayer', 'addProportionalSymbolLayer', 'addExtrudedPolygonLayer',
            ].indexOf(msg.method) >= 0) {
              var created = bridgeResultData(result) || {}
              rememberRestoredRuntimeLayer(created.id || (msg.params && msg.params.id),
                created.id || (msg.params && msg.params.id), null)
            }
            if (isLayerMutationCommand(msg.method)) refreshLayers()
          }
          if (isCameraMutationCommand(msg.method) && (!result || result.success !== false)) {
            return confirmCommandCameraView(socket, result)
          }
          return result
        })
        .then(function (result) {
          // 回包结构由 runtime 的 browserGateway.settle 消费：带 error 即 reject，
          // 不带则 resolve(result)。不回错误会让桥端一直等到 30s 超时。
          if (msg.id) reply({ id: msg.id, result: result || { success: true } })
        })
        .catch(function (err) {
          var message = err && err.message ? err.message : String(err)
          if (msg.id) reply({ id: msg.id, error: { message: message } })
          log('error', actionLabel(msg.method) + '执行失败：' + message)
        })
    }
    socket.onclose = function (event) {
      failPendingEventAcks(socket, '会话事件确认前 WebSocket 已断开')
      // 只有"当前活跃连接"自己断开才清引用：旧连接的 close 不能顶掉新连接。
      if (ws !== socket) return
      ws = null
      resetCatalogRequest(socket)
      if (event && (event.code === 1008 || event.code === ${VIEWER_REPLACED_CLOSE_CODE})) unavailableCatalog(true)
      if (event && event.code === ${VIEWER_REPLACED_CLOSE_CODE}) {
        setStatus('replaced')
        log('error', '会话已被其他查看器接管。可使用独立会话，或点击“重新连接”。')
        return
      }
      if (event && event.code === 1008) {
        setStatus('restricted')
        log('error', '连接受限。请检查访问权限后重新打开 Viewer。')
        return
      }
      var now = Date.now()
      recentCloses = recentCloses.filter(function (t) { return now - t < FLAP_WINDOW_MS })
      recentCloses.push(now)
      if (recentCloses.length >= FLAP_LIMIT) {
        setStatus('disconnected')
        log('error', '连接频繁中断，已停止自动重连。可点击“重新连接”。')
        return
      }
      setStatus('disconnected')
      log('info', '连接已断开 — 3 秒后重试')
      reconnectTimer = setTimeout(connect, 3000)
    }
    socket.onerror = function () { /* onclose 会接手 */ }
  }

  function startConnection() {
    if (HISTORY_PREVIEW_ID) {
      // Historical views must NEVER open a WebSocket for the live session:
      // a duplicate socket would evict the live user and tool routing target.
      var previewAuthForm = $('auth')
      window.__cesiumHistoryAuthorize = function (token) {
        var input = $('auth-token')
        if (input && token) input.value = token
        if (previewAuthForm) previewAuthForm.style.display = 'none'
        return loadStandaloneHistoryPreview()
      }
      if (previewAuthForm && !mcpAppParentToken()) {
        previewAuthForm.addEventListener('submit', function (e) {
          e.preventDefault()
          window.__cesiumHistoryAuthorize()
        })
      } else window.__cesiumHistoryAuthorize()
      return
    }
    var form = $('auth')
    if (form && mcpAppParentToken()) {
      form.style.display = 'none'
      connect()
      return
    }
    if (form) {
      setStatus('connecting')
      if (pillText) pillText.textContent = '需要连接密钥'
      if (connText) connText.textContent = '请输入连接密钥'
      form.addEventListener('submit', function (e) {
        e.preventDefault()
        form.style.display = 'none'
        connect()
      })
      return
    }
    connect()
  }

  var reconnectBtn = $('reconnect')
  if (reconnectBtn) reconnectBtn.addEventListener('click', function () {
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null }
    recentCloses = []
    if (ws) {
      var previous = ws
      ws = null
      failPendingEventAcks(previous, '会话事件确认前 WebSocket 已断开')
      try { previous.close() } catch (err) { /* ignore */ }
    }
    connect()
  })

`
