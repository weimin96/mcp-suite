import './style.css'
import { OpenLayersMapAdapter } from '@openlayers-mcp/openlayers-adapter'
import type { MapInteractionMode, MapViewerEvent } from '@openlayers-mcp/openlayers-adapter'
import { isMapToolName, type MapLayerSummary } from '@openlayers-mcp/contracts'
import { shouldReconnectViewer, VIEWER_REPLACED_CLOSE_CODE } from '@mcp-suite/map-connection/browser'

declare const __OPENLAYERS_RUNTIME_ORIGIN__: string

const $ = <T extends HTMLElement>(id: string): T => {
  const element = document.getElementById(id)
  if (!element) throw new Error(`Missing viewer element: #${id}`)
  return element as T
}

const sessionId = new URLSearchParams(location.search).get('sessionId') || 'default'
const viewerTicket = new URLSearchParams(location.hash.slice(1)).get('ticket')
if (viewerTicket) history.replaceState(null, '', `${location.pathname}${location.search}`)
const runtimeOrigin = __OPENLAYERS_RUNTIME_ORIGIN__ || window.location.origin
const connectionDot = $('connection-dot')
const connectionLabel = $('connection-label')
const layerList = $('layer-list')
const mapCenter = $('map-center')
const mapZoom = $('map-zoom')
const coordinateStatus = $('coordinate-status')
const modeStatus = $('mode-status')
const mapToast = $('map-toast')

$('session-id').textContent = sessionId
$('runtime-status').textContent = `Runtime ${new URL(runtimeOrigin).host}`

let socket: WebSocket | undefined
// A host can wrap the WebSocket constructor without copying its static
// constants. readyState itself always uses the standard wire value.
const OPEN_SOCKET_STATE = 1
let reconnectDelay = 500
let unsuccessfulConnects = 0
let reconnectTimer: number | undefined
let activeMode: MapInteractionMode = 'none'
let toastTimer: number | undefined

const adapter = new OpenLayersMapAdapter({
  target: $('map'),
  onEvent: handleMapEvent,
})

function showToast(message: string): void {
  mapToast.textContent = message
  mapToast.classList.add('visible')
  if (toastTimer) window.clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => mapToast.classList.remove('visible'), 2800)
}

function setConnection(connected: boolean, label: string): void {
  connectionDot.classList.toggle('connected', connected)
  connectionLabel.textContent = label
}

function handleMapEvent(event: MapViewerEvent): void {
  if (event.type === 'map:state' || event.type === 'map:ready') {
    const state = event.data as { center: [number, number]; zoom: number } | undefined
    if (state) {
      mapCenter.textContent = `${state.center[0].toFixed(4)}, ${state.center[1].toFixed(4)}`
      mapZoom.textContent = state.zoom.toFixed(1)
    }
  }
  if (event.type === 'map:pointer') {
    const point = event.data as { longitude: number; latitude: number }
    coordinateStatus.textContent = `经度 ${point.longitude.toFixed(6)} · 纬度 ${point.latitude.toFixed(6)}`
  }
  if (event.type === 'feature:edit') {
    const {layerId, featureId} = event.data as FeatureRef
    void openGeometryEditor({layerId,featureId})
  }
  if (event.type === 'feature:selected') {
    const result = event.data as { count?: number; featureId?: string; properties?: Record<string, unknown> }
    if (typeof result.count === 'number') showToast(`框选到 ${result.count} 个要素`)
    else showToast(`已选中要素 ${result.featureId ?? ''}`)
  }
  if (event.type === 'drawing:created') {
    const data = event.data as { featureId: string }
    showToast(`绘制完成：${data.featureId}`)
    renderLayers()
  }
  if (event.type === 'measurement:completed') {
    const result = event.data as { value: number; unit: string }
    showToast(`测量结果：${result.value} ${result.unit}`)
  }
}

