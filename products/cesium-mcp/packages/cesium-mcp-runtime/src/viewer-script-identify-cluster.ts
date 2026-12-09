/** Embedded Viewer: inspect Cesium's real cluster member IDs, not a synthetic feature. */
export const VIEWER_IDENTIFY_CLUSTER_SCRIPT = `
  var identifyClusterMembers = []
  var identifyClusterAnchor = null

  function hideIdentifyClusterPicker() {
    identifyClusterMembers = []
    identifyClusterAnchor = null
    var popup = $('identifyClusterPicker')
    if (popup) popup.classList.remove('show')
  }

  function identifyClusterColor(entity) {
    try {
      var graphics = entity.billboard || entity.point
      var color = graphics && graphics.color && graphics.color.getValue(Cesium.JulianDate.now())
      if (color && typeof color.toCssColorString === 'function') return color.toCssColorString()
    } catch (err) { /* Use a neutral swatch if the color is dynamic/unavailable. */ }
    return '#64748b'
  }

  function identifyClusterTitle(entity) {
    var fields = {}
    var props = entity.properties
    if (props) {
      var keys = props.propertyNames || []
      for (var i = 0; i < keys.length; i++) {
        var key = keys[i]
        if (!/(名称|name|title|label)$/i.test(key)) continue
        try { fields[key] = props[key].getValue(Cesium.JulianDate.now()) } catch (err) { /* ignore */ }
      }
    }
    return featureDisplayName(entity.name || null, fields, String(entity.id))
  }

  function identifyClusterCategory(entity) {
    var layer = identifyEntityLayer(entity)
    if (!layer.categoryField || !entity.properties) return ''
    try {
      var value = entity.properties[layer.categoryField]?.getValue(Cesium.JulianDate.now())
      return value === null || value === undefined ? '' : String(value)
    } catch (err) { return '' }
  }

  function renderIdentifyClusterPicker() {
    var list = $('identifyClusterGroups')
    var search = $('identifyClusterSearch')
    var summary = $('identifyClusterSummary')
    if (!list) return
    list.replaceChildren()
    var queryText = search ? search.value.trim().toLocaleLowerCase() : ''
    var matching = identifyClusterMembers.filter(function (item) {
      return !queryText || (item.name + ' ' + item.category).toLocaleLowerCase().indexOf(queryText) >= 0
    })
    var groups = new Map()
    matching.forEach(function (item) {
      var key = item.color + '\\u0000' + item.category
      if (!groups.has(key)) groups.set(key, { color: item.color, category: item.category, members: [] })
      groups.get(key).members.push(item)
    })
    var sortedGroups = Array.from(groups.values()).sort(function (a, b) {
      return a.category.localeCompare(b.category, 'zh-CN') || a.color.localeCompare(b.color)
    })
    var remaining = 200
    sortedGroups.forEach(function (group, groupIndex) {
      if (remaining <= 0) return
      group.members.sort(function (a, b) { return a.name.localeCompare(b.name, 'zh-CN') })
      var section = document.createElement('div')
      var heading = document.createElement('div')
      heading.className = 'identify-cluster-group-label'
      var dot = document.createElement('span')
      dot.className = 'identify-cluster-swatch'
      dot.style.background = group.color
      var label = document.createElement('span')
      label.textContent = (group.category || '颜色组 ' + (groupIndex + 1)) + ' · ' + group.members.length + ' 个'
      heading.appendChild(dot)
      heading.appendChild(label)
      section.appendChild(heading)
      group.members.slice(0, remaining).forEach(function (item) {
        var button = document.createElement('button')
        button.type = 'button'
        button.className = 'identify-cluster-item'
        button.setAttribute('data-identify-index', String(item.index))
        var swatch = document.createElement('span')
        swatch.className = 'identify-cluster-swatch'
        swatch.style.background = item.color
        var title = document.createElement('span')
        title.className = 'identify-cluster-item-name'
        title.textContent = item.name
        button.appendChild(swatch)
        button.appendChild(title)
        section.appendChild(button)
      })
      list.appendChild(section)
      remaining -= Math.min(remaining, group.members.length)
    })
    if (summary) summary.textContent = !matching.length ? '没有匹配的项目'
      : matching.length > 200 ? '匹配 ' + matching.length + ' 个，显示前 200 个；可搜索其他项目'
        : '共 ' + matching.length + ' 个项目'
  }

  function showIdentifyClusterPicker(entities, point) {
    hideAnnotationBar()
    identifyClusterAnchor = { x: point.x, y: point.y }
    identifyClusterMembers = entities.map(function (entity, index) {
      return {
        index: index,
        entity: entity,
        name: identifyClusterTitle(entity),
        color: identifyClusterColor(entity),
        category: identifyClusterCategory(entity),
      }
    })
    var popup = $('identifyClusterPicker')
    if (!popup) return
    var heading = $('identifyClusterHeading')
    if (heading) heading.textContent = '聚合要素 · ' + identifyClusterMembers.length + ' 个'
    var search = $('identifyClusterSearch')
    if (search) search.value = ''
    renderIdentifyClusterPicker()
    popup.classList.add('show')
    var width = popup.offsetWidth || 390
    var height = popup.offsetHeight || 440
    popup.style.left = Math.max(10, Math.min(point.x + 14, window.innerWidth - width - 10)) + 'px'
    popup.style.top = Math.max(62, Math.min(point.y - 30, window.innerHeight - height - 12)) + 'px'
  }

  var identifyClusterSearch = $('identifyClusterSearch')
  if (identifyClusterSearch) identifyClusterSearch.addEventListener('input', renderIdentifyClusterPicker)
  var identifyClusterClose = $('identifyClusterClose')
  if (identifyClusterClose) identifyClusterClose.addEventListener('click', hideIdentifyClusterPicker)
  var identifyClusterGroups = $('identifyClusterGroups')
  if (identifyClusterGroups) identifyClusterGroups.addEventListener('click', function (event) {
    var button = event.target && event.target.closest ? event.target.closest('[data-identify-index]') : null
    if (!button) return
    var item = identifyClusterMembers[Number(button.getAttribute('data-identify-index'))]
    if (!item || selMode !== 'identify') return
    var anchor = identifyClusterAnchor
    var requestId = ++identifyRequestId
    hideIdentifyClusterPicker()
    inspectIdentifiedEntity(item.entity, anchor, requestId)
  })
`
