/** Official Viewer's presentation-only imagery. Never register these layers with the
 * Bridge's command collection, MapSession persistence, or checkpoint history. */
export const VIEWER_DEFAULT_LAYERS_SCRIPT = `
  var catalogEntries = new Map()
  var sessionLayerCount = 0
  function updateTreeCount() {
    if (layerCountEl) layerCountEl.textContent = String((sessionLayerCount || 0) + (catalogEntries ? catalogEntries.size : 0))
  }
  var catalogRevision = undefined
  var catalogRequest = null
  var catalogHttpBusy = false
  var catalogTimer = null
  var catalogPanel = $('defaultLayerTree')
  var catalogSection = $('defaultLayerSection')
  var catalogStatus = $('defaultLayerStatus')
  var catalogPrefKey = 'cesium.default-layer-visibility.v1/' + SESSION
  var catalogPrefs = new Map()
  try {
    var savedPrefs = JSON.parse(window.sessionStorage.getItem(catalogPrefKey) || '[]')
    if (Array.isArray(savedPrefs) && savedPrefs.length <= 256) savedPrefs.forEach(function (row) {
      if (Array.isArray(row) && typeof row[0] === 'string' && typeof row[1] === 'boolean') catalogPrefs.set(row[0], row[1])
    })
  } catch (_) { /* history iframes may not have browser storage */ }
  function saveCatalogPrefs() {
    try { window.sessionStorage.setItem(catalogPrefKey, JSON.stringify(Array.from(catalogPrefs))) } catch (_) {}
  }
  function catalogUrl(value) {
    var path = value.split('{-y}').join('{reverseY}')
    if (path[0] !== '/') return path
    return new URL(window.__CESIUM_MCP_RUNTIME_ORIGIN__ || location.href, location.href).origin + path
  }
  function applyDefaultCatalog(release) {
    var revision = release ? release.revision : null
    if (revision === catalogRevision) return
    if (release && (!release.tree || release.tree.product !== 'cesium' || release.tree.schemaVersion !== 1)) throw new Error('Invalid Cesium catalog')
    var nodes = release ? release.tree.nodes : []
    var next = new Map()
    var created = []
    var closed = new Set()
    if (catalogPanel) catalogPanel.querySelectorAll('details:not([open])').forEach(function (d) { closed.add(d.dataset.defaultGroup) })
    function build(node) {
      if (node.kind === 'group') {
        var group = document.createElement('details')
        group.dataset.defaultGroup = node.id
        group.open = !closed.has(node.id)
        var title = document.createElement('summary')
        title.textContent = node.name
        group.appendChild(title)
        node.children.forEach(function (child) { group.appendChild(build(child)) })
        return group
      }
      if (node.source.kind !== 'xyz') throw new Error('Unsupported Cesium catalog source')
      var fingerprint = JSON.stringify(node.source)
      var previous = catalogEntries.get(node.id)
      var layer
      if (previous && previous.fingerprint === fingerprint) layer = previous.layer
      else {
        var provider = new Cesium.UrlTemplateImageryProvider({ url: catalogUrl(node.source.url), maximumLevel: node.source.maxZoom })
        layer = new Cesium.ImageryLayer(provider)
        created.push(layer)
      }
      var shown = catalogPrefs.has(node.id) ? catalogPrefs.get(node.id) : node.visible
      next.set(node.id, { fingerprint: fingerprint, layer: layer, visible: shown, opacity: node.opacity })
      var row = document.createElement('label')
      row.className = 'layer-tree-row'
      var check = document.createElement('input')
      check.type = 'checkbox'
      check.dataset.defaultLayer = node.id
      check.checked = shown
      check.addEventListener('change', function () {
        layer.show = check.checked
        catalogPrefs.set(node.id, check.checked)
        saveCatalogPrefs()
        viewer.scene.requestRender()
      })
      row.appendChild(check)
      var text = document.createElement('span')
      text.textContent = node.name
      row.appendChild(text)
      return row
    }
    var fragment = document.createDocumentFragment()
    try { nodes.forEach(function (n) { fragment.appendChild(build(n)) }) } catch (error) {
      created.forEach(function (layer) { layer.destroy() })
      throw error
    }
    var collection = viewer.imageryLayers
    catalogEntries.forEach(function (entry, id) {
      var replacement = next.get(id)
      if (!replacement || replacement.layer !== entry.layer) collection.remove(entry.layer, true)
    })
    var index = bridge.layerManager.basemapLayerCount
    next.forEach(function (entry) {
      var layer = entry.layer
      layer.alpha = entry.opacity
      layer.show = entry.visible
      var position = collection.indexOf(layer)
      if (position < 0) collection.add(layer, index)
      else {
        while (position > index) { collection.lower(layer); position-- }
        while (position < index) { collection.raise(layer); position++ }
      }
      index++
    })
    catalogEntries = next
    updateTreeCount()
    catalogRevision = revision
    catalogPrefs.forEach(function (_, id) { if (!next.has(id)) catalogPrefs.delete(id) })
    saveCatalogPrefs()
    if (catalogPanel) {
      catalogPanel.replaceChildren(fragment)
      catalogPanel.dataset.revision = revision === null ? '' : String(revision)
    }
    if (catalogSection) catalogSection.hidden = nodes.length === 0
    viewer.scene.requestRender()
  }
  function acceptCatalog(release) {
    try {
      applyDefaultCatalog(release)
      if (catalogStatus) catalogStatus.textContent = ''
    } catch (_) { if (catalogStatus) catalogStatus.textContent = '默认图层配置无效' }
  }
  function unavailableCatalog(clear) {
    if (clear) acceptCatalog(null)
    if (catalogStatus) catalogStatus.textContent = clear ? '默认图层不可用' : '暂时无法更新默认图层'
  }
  function resetCatalogRequest(socket) {
    if (catalogRequest && catalogRequest.socket === socket) {
      clearTimeout(catalogRequest.timeout)
      catalogRequest = null
    }
  }
  function handleCatalogReply(socket, msg) {
    if (!catalogRequest || catalogRequest.socket !== socket || msg.id !== catalogRequest.id) return false
    resetCatalogRequest(socket)
    if (msg.error) unavailableCatalog(msg.error.code === -32003)
    else if (msg.result && Object.prototype.hasOwnProperty.call(msg.result, 'catalog')) acceptCatalog(msg.result.catalog)
    else unavailableCatalog(true)
    return true
  }
  function refreshDefaultCatalog() {
    if (!bridge) return
    var socket = ws
    if (socket && socket.readyState === 1 && !catalogRequest) {
      var id = 'catalog_' + (++browserEventRequestCounter)
      var timeout = setTimeout(function () {
        resetCatalogRequest(socket)
        unavailableCatalog(false)
      }, EVENT_ACK_TIMEOUT_MS)
      catalogRequest = { socket: socket, id: id, timeout: timeout }
      try {
        socket.send(JSON.stringify({ jsonrpc: '2.0', id: id, method: 'session.defaultLayers' }))
      } catch (_) { resetCatalogRequest(socket); unavailableCatalog(false) }
    } else if (HISTORY_PREVIEW_ID && historyPreviewLoaded && !catalogHttpBusy) {
      // Read-only history windows never acquire (or replace) the live WebSocket.
      catalogHttpBusy = true
      var url = new URL('/api/default-layers', window.__CESIUM_MCP_RUNTIME_ORIGIN__ || location.href)
      url.searchParams.set('session', SESSION)
      fetch(url, { headers: runtimeHttpHeaders(), cache: 'no-store', redirect: 'error' })
        .then(function (r) {
          if (r.ok) return r.json().then(acceptCatalog)
          if (r.status === 401 || r.status === 403 || r.status === 404) { unavailableCatalog(true); return }
          return r.json().then(function (e) { unavailableCatalog(e.clear === true) })
        }).catch(function () { unavailableCatalog(false) }).finally(function () { catalogHttpBusy = false })
    }
  }
  function startDefaultCatalog() {
    refreshDefaultCatalog()
    if (!catalogTimer) catalogTimer = setInterval(refreshDefaultCatalog, 15000)
  }
`