async function renderLayers(): Promise<void> {
  const layers = await adapter.execute('list_layers', {}) as MapLayerSummary[]
  if (layers.length === 0) {
    layerList.innerHTML = '<div class="empty-state">暂无图层</div>'
    return
  }

  layerList.replaceChildren(...layers.map(layer => {
    const row = document.createElement('div')
    row.className = 'layer-row'
    const label = document.createElement('label')
    label.className = 'layer-label'
    const checkbox = document.createElement('input')
    checkbox.type = 'checkbox'
    checkbox.checked = layer.visible
    checkbox.addEventListener('change', () => {
      void adapter.execute('set_layer_visibility', { id: layer.id, visible: checkbox.checked }).then(renderLayers)
    })
    const name = document.createElement('span')
    name.className = 'layer-name'
    name.textContent = layer.name
    const count = document.createElement('span')
    count.className = 'layer-count'
    count.textContent = String(layer.featureCount)
    const download = document.createElement('button')
    download.type = 'button'
    download.className = 'layer-download'
    download.textContent = '导出'
    download.title = '下载 GeoJSON'
    download.setAttribute('aria-label', '导出 ' + layer.name + ' 为 GeoJSON')
    download.addEventListener('click', () => {
      try {
        const file = new Blob([JSON.stringify(adapter.exportLayer(layer.id))], { type: 'application/geo+json' })
        const anchor = document.createElement('a')
        anchor.href = URL.createObjectURL(file)
        const safeName = layer.name.replace(/[^\p{L}\p{N} _.-]/gu, '_').replace(/^[. ]+|[. ]+$/g, '').slice(0, 100)
        anchor.download = (safeName || 'layer') + '.geojson'
        try { anchor.click() } finally { window.setTimeout(() => URL.revokeObjectURL(anchor.href), 1000) }
      } catch (error) {
        showToast(error instanceof Error ? error.message : '图层导出失败')
      }
    })
    const remove = document.createElement('button')
    remove.className = 'layer-remove'
    remove.type = 'button'
    remove.textContent = '×'
    remove.title = '移除图层'
    remove.addEventListener('click', () => {
      void adapter.execute('remove_layer', { id: layer.id }).then(renderLayers)
    })
    label.append(checkbox, name)
    row.append(label, count, download, remove)
    return row
  }))
}

function connect(): void {
  const url = new URL('/viewer', runtimeOrigin)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  url.searchParams.set('sessionId', sessionId)
  const protocols = viewerTicket
    ? ['openlayers-mcp', `ticket.${viewerTicket}`]
    : ['openlayers-mcp']
  setConnection(false, '连接中')
  const connection = new WebSocket(url, protocols)
  socket = connection

  connection.addEventListener('open', () => {
    unsuccessfulConnects = 0
    reconnectDelay = 500
    connection.send(JSON.stringify({
      type: 'ready',
      sessionId,
      engine: 'openlayers',
      protocolVersion: 1,
    }))
    setConnection(true, '已连接')
    showToast('地图 Runtime 已连接')
  })

  connection.addEventListener('message', async message => {
    let payload: Record<string, unknown>
    try {
      payload = JSON.parse(String(message.data)) as Record<string, unknown>
    } catch {
      showToast('收到无法识别的 Runtime 消息')
      return
    }
    if (payload.type !== 'command' || typeof payload.id !== 'string'
      || typeof payload.action !== 'string' || !isMapToolName(payload.action)) return

    try {
      const data = await adapter.execute(payload.action, (payload.params ?? {}) as Record<string, unknown>)
      if (connection.readyState === OPEN_SOCKET_STATE) {
        connection.send(JSON.stringify({ type: 'result', id: payload.id, result: { success: true, data } }))
      }
      void renderLayers()
    } catch (error) {
      if (connection.readyState === OPEN_SOCKET_STATE) {
        connection.send(JSON.stringify({
          type: 'result',
          id: payload.id,
          result: { success: false, error: error instanceof Error ? error.message : String(error) },
        }))
      }
    }
  })

  connection.addEventListener('close', event => {
    if (connection !== socket) return
    setConnection(false, event.code === VIEWER_REPLACED_CLOSE_CODE ? '此会话已在其他窗口打开' : '连接断开')
    if (!shouldReconnectViewer(event.code)) return
    // Browsers intentionally hide failed-upgrade status codes. Don't keep
    // retrying a ticket that expired while this page was offline.
    if (viewerTicket && ++unsuccessfulConnects >= 5) {
      setConnection(false, '无法重连，请重新打开地图')
      return
    }
    scheduleReconnect()
  })
  connection.addEventListener('error', () => {
    setConnection(false, '连接异常')
  })
}

