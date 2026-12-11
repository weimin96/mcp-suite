import { downloadViewerGeoJson, viewerTableCell, viewerTablePageText } from '@mcp-suite/viewer-ui'

/** Attribute filtering, selection and download state is local to the current Viewer. */
export const VIEWER_ATTRIBUTE_TABLE_SCRIPT = `
  var attributeCell = (${viewerTableCell.toString()})
  var attributePageText = (${viewerTablePageText.toString()})
  var downloadAttributeGeoJson = (${downloadViewerGeoJson.toString()})
  var attributePanel = $('attributeTable')
  var attributeFilter = $('attributeTableFilter')
  var attributeFields = $('attributeTableFields')
  var attributeHead = $('attributeTableHead')
  var attributeRows = $('attributeTableRows')
  var attributeStatus = $('attributeTableStatus')
  var attributePageSize = 25
  var attributeColumnCount = 12
  var attributeState = null

  function getAttributeSnapshot(layerId) {
    return bridge && bridge.getGeoJsonAttributes && bridge.getGeoJsonAttributes(layerId)
  }

  function attributeMessage(text) {
    attributeStatus.textContent = text
    attributeStatus.hidden = !text
  }

  function attributeSelectionChanged(state) {
    $('attributeTableCount').textContent = '已选 ' + state.selected.size
    $('attributeTableClear').disabled = !state.selected.size
    $('attributeTableExport').disabled = !state.selected.size || state.exporting
  }

  function attributeValue(value) {
    if (value === undefined) return '—'
    return typeof value === 'string' ? value : JSON.stringify(value)
  }

  function attributeId(feature, index) {
    return feature.id === undefined ? '第 ' + (index + 1) + ' 行' : JSON.stringify(feature.id)
  }

  function filterAttributeRows(state) {
    var query = attributeFilter.value.trim().toLocaleLowerCase()
    state.matching = state.indices.filter(function (index) {
      if (!query) return true
      var feature = state.snapshot.features[index]
      return (attributeId(feature, index) + ' ' + JSON.stringify(feature.properties)).toLocaleLowerCase().includes(query)
    })
  }

  function renderAttributePage(state) {
    var offset = state.page * attributePageSize
    var page = state.matching.slice(offset, offset + attributePageSize)
    attributeRows.replaceChildren(...page.map(function (index) {
      var feature = state.snapshot.features[index]
      var label = attributeId(feature, index)
      var row = document.createElement('tr')
      row.dataset.featureIndex = String(index)
      if (index === state.current) row.setAttribute('data-current', '')
      var selection = attributeCell('td', '')
      var checkbox = document.createElement('input')
      checkbox.type = 'checkbox'
      checkbox.checked = state.selected.has(index)
      checkbox.setAttribute('aria-label', '选择 ' + label + (feature.id === undefined ? '' : '（第 ' + (index + 1) + ' 行）'))
      checkbox.addEventListener('change', function () {
        if (checkbox.checked) state.selected.add(index)
        else state.selected.delete(index)
        attributeSelectionChanged(state)
      })
      selection.append(checkbox)
      var action = attributeCell('td', '')
      var locate = document.createElement('button')
      locate.className = 'ui-btn ui-btn-secondary'
      locate.type = 'button'
      locate.textContent = '定位'
      locate.setAttribute('aria-label', '定位 ' + label + (feature.id === undefined ? '' : '（第 ' + (index + 1) + ' 行）'))
      locate.disabled = !state.visible || !feature.geometry || !state.snapshot.entitiesByFeature[index].length
      locate.addEventListener('click', function () { locateAttributeFeature(state, index, row) })
      action.append(locate)
      row.append(selection, action, attributeCell('td', feature.id === undefined ? '—' : label),
        attributeCell('td', feature.geometry ? geometryTypeLabel(feature.geometry.type) : '—'))
      state.visibleFields.forEach(function (field) {
        var value = feature.properties && Object.prototype.hasOwnProperty.call(feature.properties, field)
          ? feature.properties[field] : undefined
        row.append(attributeCell('td', attributeValue(value)))
      })
      return row
    }))
    $('attributeTablePage').textContent = state.indices.length
      ? attributePageText(offset, page.length, state.matching.length) : '没有要素'
    $('attributeTablePrev').disabled = state.page === 0
    $('attributeTableNext').disabled = offset + page.length >= state.matching.length
    attributeSelectionChanged(state)
  }

  function renderAttributeColumns(state, offset) {
    state.visibleFields = state.fields.slice(offset, offset + attributeColumnCount)
    var columns = document.createElement('tr')
    columns.append(...['选择', '操作', 'ID', '几何'].concat(state.visibleFields).map(function (field) {
      return attributeCell('th', field)
    }))
    attributeHead.replaceChildren(columns)
    renderAttributePage(state)
    attributeRows.closest('.attribute-table-scroll').scrollLeft = 0
  }

  function openAttributeTable(layer) {
    var snapshot = getAttributeSnapshot(layer.id)
    if (!snapshot) return false
    var fields = new Set()
    var indices = Array.from(snapshot.features, function (feature, index) {
      Object.keys(feature.properties || {}).forEach(function (field) { fields.add(field) })
      return index
    })
    attributeState = {
      layerId: layer.id, name: layer.name || layer.id, visible: layer.visible !== false,
      snapshot: snapshot, indices: indices, fields: Array.from(fields), visibleFields: [], matching: indices,
      page: 0, selected: new Set(), current: null, exporting: false,
    }
    attributeFilter.value = ''
    attributeMessage('')
    var heading = $('attributeTableTitle')
    heading.textContent = '属性表 · ' + attributeState.name
    heading.title = heading.textContent
    attributeFields.replaceChildren()
    attributeFields.hidden = fields.size <= attributeColumnCount
    if (!attributeFields.hidden) {
      for (var first = 0; first < fields.size; first += attributeColumnCount) {
        var option = document.createElement('option')
        option.value = String(first)
        option.textContent = '属性列 ' + attributePageText(first, Math.min(attributeColumnCount, fields.size - first), fields.size)
        attributeFields.append(option)
      }
    }
    attributePanel.hidden = false
    renderAttributeColumns(attributeState, 0)
    document.body.classList.add('attribute-table-open')
    attributeRows.closest('.attribute-table-scroll').scrollTo(0, 0)
    heading.focus()
    return true
  }

  function closeAttributeTable(restoreFocus) {
    attributeState = null
    attributeFilter.value = ''
    attributeFields.replaceChildren()
    attributeHead.replaceChildren()
    attributeRows.replaceChildren()
    attributePanel.hidden = true
    document.body.classList.remove('attribute-table-open')
    if (restoreFocus) $('layerToggle').focus()
  }

  function isCurrentAttributeTable(state) {
    return state === attributeState && getAttributeSnapshot(state.layerId) === state.snapshot
  }

  function syncAttributeTable(layers) {
    if (!attributeState) return
    var layer = layers.find(function (item) { return item.id === attributeState.layerId })
    if (!layer || !isCurrentAttributeTable(attributeState)) {
      closeAttributeTable(attributePanel.contains(document.activeElement))
      return
    }
    syncAttributeVisibility(layer.id, layer.visible !== false)
  }

  function syncAttributeVisibility(layerId, visible) {
    var state = attributeState
    if (!state || state.layerId !== layerId || state.visible === visible) return
    state.visible = visible
    renderAttributePage(state)
  }

  function locateAttributeFeature(state, index, row) {
    if (!isCurrentAttributeTable(state)) return
    attributeMessage('')
    var current = attributeRows.querySelector('[data-current]')
    if (current) current.removeAttribute('data-current')
    row.setAttribute('data-current', '')
    state.current = index
    var members = state.snapshot.entitiesByFeature[index]
    var point = members.length === 1 && members[0].billboard
    var options = { duration: 0.4, offset: new Cesium.HeadingPitchRange(0, -Math.PI / 2, point ? 1600 : 0) }
    viewer.flyTo(members, options).then(function (ok) {
      if (!ok && isCurrentAttributeTable(state) && state.current === index) attributeMessage('无法定位该要素')
    }).catch(function (error) {
      if (isCurrentAttributeTable(state) && state.current === index) attributeMessage('定位失败：' + error.message)
    })
  }

  function revealAttributeEntity(entity) {
    var state = attributeState
    if (!state || !entity || !isCurrentAttributeTable(state)) return
    var index = state.snapshot.indexByEntity.get(entity)
    if (index === undefined) return
    var offset = state.matching.indexOf(index)
    if (offset < 0) {
      attributeFilter.value = ''
      state.matching = state.indices
      offset = index
    }
    var page = Math.floor(offset / attributePageSize)
    var samePage = page === state.page && attributeRows.querySelector('[data-feature-index="' + index + '"]')
    state.selected.add(index)
    state.current = index
    state.page = page
    attributeMessage('')
    if (samePage) {
      var previous = attributeRows.querySelector('[data-current]')
      if (previous) previous.removeAttribute('data-current')
      samePage.setAttribute('data-current', '')
      samePage.querySelector('input').checked = true
      attributeSelectionChanged(state)
    } else renderAttributePage(state)
    attributeRows.querySelector('[data-current]').scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }

  async function exportAttributeSelection() {
    var state = attributeState
    if (!state || state.exporting || !state.selected.size || !isCurrentAttributeTable(state)) return
    state.exporting = true
    var indices = Array.from(state.selected).sort(function (a, b) { return a - b })
    var features = state.snapshot.features
    attributeMessage('')
    attributeSelectionChanged(state)
    try {
      var assetId = state.snapshot.originalAssetId
      if (assetId) {
        // Simplified display assets preserve feature order. Read the original geometry from the same asset.
        var path = '/api/assets/' + encodeURIComponent(assetId) + '/data.geojson?session=' + encodeURIComponent(SESSION)
        var response = await fetch(path, { headers: runtimeHttpHeaders() })
        if (!response.ok) throw new Error('原始数据下载失败（HTTP ' + response.status + '）')
        var original = await response.json()
        if (original.type !== 'FeatureCollection' || !Array.isArray(original.features) || original.features.length !== features.length ||
          indices.some(function (i) {
            var candidate = original.features[i]
            return !candidate || candidate.type !== 'Feature' || candidate.id !== features[i].id ||
              candidate.geometry?.type !== features[i].geometry?.type ||
              JSON.stringify(candidate.properties) !== JSON.stringify(features[i].properties)
          })) throw new Error('原始数据与当前图层不一致')
        features = original.features
      }
      if (!isCurrentAttributeTable(state)) return
      downloadAttributeGeoJson({ type: 'FeatureCollection', features: indices.map(function (i) { return features[i] }) }, state.name + '-所选')
    } catch (error) {
      if (isCurrentAttributeTable(state)) attributeMessage('导出失败：' + error.message)
    } finally {
      state.exporting = false
      if (isCurrentAttributeTable(state)) attributeSelectionChanged(state)
    }
  }

  if (attributePanel) {
    attributePanel.addEventListener('keydown', function (event) {
      // Native controls keep their Enter/Space behavior without triggering map shortcuts.
      if (event.key === 'Enter' || event.key === 'Backspace') event.stopPropagation()
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      closeAttributeTable(true)
    })
    $('attributeTableClose').onclick = function () { closeAttributeTable(true) }
    attributeFilter.oninput = function () {
      attributeState.page = 0
      filterAttributeRows(attributeState)
      renderAttributePage(attributeState)
      attributeRows.closest('.attribute-table-scroll').scrollTop = 0
    }
    attributeFields.onchange = function () { renderAttributeColumns(attributeState, Number(attributeFields.value)) }
    function turnAttributePage(amount, button) {
      attributeState.page += amount
      renderAttributePage(attributeState)
      attributeRows.closest('.attribute-table-scroll').scrollTop = 0
      if (button.disabled) $(amount > 0 ? 'attributeTablePrev' : 'attributeTableNext').focus()
    }
    $('attributeTablePrev').onclick = function () { turnAttributePage(-1, this) }
    $('attributeTableNext').onclick = function () { turnAttributePage(1, this) }
    $('attributeTableClear').onclick = function () {
      attributeState.selected.clear()
      attributeState.current = null
      renderAttributePage(attributeState)
      attributeFilter.focus()
    }
    $('attributeTableExport').onclick = exportAttributeSelection
    var leftClickType = Cesium.ScreenSpaceEventType.LEFT_CLICK
    var nativePick = viewer.screenSpaceEventHandler.getInputAction(leftClickType)
    viewer.screenSpaceEventHandler.setInputAction(function (movement) {
      nativePick(movement)
      // Identify mode resolves ambiguous cluster members in its own picker.
      if (selMode === 'none') revealAttributeEntity(viewer.selectedEntity)
    }, leftClickType)
  }
`
