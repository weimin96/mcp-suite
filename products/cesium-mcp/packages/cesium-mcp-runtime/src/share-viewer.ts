import { viewerButton } from './viewer-ui.js'
import { VIEWER_CSS } from './viewer-style.js'

/**
 * Anonymous, read-only Cesium share page.
 *
 * The share token lives only in the URL fragment and is read by this page. It is
 * sent to the product's own share introspection endpoints with an Authorization
 * header; it is never embedded in HTML, query strings, logs or asset URLs.
 */
export function getShareViewerHtml(options: { tiandituToken?: string } = {}): string {
  const tiandituToken = JSON.stringify(options.tiandituToken ?? '').replace(/</g, '\\u003c')
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Cesium 场景分享</title>
<script src="https://cesium.com/downloads/cesiumjs/releases/1.145/Build/Cesium/Cesium.js"></script>
<link href="https://cesium.com/downloads/cesiumjs/releases/1.145/Build/Cesium/Widgets/widgets.css" rel="stylesheet">
<style>${VIEWER_CSS}
.share-header{position:fixed;top:14px;left:16px;right:16px;z-index:20;display:flex;align-items:center;gap:10px;pointer-events:none}
.share-title{padding:8px 14px;border-radius:var(--r-sm);background:var(--panel);border:1px solid var(--line);backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);font-size:13.5px;font-weight:600;max-width:min(560px,70vw);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.share-meta{padding:7px 10px;border-radius:var(--r-sm);background:var(--panel);border:1px solid var(--line);color:var(--fg-dim);font-family:var(--mono);font-size:11px}
.share-layer-control{position:fixed;top:64px;right:16px;z-index:36}
.share-layer-toggle{box-shadow:0 6px 22px rgba(0,0,0,.34)}
.share-layer-panel{position:absolute;top:38px;right:0;width:248px;padding:10px;border-radius:var(--r);background:var(--panel-solid);border:1px solid var(--line);box-shadow:0 14px 40px rgba(0,0,0,.5)}
.share-layer-head{display:flex;align-items:center;gap:8px;padding:2px 4px 8px;font-size:12.5px;font-weight:600}
.share-layer-count{color:var(--fg-dim);font-family:var(--mono);font-size:11px;font-weight:400}
.share-layer-list{display:flex;flex-direction:column;gap:2px;max-height:50vh;overflow:auto}
.share-layer-row{display:flex;align-items:center;gap:8px;padding:7px 6px;border-radius:6px;font-size:12px}
.share-layer-row:hover{background:var(--raise)}
.share-layer-row input{accent-color:var(--accent)}
.share-layer-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.share-layer-status{color:var(--fg-faint);font-size:11px}
.share-error{position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);z-index:80;max-width:440px;padding:18px 20px;border-radius:var(--r);background:var(--panel-solid);border:1px solid var(--line-strong);box-shadow:0 20px 60px rgba(0,0,0,.55);font-size:13px;line-height:1.6}
.share-error strong{display:block;margin-bottom:6px;font-size:14px}
.share-error .share-error-detail{color:var(--fg-dim)}
.share-badge{position:fixed;left:16px;bottom:38px;z-index:20;padding:6px 10px;border-radius:999px;background:var(--panel);border:1px solid var(--line);color:var(--fg-dim);font-size:11px}
</style>
</head>
<body>
<div id="c"></div>
<div id="boot">
  <div class="boot-inner">
    <div class="spinner"></div>
    <div class="boot-title">正在打开分享场景</div>
    <div class="boot-msg" id="bootMsg">加载中…</div>
  </div>
</div>
<header class="share-header">
  <div class="share-title" id="shareTitle">Cesium 场景分享</div>
  <div class="share-meta" id="shareMeta" hidden></div>
</header>
<div class="share-layer-control">
  ${viewerButton({ id: 'shareLayerToggle', label: '图层', icon: 'layers', className: 'share-layer-toggle', title: '图层' })}
  <div class="share-layer-panel" id="shareLayerPanel" hidden>
    <div class="share-layer-head"><span>图层</span><span class="share-layer-count" id="shareLayerCount">0</span></div>
    <div class="share-layer-list" id="shareLayerList"></div>
  </div>
</div>
<div class="share-badge">只读分享 · 可平移、缩放和旋转</div>
<div class="share-error" id="shareError" role="alert" hidden>
  <strong id="shareErrorTitle">分享链接不可用</strong>
  <div class="share-error-detail" id="shareErrorDetail"></div>