function scheduleReconnect(): void {
  if (reconnectTimer) window.clearTimeout(reconnectTimer)
  reconnectTimer = window.setTimeout(() => {
    reconnectDelay = Math.min(reconnectDelay * 1.8, 5000)
    connect()
  }, reconnectDelay)
}

interface FeatureRef { layerId: string; featureId: string | number }
const editor = $<HTMLDialogElement>('geometry-editor')
const geometryInput = $<HTMLTextAreaElement>('geometry-input')
const reload = $<HTMLButtonElement>('geometry-reload')
const dimensions = $<HTMLInputElement>('geometry-dimensions')
let editing: (FeatureRef & {revision:string}) | undefined

async function openGeometryEditor(ref: FeatureRef): Promise<void> {
  try {
    const current = await adapter.execute('get_feature_geometry', {...ref}) as {revision:string;geometry:unknown}
    editing = {...ref,revision:current.revision}
    $('geometry-target').textContent = ref.layerId + ' / ' + JSON.stringify(ref.featureId)
    geometryInput.value = JSON.stringify(current.geometry,null,2)
    dimensions.checked = false
    $('geometry-error').textContent = ''
    reload.hidden = true
    if (!editor.open) editor.showModal()
    geometryInput.focus()
  } catch (error) {
    const message = error instanceof Error ? error.message : '无法读取几何'
    if (editor.open) $('geometry-error').textContent = message
    else showToast(message)
  }
}
editor.addEventListener('close', () => { editing = undefined })
$('geometry-cancel').addEventListener('click', () => editor.close())
reload.addEventListener('click', () => { if (editing) void openGeometryEditor(editing) })
$('geometry-form').addEventListener('submit', async event => {
  event.preventDefault()
  if (!editing) return
  const {layerId,featureId,revision} = editing
  try {
    await adapter.execute('replace_feature_geometry',{layerId,featureId,expectedRevision:revision,
      geometry:JSON.parse(geometryInput.value),allowDimensionLoss:dimensions.checked})
    editor.close()
    showToast('已保存要素几何')
  } catch (error) {
    const message = error instanceof Error ? error.message : '保存失败'
    const stale = message.startsWith('Geometry changed')
    reload.hidden = !stale
    $('geometry-error').textContent = stale ? '几何已被修改。请读取最新版本后再编辑。'
      : error instanceof SyntaxError ? 'GeoJSON 格式有误，请检查括号和逗号。'
      : message.startsWith('Dropping Z/M') ? '坐标缺少原有 Z / M 值；请补全，或明确允许移除维度。' : message
  }
})

const modeLabels: Record<MapInteractionMode, string> = {
  none: '浏览模式',
  select: '点选模式',
  'box-select': '框选模式',
  'edit-geometry': '编辑几何：点选要修改的要素',
  'draw-point': '画点模式',
  'draw-line': '画线模式',
  'draw-polygon': '画面模式',
  'measure-distance': '测距模式',
  'measure-area': '测面模式',
}

document.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach(button => {
  button.addEventListener('click', () => {
    const mode = button.dataset.mode as MapInteractionMode
    activeMode = mode
    adapter.setInteractionMode(mode)
    document.querySelectorAll('[data-mode]').forEach(item => item.classList.toggle('active', item === button))
    modeStatus.textContent = modeLabels[mode]
  })
})

$('zoom-in').addEventListener('click', () => {
  adapter.zoomBy(1)
})
$('zoom-out').addEventListener('click', () => {
  adapter.zoomBy(-1)
})
$('reset-view').addEventListener('click', () => {
  void adapter.execute('set_view', { longitude: 114.0579, latitude: 22.5431, zoom: 10, durationMs: 350 })
  activeMode = 'none'
  adapter.setInteractionMode('none')
  document.querySelectorAll('[data-mode]').forEach(item => item.classList.toggle('active', item.getAttribute('data-mode') === 'none'))
  modeStatus.textContent = modeLabels.none
})
$('refresh-layers').addEventListener('click', () => void renderLayers())

void renderLayers()
connect()

window.addEventListener('beforeunload', () => {
  if (reconnectTimer) window.clearTimeout(reconnectTimer)
  adapter.dispose()
  socket?.close(1000, 'Viewer closed')
})

