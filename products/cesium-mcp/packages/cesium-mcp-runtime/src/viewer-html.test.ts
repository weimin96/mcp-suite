import { describe, it, expect } from 'vitest'
import { getViewerHtml, minimalLongitudeBounds } from './viewer-html.js'

/**
 * 内置 Viewer 页面是一个**活的 TS 模板字符串**，最容易悄悄坏掉的地方不是逻辑，
 * 而是转义：一个漏掉的反斜杠、一个被 TS 当成插值的 `${`，页面都会变成白屏，
 * 而 typecheck / lint 全都看不见。所以这里的断言分两类：
 *
 * 1. 结构性不变量（协议、命令名、开关）；
 * 2. 把生成出来的行内脚本**真的编译一次**（`new Function` 只编译不执行），
 *    任何语法级转义错误都会当场炸出来。
 */

/** 取出页面里唯一的行内 `<script>` 块内容（带 src 的标签不会命中）。 */
function inlineScript(html: string): string {
  const blocks = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1] ?? '')
  expect(blocks).toHaveLength(1)
  return blocks[0]!
}

describe('getViewerHtml', () => {
  const html = getViewerHtml('', false)

  it('generates a nonmodal attribute table with executable shared rendering and download controls', () => {
    const script = inlineScript(html)
    expect(html).toContain('id="attributeTable" aria-labelledby="attributeTableTitle" hidden')
    expect(html).toContain('id="attributeTableExport"')
    expect(script).toContain('data-act=\\"attributes\\"')
    expect(script).toContain('cell.textContent = text')
    expect(script).toContain('application/geo+json')
    expect(() => new Function(script)).not.toThrow()
  })

  it('loads the runtime-provided bridge bundle without an external fallback', () => {
    expect(html).toContain('src="/bridge.js"')
    expect(html).not.toContain('unpkg.com/cesium-mcp-bridge')
  })

  it('generates a native Viewer with same-origin Cesium assets and a distinct ticket entry', () => {
    const native = getViewerHtml('', true, '', true)
    expect(native).toContain('src="/cesium-static/Cesium.js"')
    expect(native).toContain('href="/cesium-static/Widgets/widgets.css"')
    expect(native).not.toContain('https://cesium.com/downloads/cesiumjs/')
    expect(native).toContain("get('sessionId') || 'default'")
    expect(native).toContain("get('nativeTicket')")
    expect(() => new Function(inlineScript(native))).not.toThrow()
  })

  it('keeps the runtime WebSocket handshake contract', () => {
    // 子协议名与 session 查询参数都是 runtime 侧 network-policy / _setupWss 依赖的约定。
    expect(html).toContain("['cesium-mcp']")
    expect(html).toContain("'cesium-token.' + b64")
    expect(html).toContain("get('session') || 'default'")
    expect(html).toContain("'cesium-mcp'")
    expect(html).toContain("'&client=runtime-viewer-v1'")
  })

  it('reports bridge failures back instead of letting the runtime time out', () => {
    // runtime 的 browserGateway.settle 认 { id, error: { message } }。
    expect(html).toContain('error: { message: message }')
  })

  it('declares the WebSocket state before the boot sequence that connects', () => {
    // waitForBridge 在 /bridge.js 已加载时是**同步**回调（页面里 /bridge.js 是 head
    // 中的阻塞脚本，必然已就绪），所以 connect() 会在顶层剩下的语句执行完之前就建好
    // socket。状态声明一旦排在启动序列之后，顶层再执行一次 `var ws = null` 就会把刚
    // 建好的连接引用清空 —— 页面显示 Connected、命令也收得到，但回包全部丢失，
    // 每个 AI 指令都干等到 30s 超时。顺序即正确性，钉住它。
    const script = inlineScript(html)
    const declared = script.indexOf('var ws = null')
    const boot = script.indexOf('waitForBridge(60')
    expect(declared).toBeGreaterThan(-1)
    expect(boot).toBeGreaterThan(-1)
    expect(declared).toBeLessThan(boot)
  })

  it('replies on the socket that received the command', () => {
    const script = inlineScript(html)
    expect(script).toContain('function reply(payload)')
    expect(script).toContain('reply({ id: msg.id, result: result || { success: true } })')
    expect(script).toContain('reply({ id: msg.id, error: { message: message } })')
    // 旧连接断开时不能顶掉新连接的引用
    expect(script).toContain('if (ws !== socket) return')
    expect(script).toContain('event.code === 4001')
  })

  it('supports acknowledged browser-originated session events', () => {
    const script = inlineScript(html)
    expect(script).toContain('function sendSessionEvent(type, payload, eventId, commandSocket)')
    expect(script).toContain("method: 'session.event'")
    expect(script).toContain('pendingEventAcks[requestId]')
    expect(script).toContain('会话事件确认超时')
    expect(script).toContain("failPendingEventAcks(socket, '会话事件确认前 WebSocket 已断开')")

    const settle = script.indexOf('if (settleSessionEventReply(socket, msg)) return')
    const commandGuard = script.indexOf('if (!msg || !msg.method) return')
    expect(settle).toBeGreaterThan(-1)
    expect(commandGuard).toBeGreaterThan(-1)
    expect(settle).toBeLessThan(commandGuard)
  })

  it('accepts a runtime map-interaction request without forwarding it to CesiumBridge', () => {
    const script = inlineScript(html)
    expect(script).toContain("msg.method === 'session.requestInteraction'")
    expect(script).toContain('pendingMapInteraction = msg.params || {}')
    expect(script).toContain('interactionId: pendingMapInteraction.interactionId')
  })

  it('uses one canonical selection for local query and session reporting', () => {
    const script = inlineScript(html)
    expect(script).toContain('function commitSelection(selection)')
    expect(script).toContain("sendSessionEvent('selection.changed', eventPayload)")
    expect(script).toContain('query(querySelection)')
    expect(script).toContain('currentSelection = eventPayload')
    expect(script).toContain('selectionId: selectionId')
  })

  it('reports selection clearing explicitly', () => {
    const script = inlineScript(html)
    expect(html).not.toContain('id="btnClearSelection"')
    expect(script).toContain("sendSessionEvent('selection.cleared', {})")
    expect(script).toContain('currentSelection = null')
    expect(script).toContain('function cancelAnnotation()')
    expect(script).toContain('if (currentSelection) {')
    expect(script).toContain('removeNoteRecord(noteId)')
  })

  it('starts the requested drawing mode for requestMapInteraction', () => {
    const script = inlineScript(html)
    expect(html).toContain('id="selHint"')
    expect(script).toContain("setMode(pendingMapInteraction.mode === 'bbox' ? 'rect' : 'polygon')")
    expect(script).toContain('pendingMapInteraction.interactionId')
    expect(script).toContain("hintEl.classList.toggle('show', Boolean(text) && text !== '空闲')")
  })

  it('treats the Off selection mode as an exit instead of polygon drawing', () => {
    const script = inlineScript(html)
    expect(script).toContain("if (mode === 'none') { exitMode(); setHint('空闲'); return }")
  })

  it('offers standalone mouse point/line/polygon drawing with saved GeoJSON and undo controls', () => {
    const script = inlineScript(html)
    expect(html).toContain('data-tool="draw"')
    expect(html).toContain('data-mode="draw-point"')
    expect(html).toContain('data-mode="draw-line"')
    expect(html).toContain('data-mode="draw-polygon"')
    expect(html).toContain('id="drawingActions"')
    expect(html).toContain('id="drawingUndo"')
    expect(html).toContain('id="drawingCancel"')
    expect(html).toContain('id="drawingFinish"')
    expect(script).toContain('function bindDrawingMode(mode)')
    expect(script).toContain('function drawingGeoJsonGeometry(mode, cartesians)')
    expect(script).toContain('function finishDrawGeometry()')
    expect(script).toContain("fetch('/api/sessions/' + encodeURIComponent(SESSION) + '/drawings'")
    expect(script).toContain("reportEvent: false")
    expect(script).toContain('updateDrawingControls()')
    expect(script).toContain('undoDrawingVertex()')
    expect(script).toContain("mode === 'draw-line' || mode === 'draw-polygon'")
  })

  it('exposes versioned editing from the layer tree with drag, insert, delete and undo', () => {
    const script = inlineScript(html)
    expect(html).toContain('id="drawingEditOps"')
    expect(html).toContain('data-drawing-edit="move"')
    expect(html).toContain('data-drawing-edit="insert"')
    expect(html).toContain('data-drawing-edit="delete"')
    expect(script).toContain("data-act=\"edit-geometry\"")
    expect(script).toContain('function openDrawingEditor(layerId)')
    expect(script).toContain('function bindDrawingEditMode()')
    expect(script).toContain('function saveEditedDrawing()')
    expect(script).toContain('function nearestDrawingVertex(windowPosition)')
    expect(script).toContain('function nearestDrawingSegment(windowPosition)')
    expect(script).toContain('expectedAssetId: editing.assetId')
    expect(script).toContain('reportEvent: false')
  })

  it('renders scene checkpoint history and isolates read-only previews from live WebSocket ownership', () => {
    const script = inlineScript(html)
    expect(html).toContain('id="historyToggle"')
    expect(html).toContain('id="historyList"')
    expect(html).toContain('id="historySave"')
    expect(html).toContain('id="historyPreviewOverlay"')
    expect(html).toContain('id="historyPreviewFork"')
    expect(html).toContain('id="historyPreviewClose"')
    expect(html).toContain('id="historyPreviewFrame"')
    expect(script).toContain("if (HISTORY_PREVIEW_ID) {")
    expect(script).toContain('window.__cesiumHistoryAuthorize = function (token)')
    expect(script).toContain('function loadStandaloneHistoryPreview()')
    expect(script).toContain("'/checkpoints/' + encodeURIComponent(HISTORY_PREVIEW_ID) + '/restore'")
    expect(script).toContain('function forkSceneHistoryPreview()')
    expect(script).toContain('expectedRevision: sceneHistoryRevision')
    expect(script).toContain("frame.src = sceneHistoryPreviewUrl(checkpointId)")
  })

  it('supports SHP ZIP upload and runtime-directed asset loading', () => {
    const script = inlineScript(html)
    expect(html).toContain('id="assetFile"')
    expect(html).toContain('id="btnUploadAsset"')
    expect(script).toContain("msg.method === 'session.loadAssetLayer'")
    expect(script).toContain("assetUrl.searchParams.set('preview', '1')")
    expect(script).toContain("response.headers.get('X-Cesium-Preview-Simplified') === 'true'")
    expect(script).toContain('renderPreview: loaded.simplified')
    expect(script).toContain('fetch(params.assetPath, { headers: runtimeHttpHeaders() })')
    expect(script).toContain('return bridge.addGeoJsonLayer({')
    expect(script).toContain('dataRefId: params.assetId || undefined')
    expect(script).toContain('autoFlyTo: params.autoFlyTo !== false')
    expect(script).toContain('id: params.layerId || undefined')
    expect(script).toContain('dataRefId: params.assetId || undefined')
    expect(script).toContain("'/api/sessions/' + encodeURIComponent(SESSION) + '/assets'")
    expect(script).toContain('xhr.upload.onprogress = function (event)')
    expect(script).toContain("assetStatusEl.textContent = '上传中 ' + percent + '%'")
    expect(script).toContain("sendSessionEvent('asset.uploaded', eventPayload, asset.eventId)")
    expect(script).toContain("layerId: 'asset-layer:' + asset.assetId")
    expect(script).toContain('reportEvent: true')
    expect(script).toContain("sendSessionEvent('layer.added', payload)")
    expect(script).toContain('assetReferenceSnapshot(assetContext)')
    expect(script).toContain('showAnnotationBar(annotationAnchorPoint, null, assetContext)')
    expect(script).toContain("'cesium://session/assets/' + encodeURIComponent(asset.assetId)")
    expect(script).toContain('assetId: assetContext && assetContext.assetId')
    expect(script).toContain('layerId: assetContext && assetContext.layerId')
  })

  it('restores persisted map state idempotently after Viewer reconnect', () => {
    const script = inlineScript(html)
    expect(script).toContain("msg.method === 'session.restoreState'")
    expect(script).toContain('restoreMapSessionState(msg.params || {})')
    expect(script).toContain('autoFlyTo: false')
    expect(script).toContain('if (restoreGeneration === generation) suppressViewSync = false')
    expect(script).toContain('resolve()')
    expect(script).toContain('existing[i].dataRefId === layer.assetId')
    expect(script).toContain("action: 'setLayerVisibility'")
    expect(script).toContain("action: 'updateLayerStyle'")
    expect(script).toContain("action: 'setSceneMode'")
    expect(script).toContain("action: 'setView'")
    expect(script).toContain('\'恢复视角失败\'')
    expect(script).toContain('if (!lastView) {')
    expect(script).toContain('lastView.height > 25000000')
    expect(script).toContain("检测到旧版二维视角状态")
    expect(script).toContain('viewer.camera.setView({ destination: shenzhenBounds() })')
    expect(script).toContain('currentSelection = restored')
    expect(script).toContain('query(querySelection)')
    expect(script).toContain('suppressViewSync = true')
    expect(script).toContain('suppressViewSync = false')
  })

  it('reconciles Runtime-owned layers after restore without clearing unmanaged Viewer layers', () => {
    const script = inlineScript(html)
    expect(script).toContain('function pruneObsoleteRestoredRuntimeLayers(desiredLayers)')
    expect(script).toContain('rememberRestoredRuntimeLayer(layer.id, actualId, layer.assetId)')
    expect(script).toContain('return pruneObsoleteRestoredRuntimeLayers(params.layers)')
    expect(script).toContain("action: 'removeLayer', params: { id: owned.id }")
    expect(script).toContain('current.dataRefId !== owned.assetId')
    expect(script).toContain("msg.method === 'clearAll'")
    expect(script).toContain('clearRestoredRuntimeLayers()')
    expect(script).toContain('forgetRestoredRuntimeLayer(msg.params && msg.params.id)')
    const restoreLayerHook = script.indexOf('rememberRestoredRuntimeLayer(layer.id, actualId, layer.assetId)')
    const pruneHook = script.indexOf('return pruneObsoleteRestoredRuntimeLayers(params.layers)')
    expect(restoreLayerHook).toBeGreaterThan(0)
    expect(pruneHook).toBeGreaterThan(restoreLayerHook)
  })

  it('syncs camera state only after camera movement ends', () => {
    const script = inlineScript(html)
    expect(script).toContain('var suppressViewSync = true')
    expect(script).toContain('var userCameraInteractionPending = false')
    expect(script).toContain("viewer.scene.canvas.addEventListener('pointerdown', markUserCameraInteraction)")
    expect(script).toContain("viewer.scene.canvas.addEventListener('wheel', markUserCameraInteraction, { passive: true })")
    expect(script).toContain('function ensureViewSyncAttached()')
    expect(script).toContain('viewer.camera.moveEnd.addEventListener(syncCameraView)')
    expect(script).toContain('ensureViewSyncAttached()')
    expect(script).toContain("sendSessionEvent('view.changed'")
    expect(script).toContain('bridge && bridge.getView ? bridge.getView() : null')
    expect(script).toContain('if (!force && !userCameraInteractionPending) return Promise.resolve()')
    expect(script).toContain("action === 'setView'")
    expect(script).toContain('return confirmCommandCameraView(socket, result)')
  })

  it('supports map artifact export and authenticated downloads', () => {
    const script = inlineScript(html)
    expect(html).toContain('id="btnExportView"')
    expect(html).toContain('id="btnExportScene"')
    expect(html).toContain('id="btnExportSelection"')
    expect(html).toContain('id="btnExportSelected"')
    expect(html).toContain('id="artifactDownload"')
    expect(script).toContain("msg.method === 'session.exportSelectedFeatures'")
    expect(script).toContain('bridge.exportSelectedFeaturesGeoJson(msg.params || {})')
    expect(script).toContain("'/api/sessions/' + encodeURIComponent(SESSION) + '/exports'")
    expect(script).toContain('fetch(latestArtifact.downloadUrl, { headers: runtimeHttpHeaders() })')
    expect(script).toContain("type: 'cesium-mcp.artifact-created'")
  })

  it('shows an independent layer tree and syncs checkbox visibility changes', () => {
    const script = inlineScript(html)
    expect(html).toContain('id="layerControl"')
    expect(html).toContain('id="layerToggle"')
    expect(html).toContain('id="layerPopover"')
    expect(html).toContain('id="layerPopoverClose"')
    expect(html).toContain('id="layerCount"')
    expect(html).toContain('图层树')
    expect(html).toContain('class="layers layer-tree"')
    expect(html).toContain('type="checkbox" data-act="toggle"')
    expect(script).toContain("button.getAttribute('data-act') !== 'adjust'")
    expect(html).toContain('class="layer-style-editor"')
    expect(script).toContain('"label":"离地高度 (m)"')
    expect(script).toContain('"label":"拉伸高度 (m)"')
    expect(script).toContain('"label":"点大小"')
    expect(script).toContain('"label":"线宽"')
    expect(script).toContain('function resolveLayerTypeSpec(type)')
    expect(script).toContain("action: 'updateLayerStyle'")
    expect(script).toContain("syncLayerEvent('layer.styleChanged'")
    expect(script).toContain("syncLayerEvent('layer.visibilityChanged'")
    expect(script).toContain("action: 'setLayerVisibility'")
    expect(script).toContain("layerToggle.addEventListener('click'")
    expect(script).toContain("layerPopoverClose.addEventListener('click'")
    expect(script).toContain("sessionLayerCount = layers.length")
    expect(script).toContain("catalogEntries ? catalogEntries.size : 0")
    expect(html).toContain('id="defaultLayerTree"')
    expect(html).toContain('right:54px')
    expect(html).toContain('--layer-accent:var(--ui-accent)')
  })

  it('renders note markers as native Cesium billboards so they stay map-anchored', () => {
    const script = inlineScript(html)
    expect(script).toContain('new Cesium.BillboardCollection()')
    expect(script).toContain('position: Cesium.Cartesian3.fromDegrees(note.anchor[0], note.anchor[1])')
    expect(script).toContain('__cesiumMcpNoteMarker: true')
    expect(script).toContain('viewer.scene.pick(movement.position)')
    expect(script).not.toContain('viewer.scene.postRender.addEventListener(renderNoteMarkers)')
    expect(script).not.toContain('viewer.camera.changed.addEventListener(renderNoteMarkers)')
    expect(script).not.toContain('viewer.camera.moveEnd.addEventListener(renderNoteMarkers)')
    expect(script).toContain('viewer.scene.screenSpaceCameraController.inertiaSpin = 0')
    expect(script).toContain('viewer.scene.screenSpaceCameraController.inertiaTranslate = 0')
    expect(script).toContain('viewer.scene.screenSpaceCameraController.inertiaZoom = 0')
  })

  it('supports a Vite development origin while keeping production same-origin by default', () => {
    const script = inlineScript(html)
    expect(script).toContain('window.__CESIUM_MCP_RUNTIME_ORIGIN__')
    expect(script).toContain('new URL(origin, location.href)')
    expect(script).toContain("if (!base) base = (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host")
  })

  it('persists notes and hands map operations to the parent draft securely', () => {
    const script = inlineScript(html)
    expect(html).not.toContain('data-tool="note"')
    expect(html).not.toContain('id="mapNote"')
    expect(script).toContain("sendSessionEvent('note.submitted'")
    expect(script).toContain("sendSessionEvent('note.deleted'")
    expect(script).toContain("Object.prototype.hasOwnProperty.call(options, 'selectionId')")
    expect(script).toContain('payload.anchor = options.anchor.slice()')
    expect(script).toContain('upsertNoteRecord({')
    expect(html).toContain('id="annotationSubmit"')
    expect(script).toContain('annotationSubmit.disabled = !valid')
    expect(script).toContain('noteMarkerHandler.setInputAction(function (movement)')
    expect(script).toContain('function cancelAnnotation()')
    expect(script).toContain('removeNoteRecord(noteId)')
    expect(script).toContain("type: 'cesium-mcp.add-to-draft'")
    expect(script).toContain("payload.type === 'cesium-mcp.clear-map-feedback'")
    expect(script).toContain('clearMapFeedbackAfterSubmit()')
    expect(script).toContain('function removeMapFeedbackReference(noteId)')
    expect(script).toContain('currentSelection.selectionId === noteId) clearSelection()')
    expect(script).toContain("appPayload.type === 'cesium-mcp.remove-map-reference'")
    expect(script).toContain("note.feedbackKind === 'measurement'")
    expect(script).toContain("note.feedbackKind === 'spatial-query'")
    expect(script).toContain("feedbackKind: feedbackKind")
    expect(script).toContain('version: 1')
    expect(script).toContain('function postParentMessage(payload)')
    expect(script).toContain("window.parent.postMessage(payload, origin)")
    expect(script).toContain("parentTransport') !== 'mcp-app'")
    expect(script).toContain("parentToken: token")
    expect(script).toContain("window.parent.postMessage(Object.assign({}, payload, { parentToken: token }), '*')")
    expect(script).toContain("new URLSearchParams(location.search).get('parentOrigin')")
  })

  it('compiles the inline script (catches template escaping mistakes)', () => {
    const code = inlineScript(html)
    expect(code.length).toBeGreaterThan(1000)
    expect(() => new Function(code)).not.toThrow()
  })

  it('leaves no unhandled template interpolation behind', () => {
    expect(html).not.toContain('${')
    // 插值必须是合法的 JS 字面量，而不是漏出来的 undefined
    expect(getViewerHtml('abc', false)).toContain('var TOK = "abc"')
    expect(getViewerHtml('', false)).toContain('var TOK = ""')
  })

  it('escapes angle brackets in an injected Ion token', () => {
    const hostile = 'abc</script><script>alert(1)</script>'
    const out = getViewerHtml(hostile, false)
    expect(out).not.toContain('</script><script>alert(1)')
    expect(out).toContain('\\u003c/script')
    expect(() => inlineScript(out)).not.toThrow()
  })

  it('only renders the token form when the runtime requires auth', () => {
    expect(html).not.toContain('id="auth"')
    expect(html).toContain('auth-token')

    const secured = getViewerHtml('', true)
    expect(secured).toContain('id="auth"')
    expect(secured).toContain('auth-token')
  })

  it('wires the console to the local bridge commands it depends on', () => {
    for (const command of [
      'selectByArea',
      'listLayers',
      'setLayerVisibility',
      'removeLayer',
      'addGeoJsonLayer',
      'highlight',
      'screenshot',
      'flyTo',
    ]) {
      expect(html).toContain(command)
    }
  })

  it('treats externally-added managed layers as layer mutations so the tree refreshes', () => {
    const script = inlineScript(html)
    for (const command of [
      'addGeoJsonLayer',
      'addHeatmap',
      'addFlowLineLayer',
      'addBarChartLayer',
      'addPulsePointLayer',
      'load3dTiles',
      'playTrajectory',
      'clearAll',
    ]) {
      expect(script).toContain(`'${command}'`)
    }
    expect(script).toContain('if (isLayerMutationCommand(msg.method)) refreshLayers()')
  })

  it('draws selection previews as overlays, never as Cesium entities', () => {
    // queryEntities 会扫 viewer.entities 和所有 dataSource，预览一旦变成实体就会
    // 污染其他工具的查询结果 —— 所以这里必须没有实体创建调用。
    const script = inlineScript(html)
    expect(html).not.toContain('viewer.entities.add')
    expect(html).not.toContain('entities.add(')
    expect(html).toContain('id="rectOvl"')
    expect(html).toContain('id="ovl"')
    expect(html).toContain('id="selectionOvl"')
    expect(script).toContain('function renderCommittedSelection()')
    expect(script).toContain('renderCommittedSelectionFallback(coordinates)')
    expect(script).toContain('committedSelectionUsesFallback = true')
    expect(script).toContain('waitForGroundReady')
    expect(script).toContain('renderCommittedSelection()')
    expect(script).toContain('clearCommittedSelection()')
    expect(script).toContain('viewer.camera.changed.addEventListener(scheduleCommittedSelectionRender)')
  })

  it('does not treat a simple click as a rectangle selection', () => {
    const script = inlineScript(html)
    expect(script).toContain('var dragDistance = Math.hypot')
    expect(script).toContain('if (dragDistance < 8)')
    expect(script).toContain("setHint('请拖动鼠标绘制矩形范围')")
  })

  it('degrades gracefully when SceneTransforms lacks the projection helper', () => {
    expect(html).toContain('worldToWindowCoordinates || transforms.wgs84ToWindowCoordinates')
  })

  it('uses a standards-based no-token basemap with an offline visual fallback', () => {
    // Carto 的 dark_all 匿名请求会返回打满 "API KEY REQUIRED" 水印的瓦片，
    // 这条断言防止有人再把它加回来。
    expect(html).not.toContain('cartocdn')
    // 缺少天地图 Token 时使用 OSM，底下保留经纬网格作断网兜底。
    expect(html).toContain('tile.openstreetmap.org/{z}/{x}/{y}.png')
    expect(html).toContain('GridImageryProvider')
    expect(html).toContain('addImageryProvider')
    expect(html).toContain('Cesium.Terrain.fromWorldTerrain()')
  })

  it('defaults to Tianditu vector imagery and Chinese annotations when a token is configured', () => {
    const configured = getViewerHtml('', false, 'tdt-test-token')
    const script = inlineScript(configured)
    expect(script).toContain('var TDT_TOKEN = "tdt-test-token"')
    expect(script).toContain('var DEFAULT_TILE_URL = TDT_TOKEN')
    expect(script).toContain('tianditu.gov.cn/vec_w/wmts')
    expect(script).toContain('tianditu.gov.cn/cva_w/wmts')
    expect(script).toContain('encodeURIComponent(TDT_TOKEN)')
    expect(script).toContain('subdomains: TDT_TOKEN ? TDT_SUBDOMAINS : undefined')
    expect(script).toContain('options.baseLayer = false')
    expect(script).toContain("msg.params.basemap === 'tianditu_vec'")
    expect(script).toContain('Object.assign({}, msg.params, { token: TDT_TOKEN })')
    expect(() => new Function(script)).not.toThrow()
  })

  it('does not inject a Tianditu token into script markup unsafely', () => {
    const unsafe = 'abc</script><script>alert(1)</script>'
    const configured = getViewerHtml('cesium-ion-token', false, unsafe)
    expect(configured).not.toContain(unsafe)
    expect(configured).toContain('\\u003c/script')
    expect(inlineScript(configured)).toContain('Cesium.Terrain.fromWorldTerrain()')
    expect(() => new Function(inlineScript(configured))).not.toThrow()
  })

  it('stops reconnecting once another viewer keeps taking the session', () => {
    expect(html).toContain('FLAP_LIMIT')
    // A replacement and a refused grant are reported separately, without auto-retrying either.
    expect(html).toContain('会话已被其他查看器接管')
    expect(html).toContain('连接受限')
  })

  it('opens on a Shenzhen city view that fits the whole municipality', () => {
    // 取景框是深圳市域（不含深汕特别合作区），数字取自深圳政府在线「地理」页：
    // 东经 113°43′~114°38′、北纬 22°24′~22°52′。
    expect(html).toContain('SZ_WEST = 113.7167')
    expect(html).toContain('SZ_EAST = 114.6333')
    expect(html).toContain('SZ_SOUTH = 22.4')
    expect(html).toContain('SZ_NORTH = 22.8667')
    // 用矩形取景，高度交给 Cesium 按视口自己算，不写死数字
    expect(html).toContain('Cesium.Rectangle.fromDegrees')
    // 3D 开场用同一取景框生成倾斜透视视角，而不是正上方的“伪 2D”视角。
    expect(html).toContain('setPerspectiveBounds(shenzhenBounds(), 0, -45)')
    const script = inlineScript(html)
    expect(script.indexOf('setPerspectiveBounds(shenzhenBounds(), 0, -45)'))
      .toBeGreaterThan(script.indexOf('function restoreMapSessionState(params)'))
    // Viewer 已改成顶部工具栏，不再永久占用地图右侧宽度；取景只需保留四周余量。
    expect(html).not.toContain('PANEL_WIDTH')
    expect(html).toContain('VIEW_MARGIN = 0.04')
    expect(html).toContain('(east - west) * VIEW_MARGIN')
    expect(html).toContain('(north - south) * VIEW_MARGIN')
    expect(html).toContain('Cesium.Rectangle.fromDegrees(west - margin, south - latMargin, east + margin, north + latMargin)')
  })

  it('uses a compact top toolbar instead of a persistent right-side console', () => {
    expect(html).toContain('id="topbar"')
    expect(html).toContain('id="toolActions"')
    expect(html).toContain('data-tool="select"')
    expect(html).toContain('data-tool="assets"')
    expect(html).toContain('data-tool="more"')
    expect(html).not.toContain('data-tool="note"')
    expect(html).not.toContain('data-tool="layers"')
    expect(html).toContain('id="toolDrawer"')
    expect(html).not.toContain('top-brand-name">Cesium MCP')
    expect(html).toContain('right:auto')
    expect(html).toContain('width:max-content')
    expect(html).toContain('justify-content:flex-start')
    expect(html).toContain('--ui-surface-glass:rgba(255,255,255,.96)')
    expect(html).not.toContain('<aside class="panel">')
  })

  it('uses the shared UI component and SVG icon system for reusable controls', () => {
    const script = inlineScript(html)
    expect(html).toContain('class="ui-btn tool-btn"')
    expect(html).toContain('class="ui-icon"')
    expect(html).toContain('id="assetFileDropzone"')
    expect(html).toContain('class="ui-upload"')
    expect(html).toContain('id="assetFileName"')
    expect(html).toContain('class="ui-btn ui-btn-primary ui-btn-wide"')
    expect(script).toContain('UI_TEMPLATES.layerAdjust')
    expect(script).toContain("dropzone.classList.add('dragging')")
    expect(script).toContain("setSelectedAssetFile(file)")
  })

  it('gives every rendered tool button a shared tooltip', () => {
    const buttons = html.match(/<button\b[^>]*>/g) ?? []
    expect(buttons.length).toBeGreaterThan(10)
    for (const button of buttons) {
      expect(button).toContain('data-tooltip=')
    }
    expect(html).toContain('id="viewerTooltip"')
    expect(html).toContain('.viewer-tooltip.show{display:block}')
    const script = inlineScript(html)
    expect(script).toContain("event.target.closest('[data-tooltip]')")
    expect(script).toContain('showViewerTooltip(target, false)')
  })

  it('places the independent white layer control on a second row', () => {
    expect(html).toContain('.layer-control{--layer-accent:var(--ui-accent);position:fixed;top:62px;right:10px')
    expect(html).toContain('background:var(--ui-surface-glass)')
    expect(html).toContain('--ui-accent-soft:#eff6ff')
    expect(html).toContain('right:54px')
  })

  it('keeps Cesium imagery credits visible', () => {
    expect(html).not.toContain('.cesium-viewer-bottom{display:none!important}')
    expect(html).toContain('.cesium-credit-logoContainer{display:none!important}')
  })

  it('uses a perspective 3D camera with right-drag view control', () => {
    const script = inlineScript(html)
    expect(script).toContain("cc.tiltEventTypes = mode === '3D' ? Cesium.CameraEventType.RIGHT_DRAG : undefined")
    expect(script).toContain('cc.zoomEventTypes = [Cesium.CameraEventType.WHEEL, Cesium.CameraEventType.PINCH]')
    expect(script).toContain("cc.maximumTiltAngle = mode === '3D' ? Cesium.Math.toRadians(70) : undefined")
    expect(script).toContain("viewer.scene.canvas.addEventListener('contextmenu'")
    expect(script).toContain('viewer.scene.skyBox.show = false')
    expect(script).toContain("duration: 0.15")
  })

  it('shows an editable map note card with usable measurement controls', () => {
    const script = inlineScript(html)
    expect(html).toContain('id="annotationBar"')
    expect(html).toContain('id="annotationInput"')
    expect(html).toContain('<textarea id="annotationInput"')
    expect(html).toContain('id="measurementActions"')
    expect(html).toContain('id="measurementUndo"')
    expect(html).toContain('id="measurementFinish"')
    expect(html).toContain('id="measurementCancel"')
    expect(script).toContain("e.key === 'Enter' && (e.ctrlKey || e.metaKey)")
    expect(script).toContain('function undoMeasurementPoint()')
    expect(script).toContain('measurementActions')
    expect(script).toContain("window.addEventListener('resize', keepAnnotationInViewport)")
    expect(script).toContain('window.innerWidth - annotationBar.offsetWidth - 10')
    expect(html).toContain('.annotation-bar textarea:focus-visible')
    expect(html).toContain('data-quick="point-note"')
    expect(html).toContain('点选位置并添加备注')
    expect(html).toContain('data-quick="identify-note"')
    expect(html).toContain('aria-pressed="false" data-quick="identify-note"')
    expect(html).toContain('id="annotationFeatureDetails"')
    expect(html).toContain('id="identifyClusterPicker"')
    expect(html).toContain('id="identifyClusterSearch"')
    expect(script).toContain('showIdentifyClusterPicker(candidates')
    expect(script).toContain('viewer.scene.drillPick(position, 64)')
    expect(script).toContain('displayProperties: info.properties || {}')
    expect(script).toContain('annotationFeatureDetails.replaceChildren()')
    expect(html).toContain('data-tool="measure"')
    expect(html).toContain('data-tool="spatial"')
    expect(html).toContain('data-buffer="500"')
    expect(html).toContain('data-spatial-action="nearby"')
    expect(html).toContain('data-spatial-action="nearest"')
    expect(html).toContain('data-spatial-action="selection-summary"')
    expect(html).not.toContain('id="noteSelectionStatus"')
    expect(html).not.toContain('id="selectionBadge"')
    expect(script).toContain('showAnnotationBar(annotationAnchorPoint)')
    expect(script).toContain("if (mode === 'point')")
    expect(script).toContain("if (mode === 'identify')")
    expect(script).toContain("mode === 'measure-distance' || mode === 'measure-area'")
    expect(script).toContain('longitude: pointContext.longitude')
    expect(script).toContain('feature: featureContext')
    expect(script).toContain('measurement: measurementContext')
    expect(script).toContain('spatialQuery: spatialQueryContext')
    expect(script).toContain("pointCount: currentSelection.polygon.length")
    expect(script).toContain("positions: measurementContext.positions.slice(0, 24)")
    expect(script).toContain("positionCount: measurementContext.positions.length")
    expect(script).toContain("return { properties: result, truncated: truncated }")
    expect(script).toContain("setMode(action === 'nearest' ? 'spatial-nearest' : 'spatial-nearby')")
    expect(script).toContain('selectionSync = null')
    expect(script).toContain('syncSelection(currentSelection)')
    expect(script).toContain('renderSelectionBufferControls(restored.bufferMeters || 0)')
    expect(script).toContain('submitMapNote(true, annotationInput)')
    expect(script).toContain("if (file.size > 50 * 1024 * 1024)")
    expect(script).toContain('xhr.status === 413')
    expect(script).toContain("xhr.getResponseHeader('content-type')")
    expect(script).toContain("sendSessionEvent('note.deleted'")
    expect(script).toContain('if (currentSelection) {')
    expect(script).toContain('clearSelection()')
  })

  it('keeps the More menu minimal', () => {
    expect(html).not.toContain('data-quick="china"')
    expect(html).not.toContain('data-quick="shanghai"')
    expect(html).not.toContain('调试记录')
    expect(html).not.toContain('连接状态')
    expect(html).not.toContain('视角、示例数据、连接状态与调试信息')
    expect(html).toContain('示例数据')
    expect(html).toContain('data-quick="sample-point"')
    expect(html).toContain('data-quick="sample-cluster"')
    expect(html).toContain('data-quick="sample-line"')
    expect(html).toContain('data-quick="sample-polygon"')
    expect(html).toContain('data-quick="sample-heatmap"')
    expect(html).toContain('data-quick="sample-grid-heatmap"')
    expect(html).toContain('data-quick="sample-hex-heatmap"')
    expect(html).toContain('data-quick="sample-flow-line"')
    expect(html).toContain('data-quick="sample-od-line"')
    expect(html).toContain('data-quick="sample-bar-3d"')
    expect(html).toContain('data-quick="sample-pulse-point"')
    expect(html).toContain('点数据')
    expect(html).toContain('聚合点')
    expect(html).toContain('线数据')
    expect(html).toContain('面数据')
    expect(html).toContain('连续热力')
    expect(html).toContain('网格热力')
    expect(html).toContain('蜂窝热力')
    expect(html).toContain('动态飞线')
    expect(html).toContain('OD 迁徙线')
    expect(html).toContain('3D 柱状')
    expect(html).toContain('动态扩散点')
    expect(html).toContain("name: '深圳示例 · 点'")
    expect(html).toContain("name: '深圳示例 · 聚合点'")
    expect(html).toContain("name: '深圳示例 · 线'")
    expect(html).toContain("name: '深圳示例 · 面'")
    expect(html).toContain("name: '深圳示例 · GPU 热力图'")
    expect(html).toContain("name: '深圳示例 · 网格热力'")
    expect(html).toContain("name: '深圳示例 · 蜂窝热力'")
    expect(html).toContain("name: '深圳示例 · 动态飞线'")
    expect(html).toContain("name: '深圳示例 · OD 迁徙线'")
    expect(html).toContain("name: '深圳示例 · 3D 柱状专题'")
    expect(html).toContain("name: '深圳示例 · 动态扩散点'")
    expect(html).toContain("return run('addHeatmap'")
    expect(html).toContain("mode: 'grid'")
    expect(html).toContain("mode: 'hex'")
    expect(html).toContain("return run('addFlowLineLayer'")
    expect(html).toContain("return run('addBarChartLayer'")
    expect(html).toContain("return run('addPulsePointLayer'")
    expect(html).toContain("weightField: 'weight'")
    expect(html).toContain('地图操作')
    expect(html).toContain('data-quick="reset"')
    expect(html).toContain('data-quick="clear"')
  })

  it('adapts layer style controls to specialized layer types', () => {
    const script = inlineScript(html)
    expect(script).toContain('var LAYER_TYPE_REGISTRY = ')
    expect(script).toContain('function resolveLayerTypeSpec(type)')
    expect(script).toContain('var spec = resolveLayerTypeSpec(layer.type || type)')
    expect(script).toContain("var target = input.getAttribute('data-style-target')")
    expect(script).toContain('params[target] = {}')
    expect(script).toContain('params[target][paramKey] = transformed')
    expect(script).toContain('"label":"聚合半径"')
    expect(script).toContain('"label":"最小聚合数"')
    expect(script).toContain('"label":"聚合颜色"')
    expect(script).toContain('"label":"聚合点大小"')
    expect(script).toContain('"label":"聚合文字缩放"')
    expect(script).toContain('"label":"影响半径"')
    expect(script).toContain('"label":"单元尺寸"')
    expect(script).toContain('"label":"纹理分辨率"')
    expect(script).toContain('"label":"色相"')
    expect(script).toContain('"label":"轨迹线宽"')
    expect(script).toContain('"target":"heatmapStyle"')
    expect(script).toContain('"target":"clusterStyle"')
    expect(script).toContain('"target":"trajectoryStyle"')
    expect(script).toContain('"target":"flowStyle"')
    expect(script).toContain('"target":"barStyle"')
    expect(script).toContain('"target":"pulseStyle"')
    expect(script).toContain('"label":"弧高 (m)"')
    expect(script).toContain('layer-style-section-title')
    expect(script).toContain('data-gradient-stop')
    expect(script).toContain("inputType === 'gradient'")
    expect(script).toContain('restoreAssetVisualizationFromRuntime')
    expect(script).toContain('layer.loadOptions.restoreAction')
    expect(script).toContain('layer-range-number')
    expect(script).toContain('"label":"最大柱高 (m)"')
    expect(script).toContain('"label":"扩散倍率"')
  })

  it('dropped the old Beijing-centred default view and sample data', () => {
    expect(html).not.toContain('116.397')
    expect(html).not.toContain('39.908')
    expect(html).not.toContain('Beijing')
  })

  it('does not hardcode a Cesium Ion token', () => {
    expect(html).not.toContain('defaultAccessToken = \'eyJ')
  })
})

describe('minimalLongitudeBounds', () => {
  it('keeps a normal longitude interval in west-to-east order', () => {
    const [west, east] = minimalLongitudeBounds([113.8, 114.2, 114.0])
    expect(west).toBeCloseTo(113.8)
    expect(east).toBeCloseTo(114.2)
  })

  it('represents an antimeridian-crossing interval with west > east', () => {
    const [west, east] = minimalLongitudeBounds([179, -179, 178.5, -178.5])
    expect(west).toBeCloseTo(178.5)
    expect(east).toBeCloseTo(-178.5)
    expect(west).toBeGreaterThan(east)
  })

  it('returns the same longitude for a single point', () => {
    expect(minimalLongitudeBounds([180])).toEqual([-180, -180])
  })
})