</div>
<script>
(function () {
  'use strict'
  var TDT_TOKEN = ${tiandituToken}
  var TOKEN = (location.hash || '').replace(/^#/, '')
  var bootEl = document.getElementById('boot')
  var bootMsg = document.getElementById('bootMsg')
  var errorEl = document.getElementById('shareError')
  var errorTitle = document.getElementById('shareErrorTitle')
  var errorDetail = document.getElementById('shareErrorDetail')
  var titleEl = document.getElementById('shareTitle')
  var metaEl = document.getElementById('shareMeta')
  var layerPanel = document.getElementById('shareLayerPanel')
  var layerToggle = document.getElementById('shareLayerToggle')
  var layerListEl = document.getElementById('shareLayerList')
  var layerCountEl = document.getElementById('shareLayerCount')
  var viewer = null
  var layerResources = Object.create(null)
  var layerDescriptors = []

  function fail(title, detail) {
    if (bootEl) bootEl.classList.add('done')
    if (errorEl) errorEl.hidden = false
    if (errorTitle) errorTitle.textContent = title || '分享链接不可用'
    if (errorDetail) errorDetail.textContent = detail || ''
  }

  function done() {
    if (bootEl) bootEl.classList.add('done')
  }

  function shareHeaders() {
    return { Authorization: 'Bearer ' + TOKEN, Accept: 'application/json' }
  }

  function requestJson(path) {
    return fetch(path, { headers: shareHeaders(), cache: 'no-store' }).then(function (response) {
      return response.json().catch(function () { return {} }).then(function (body) {
        if (!response.ok) {
          var error = new Error((body && body.error) || ('HTTP ' + response.status))
          error.status = response.status
          throw error
        }
        return body
      })
    })
  }

  function parseColor(value, fallback) {
    try { return Cesium.Color.fromCssColorString(value || fallback || '#4da3ff') } catch (err) { return Cesium.Color.fromCssColorString(fallback || '#4da3ff') }
  }

  function applyLayerStyle(dataSource, descriptor) {
    var color = parseColor(descriptor.style && descriptor.style.color, descriptor.color || '#4da3ff')
    var pointSize = descriptor.style && typeof descriptor.style.pointSize === 'number' ? descriptor.style.pointSize : 10
    var width = descriptor.style && typeof descriptor.style.width === 'number' ? descriptor.style.width : 3
    dataSource.entities.values.forEach(function (entity) {
      if (entity.point) {
        entity.point.color = color
        entity.point.pixelSize = pointSize
        entity.point.outlineColor = Cesium.Color.WHITE
        entity.point.outlineWidth = 1
        entity.point.heightReference = Cesium.HeightReference.CLAMP_TO_GROUND
        entity.point.disableDepthTestDistance = Number.POSITIVE_INFINITY
      }
      if (entity.polyline) {
        entity.polyline.material = color
        entity.polyline.width = width
        entity.polyline.clampToGround = true
      }
      if (entity.polygon) {
        entity.polygon.material = color.withAlpha(0.45)
        entity.polygon.outline = true
        entity.polygon.outlineColor = color
        entity.polygon.heightReference = Cesium.HeightReference.CLAMP_TO_GROUND
      }
    })
  }

  function loadLayer(descriptor) {
    if (descriptor.format !== 'geojson') {
      return Promise.resolve({ descriptor: descriptor, skipped: true })
    }
    return fetch(descriptor.assetPath, { headers: shareHeaders(), cache: 'no-store' })
      .then(function (response) {
        if (!response.ok) throw new Error('图层数据加载失败：HTTP ' + response.status)
        return response.json()
      })
      .then(function (geoJson) {
        return Cesium.GeoJsonDataSource.load(geoJson, { clampToGround: true })
      })
      .then(function (dataSource) {
        viewer.dataSources.add(dataSource)
        dataSource.show = descriptor.visible !== false
        applyLayerStyle(dataSource, descriptor)
        layerResources[descriptor.id] = { dataSource: dataSource, descriptor: descriptor }
        return { descriptor: descriptor, dataSource: dataSource }
      })
  }

  function renderLayerList() {
    if (!layerListEl) return
    layerCountEl.textContent = String(layerDescriptors.length)
    if (!layerDescriptors.length) {
      layerListEl.innerHTML = '<div class="share-layer-status">没有图层</div>'
      return
    }
    layerListEl.innerHTML = ''
    layerDescriptors.forEach(function (descriptor) {
      var row = document.createElement('label')
      row.className = 'share-layer-row'
      var input = document.createElement('input')
      input.type = 'checkbox'
      input.checked = descriptor.visible !== false
      input.setAttribute('aria-label', '显示图层 ' + (descriptor.name || descriptor.id))
      input.addEventListener('change', function () {
        var resource = layerResources[descriptor.id]
        descriptor.visible = input.checked
        if (resource) resource.dataSource.show = input.checked
      })
      var name = document.createElement('span')
      name.className = 'share-layer-name'
      name.textContent = descriptor.name || descriptor.id
      row.appendChild(input)
      row.appendChild(name)
      if (descriptor.skipped) {
        var status = document.createElement('span')
        status.className = 'share-layer-status'
        status.textContent = '暂不支持'
        row.appendChild(status)
      }
      layerListEl.appendChild(row)
    })
  }

  function renderEntities(entities) {
    if (!Array.isArray(entities)) return
    entities.forEach(function (intent) {
      if (!intent || !intent.createParams) return
      var p = intent.createParams
      try {
        if (intent.action === 'addMarker' && typeof p.longitude === 'number' && typeof p.latitude === 'number') {
          viewer.entities.add({
            position: Cesium.Cartesian3.fromDegrees(p.longitude, p.latitude),
            point: { pixelSize: p.size || 10, color: parseColor(p.color), outlineColor: Cesium.Color.WHITE, outlineWidth: 1, heightReference: Cesium.HeightReference.CLAMP_TO_GROUND },
            label: p.label ? { text: String(p.label), font: '13px sans-serif', fillColor: Cesium.Color.WHITE, outlineColor: Cesium.Color.BLACK, outlineWidth: 2, style: Cesium.LabelStyle.FILL_AND_OUTLINE, pixelOffset: new Cesium.Cartesian2(0, -16) } : undefined,
          })
        } else if (intent.action === 'addPolyline' && Array.isArray(p.coordinates)) {
          viewer.entities.add({
            polyline: {
              positions: p.coordinates.map(function (c) { return Cesium.Cartesian3.fromDegrees(c[0], c[1], c[2] || 0) }),
              width: p.width || 3,
              material: parseColor(p.color),
              clampToGround: p.clampToGround !== false,
            },
          })
        } else if (intent.action === 'addPolygon' && Array.isArray(p.coordinates)) {
          viewer.entities.add({
            polygon: {
              hierarchy: new Cesium.PolygonHierarchy(p.coordinates.map(function (c) { return Cesium.Cartesian3.fromDegrees(c[0], c[1], c[2] || 0) })),
              material: parseColor(p.color).withAlpha(typeof p.opacity === 'number' ? p.opacity : 0.6),
              outline: true,
              outlineColor: parseColor(p.outlineColor, '#ffffff'),
              heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
            },
          })
        }
      } catch (err) { /* A single unsupported entity must not block the shared scene. */ }
    })
  }

  function applyCamera(view) {
    if (view && typeof view.longitude === 'number' && typeof view.latitude === 'number' && typeof view.height === 'number') {
      viewer.camera.setView({
        destination: Cesium.Cartesian3.fromDegrees(view.longitude, view.latitude, view.height),
        orientation: {
          heading: Cesium.Math.toRadians(view.heading || 0),
          pitch: Cesium.Math.toRadians(view.pitch || -45),
          roll: Cesium.Math.toRadians(view.roll || 0),
        },
      })
      return
    }
    var center = Cesium.Rectangle.fromDegrees(113.7167, 22.4, 114.6333, 22.8667)
    viewer.camera.setView({ destination: center })
    var fitHeight = Math.max(1000, viewer.camera.positionCartographic.height)
    var midpoint = Cesium.Rectangle.center(center)
    var target = Cesium.Cartesian3.fromRadians(midpoint.longitude, midpoint.latitude, 0)
    viewer.camera.lookAt(target, new Cesium.HeadingPitchRange(0, Cesium.Math.toRadians(-45), fitHeight * 0.6))
    viewer.camera.lookAtTransform(Cesium.Matrix4.IDENTITY)
  }

  if (!/^[A-Za-z0-9_-]{43}$/.test(TOKEN)) {
    fail('分享链接无效', '链接缺少有效的分享凭证，请向分享者重新获取。')
    return
  }

  if (typeof Cesium === 'undefined') {
    fail('地图引擎加载失败', '请检查网络后重新打开分享链接。')
    return
  }

  var options = {
    baseLayerPicker: false, geocoder: false, homeButton: false, sceneModePicker: false,
    navigationHelpButton: false, animation: false, timeline: false, fullscreenButton: false,
    infoBox: false, selectionIndicator: false, shouldAnimate: false, baseLayer: false,
  }
  try {
    viewer = new Cesium.Viewer('c', options)
    viewer.scene.backgroundColor = Cesium.Color.fromCssColorString('#0a0e17')
    if (viewer.scene.globe) viewer.scene.globe.baseColor = Cesium.Color.fromCssColorString('#223047')
    if (viewer.scene.skyBox) viewer.scene.skyBox.show = false
    var DEFAULT_TILE_URL = TDT_TOKEN
      ? 'https://t{s}.tianditu.gov.cn/vec_w/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=vec&STYLE=default&TILEMATRIXSET=w&FORMAT=tiles&TILECOL={x}&TILEROW={y}&TILEMATRIX={z}&tk=' + encodeURIComponent(TDT_TOKEN)
      : 'https://tile.openstreetmap.org/{z}/{x}/{y}.png'
    viewer.imageryLayers.addImageryProvider(new Cesium.GridImageryProvider({
      color: Cesium.Color.fromCssColorString('#2f5480'),
      glowColor: Cesium.Color.fromCssColorString('#0d1726'),
      backgroundColor: Cesium.Color.fromCssColorString('#172235'),
      cells: 4,
    }))
    viewer.imageryLayers.addImageryProvider(new Cesium.UrlTemplateImageryProvider({
      url: DEFAULT_TILE_URL,
      subdomains: TDT_TOKEN ? ['0','1','2','3','4','5','6','7'] : undefined,
      maximumLevel: TDT_TOKEN ? 18 : 19,
      credit: new Cesium.Credit(TDT_TOKEN ? '天地图' : '© OpenStreetMap contributors'),
    }))
    var cc = viewer.scene.screenSpaceCameraController
    if (cc) {
      cc.enableRotate = true
      cc.enableTranslate = true
      cc.enableZoom = true
      cc.enableTilt = true
      cc.enableLook = true
      cc.rotateEventTypes = Cesium.CameraEventType.LEFT_DRAG
      cc.translateEventTypes = Cesium.CameraEventType.LEFT_DRAG
      cc.zoomEventTypes = [Cesium.CameraEventType.WHEEL, Cesium.CameraEventType.PINCH]
      cc.tiltEventTypes = Cesium.CameraEventType.RIGHT_DRAG
      cc.maximumTiltAngle = Cesium.Math.toRadians(70)
    }
  } catch (err) {
    fail('地图初始化失败', err && err.message ? err.message : String(err))
    return
  }

  if (layerToggle) layerToggle.addEventListener('click', function () { layerPanel.hidden = !layerPanel.hidden })
  document.addEventListener('click', function (event) {
    if (!layerPanel || layerPanel.hidden) return
    var target = event.target
    if (target && target.closest && (target.closest('.share-layer-control'))) return
    layerPanel.hidden = true
  })

  requestJson('/api/share/session').then(function (payload) {
    bootMsg.textContent = '加载图层…'
    var share = payload.share || {}
    document.title = (share.title || 'Cesium 场景分享') + ' · Cesium'
    titleEl.textContent = share.title || 'Cesium 场景分享'
    metaEl.hidden = false
    metaEl.textContent = 'V' + share.revision
    layerDescriptors = Array.isArray(payload.layers) ? payload.layers : []
    renderEntities(payload.entities)
    var chain = Promise.resolve()
    layerDescriptors.forEach(function (descriptor) {
      chain = chain.then(function () {
        return loadLayer(descriptor).then(function (loaded) {
          descriptor.skipped = Boolean(loaded.skipped)
        }).catch(function (err) {
          descriptor.skipped = true
          descriptor.error = err && err.message ? err.message : String(err)
        })
      })
    })
    return chain.then(function () {
      renderLayerList()
      applyCamera(payload.lastView)
      done()
      window.__CESIUM_SHARE__ = {
        ready: true,
        viewer: viewer,
        layers: layerDescriptors,
        resources: layerResources,
      }
    })
  }).catch(function (err) {
    var status = err && err.status
    if (status === 410) fail('分享链接已失效', '该分享链接已被撤销或已过期。')
    else if (status === 404) fail('分享链接不存在', '请确认链接完整后重试。')
    else if (status === 401) fail('分享链接无效', '分享凭证校验失败。')
    else fail('分享场景加载失败', err && err.message ? err.message : String(err))
  })
})()
</script>
</body></html>`
}
