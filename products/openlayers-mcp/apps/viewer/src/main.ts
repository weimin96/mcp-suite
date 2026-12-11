import './style.css'
import {mountEditReview} from './edit-review'
import {mountWorkShare} from './work-share'
import {mountViewportInspector,viewportLabel} from './viewport-inspector'
import {mountFeatureWorkflow,downloadFeatures} from './feature-workflow'
import {editingMessage,topologyIssue} from './topology-message'
import {loadBusinessLayerCatalog, mountBusinessLayerPanel, type LayerStyleOptions} from './business-layer-panel'
import {mountDefaultTree} from './default-layer-tree'
import {layerIcon} from './layer-icons'
import { localId, SessionChannel } from './session-channel'
import { featurePatchFor } from './feature-patch'
import { mountViewerChrome } from './viewer-chrome'
import { OpenLayersMapAdapter } from '@openlayers-mcp/openlayers-adapter'
import type { MapViewerEvent } from '@openlayers-mcp/openlayers-adapter'
import { isMapToolName, mapToolWrites, type LayerMetadataPatch, type MapLayerSummary, type MapToolName } from '@openlayers-mcp/contracts'
import { shouldReconnectViewer, VIEWER_REPLACED_CLOSE_CODE } from '@mcp-suite/map-connection/browser'
import { parseFeatureCollection } from '@openlayers-mcp/core'
import { mountViewerTooltip, viewerButton, viewerFileUpload, type ViewerButtonOptions } from '@mcp-suite/viewer-ui'

declare const __OPENLAYERS_RUNTIME_ORIGIN__: string

const $ = <T extends HTMLElement>(id: string): T => {
  const element = document.getElementById(id)
  if (!element) throw new Error(`Missing viewer element: #${id}`)
  return element as T
}

function layerAction(options: ViewerButtonOptions): HTMLButtonElement {
  const template = document.createElement('template')
  template.innerHTML = viewerButton({ ...options, iconOnly: true })
  return template.content.firstElementChild as HTMLButtonElement
}

$('layer-drawer-actions').append(
  layerAction({ id: 'choose-feature-file', icon: 'plus', title: '添加图层' }),
  layerAction({ id: 'refresh-layers', icon: 'refresh', title: '刷新图层' }),
  layerAction({ id: 'collapse-all-layers', icon: 'chevronUp', title: '折叠全部' }),
  layerAction({ id: 'layer-drawer-close', icon: 'close', title: '关闭图层树' }),
)
$('choose-feature-file').setAttribute('aria-haspopup', 'dialog')
for (const [dialogId, closeId] of [
  ['layer-import', 'layer-import-close'],
  ['layer-style', 'layer-style-close'],
  ['feature-table', 'feature-close'],
  ['review-dialog', 'review-close'],
  ['viewport-inspect', 'viewport-close'],
  ['geometry-editor', 'geometry-cancel'],
  ['work-share', 'work-share-close'],
] as const) {
  $(dialogId).querySelector('.viewer-modal-heading')!.append(
    layerAction({ id: closeId, icon: 'close', title: '关闭' }),
  )
}
$('layer-style-close').setAttribute('autofocus', '')
mountViewerTooltip(document, { normalizeTitles: true })

const sessionId = new URLSearchParams(location.search).get('sessionId') || 'default'
const layerToggle = $<HTMLButtonElement>('layer-toggle')
const layerDrawer = $('layer-drawer')
const toggleLayerDrawer = (open: boolean): void => {
  if (!open && layerDrawer.contains(document.activeElement)) layerToggle.focus()
  layerDrawer.setAttribute('aria-hidden', String(!open))
  if (open) layerDrawer.removeAttribute('inert')
  else layerDrawer.setAttribute('inert', '')
  const label = open ? '收起图层面板' : '展开图层面板'
  layerToggle.setAttribute('aria-expanded', String(open))
  layerToggle.setAttribute('aria-label', label)
  layerToggle.title = label
}
toggleLayerDrawer(false)
layerToggle.addEventListener('click', () => toggleLayerDrawer(layerToggle.getAttribute('aria-expanded') !== 'true'))
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !document.querySelector('dialog[open]') && layerToggle.getAttribute('aria-expanded') === 'true') {
    toggleLayerDrawer(false)
    layerToggle.focus()
  }
})
const viewerTicket = new URLSearchParams(location.hash.slice(1)).get('ticket')
if (viewerTicket) history.replaceState(null, '', `${location.pathname}${location.search}`)
const runtimeOrigin = __OPENLAYERS_RUNTIME_ORIGIN__ || window.location.origin
let workShare: ReturnType<typeof mountWorkShare> | undefined
const chrome = mountViewerChrome({
  toolbarHost: $('viewer-toolbar-host'),
  drawerHost: $('viewer-tool-drawer-host'),
  handlers: {
    onModeChange: mode => adapter.setInteractionMode(mode),
    onSnapChange: enabled => adapter.setVertexSnapping(enabled),
    onUndo: () => { void session.history('undo').catch(reportFailure) },
    onRedo: () => { void session.history('redo').catch(reportFailure) },
    onOpenLayerTree: () => toggleLayerDrawer(layerToggle.getAttribute('aria-expanded') !== 'true'),
    onResetView: () => resetView(),
    onOpenWorkShare: () => workShare?.open(),
  },
})
const connectionDot = $('connection-dot')
const connectionLabel = $('connection-label')
const layerList = $('layer-list')
const mapCenter = $('map-center')
const mapZoom = $('map-zoom')
const mapToast = $('map-toast')

const layerFilter = $<HTMLInputElement>('layer-filter')
const filterSelected = $<HTMLButtonElement>('layer-filter-selected')

function applyLayerFilter(): void {
  const keyword = layerFilter.value.trim().toLocaleLowerCase()
  const selectedOnly = filterSelected.getAttribute('aria-pressed') === 'true'
  const filtering = Boolean(keyword) || selectedOnly
  const groups = [...$('default-layer-tree').querySelectorAll<HTMLDetailsElement>('details[data-default-group-id]')]
  if (!filtering) for (const group of groups) {
    if (group.dataset.filterWasOpen === undefined) continue
    group.open = group.dataset.filterWasOpen === 'true'
    delete group.dataset.filterWasOpen
  }
  const matches = (row: HTMLElement): boolean => {
    if (selectedOnly && !row.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked) return false
    return !keyword || (row.dataset.filterName ?? row.textContent ?? '').toLocaleLowerCase().includes(keyword)
  }
  layerList.querySelectorAll<HTMLElement>('.layer-row').forEach(row => { row.hidden = !matches(row) })
  const filterGroup = (group: HTMLElement): boolean => {
    let matched = false
    for (const child of Array.from(group.children)) {
      if (child instanceof HTMLDetailsElement && child.dataset.defaultGroupId) {
        if (filterGroup(child)) matched = true
        else child.hidden = true
      } else if (child instanceof HTMLElement && child.classList.contains('default-layer-row')) {
        const show = matches(child)
        child.hidden = !show
        if (show) matched = true
      }
    }
    group.hidden = !matched
    if (matched && filtering && group instanceof HTMLDetailsElement && !group.open) {
      if (group.dataset.filterWasOpen === undefined) group.dataset.filterWasOpen = 'false'
      group.open = true
    }
    return matched
  }
  const nodes = $('default-layer-tree').querySelector<HTMLElement>('.default-nodes')
  nodes?.querySelectorAll<HTMLElement>(':scope > details[data-default-group-id]').forEach(group => { filterGroup(group) })
  nodes?.querySelectorAll<HTMLElement>(':scope > .default-layer-row').forEach(row => { row.hidden = !matches(row) })
}

layerFilter.addEventListener('input', applyLayerFilter)
filterSelected.addEventListener('click', () => {
  const on = filterSelected.getAttribute('aria-pressed') !== 'true'
  filterSelected.setAttribute('aria-pressed', String(on))
  applyLayerFilter()
})
$('layer-drawer-close').addEventListener('click', () => toggleLayerDrawer(false))
$('collapse-all-layers').addEventListener('click', () => {
  layerDrawer.querySelectorAll('details').forEach(group => { group.open = false })
})
let filterFrame = 0
new MutationObserver(() => {
  if (filterFrame) return
  filterFrame = requestAnimationFrame(() => { filterFrame = 0; applyLayerFilter() })
}).observe(layerDrawer, {childList: true, subtree: true})

let socket: WebSocket | undefined
// A host can wrap the WebSocket constructor without copying its static
// constants. readyState itself always uses the standard wire value.
const OPEN_SOCKET_STATE = 1
let reconnectDelay = 500
let unsuccessfulConnects = 0
let reconnectTimer: number | undefined
let sourceCheck:AbortController|undefined
let catalogIssue=''
let clearSourcePreview=()=>{}
async function refreshCatalog(){
  sourceCheck?.abort()
  try{adapter.configureBusinessSources(await loadBusinessLayerCatalog());catalogIssue=''}
  catch(e){adapter.configureBusinessSources([]);catalogIssue=e instanceof Error?e.message:'业务图源目录读取失败';throw e}
}
let toastTimer: number | undefined

const adapter = new OpenLayersMapAdapter({
  target: $('map'),
  onEvent: handleMapEvent,
})

const inspector=mountViewportInspector((layerId,featureId,name)=>downloadFeatures(adapter.exportSelection(layerId,[featureId]),name+'-视窗所选'))
let layerFrame=0
function deferLayerRender(){if(!layerFrame)layerFrame=requestAnimationFrame(()=>{layerFrame=0;void renderLayers()})}
const session = new SessionChannel({
  snapshot: () => adapter.snapshot(),
  view: () => adapter.getMapState(),
  restore: snapshot => {
    inspector.close()
    adapter.restore(snapshot)
    chrome.setMode('none')
    if (editing && editor.open) {
      reload.hidden = false
      $('geometry-error').textContent = '地图已重新载入。请读取最新版本后再编辑。'
    }
    workflow.restored()
    void renderLayers()
  },
  changed: () => {
    // Prevent gestures from mutating a partly restored scene or optimistic edits
    // from leaking into a concurrent MCP command's snapshot.
    adapter.setViewportSessionActive(session.ready)
    if(!session.ready){inspector.close();sourceCheck?.abort();clearSourcePreview()}
    const locked = !session.ready || session.busy
    document.querySelector('main')!.inert = locked
    chrome.setLocked(locked)
    $<HTMLButtonElement>('geometry-save').disabled = locked
    $<HTMLButtonElement>('feature-record-save').disabled = locked
    review.availability()
    chrome.setHistoryState(session.durable, session.canUndo, session.canRedo, locked)
  },
})
// Layer metadata edits are expressible as a patch. Content, identity and stack
// changes (add/remove) deliberately stay on the full-snapshot path.
function layerMetadataPatchFor(action: MapToolName, params: Record<string,unknown>): LayerMetadataPatch | undefined {
  const layerId = typeof params.id === 'string' ? params.id : undefined
  if (!layerId) return undefined
  switch (action) {
    case 'set_layer_visibility':
      return typeof params.visible === 'boolean' ? {layerId, visible: params.visible} : undefined
    case 'set_layer_opacity':
      return typeof params.opacity === 'number' ? {layerId, opacity: params.opacity} : undefined
    case 'move_layer':
      return typeof params.index === 'number' ? {layerId, index: params.index} : undefined
    case 'set_layer_field_style':
      return Object.hasOwn(params, 'fieldStyle')
        ? {layerId, fieldStyle: params.fieldStyle as LayerMetadataPatch['fieldStyle']}
        : undefined
    default:
      return undefined
  }
}
function execute(action: MapToolName, params: Record<string,unknown>, id = localId(), includeCommandResult = false) {
  const apply = () => {
    if(action==='apply_batch_attributes'&&!session.durable)throw new Error('批量修改需要开启 SQLite 会话，以便整体撤销。')
    // Durable mutations commit the final camera, not an intermediate animation frame.
    return adapter.execute(action, params, !session.durable)
  }
  if (!mapToolWrites[action]) return session.run(apply)
  const patch = layerMetadataPatchFor(action, params)
  // Content edits commit the affected feature documents only; edits a patch cannot
  // express (and Runtimes without the capability) keep the full snapshot.
  return patch
    ? session.mutateLayerMetadata(id, patch, apply, includeCommandResult)
    : session.mutateFeaturePatch(id, apply, data => featurePatchFor(action, params, data), includeCommandResult)
}
const review=mountEditReview(session)
workShare=mountWorkShare({sessionId,viewerTicket:viewerTicket??undefined,notify:showToast})
const workflow=mountFeatureWorkflow({execute,exportSelection:(id,ids)=>adapter.exportSelection(id,ids),afterEdit:renderLayers,notify:showToast,
  reviewRevision:()=>session.reviewEnabled?session.mapRevision:undefined,draftReview:review.draft,
  durable:()=>session.durable, revisions:(layer,ids)=>adapter.selectionRevisions(layer,ids),
  startBox:()=>document.querySelector<HTMLButtonElement>('[data-mode="box-select"]')?.click()})
const maxGeoJsonBytes = 10 * 1024 * 1024
const layerImport = $<HTMLDialogElement>('layer-import')
const importForm = $<HTMLFormElement>('layer-import-form')
const importFields = $<HTMLFieldSetElement>('layer-import-fields')
const importSource = $<HTMLSelectElement>('layer-import-source')
const importName = $<HTMLInputElement>('layer-import-name')
const importType = $<HTMLSelectElement>('layer-import-type')
const importCatalog = $('layer-import-catalog')
const importLocal = $('layer-import-local')
importLocal.innerHTML = viewerFileUpload({
  id: 'feature-file', title: '拖拽文件到此处', hint: '', buttonLabel: '选择文件',
  accept: '.geojson,.json,.zip,application/geo+json',
})
const importFile = $<HTMLInputElement>('feature-file')
const fileDropzone = $('feature-fileDropzone')
const fileName = $('feature-fileName')
importFile.setAttribute('aria-describedby', fileName.id)
fileName.setAttribute('role', 'status')
const importUrl = $<HTMLInputElement>('layer-import-url')
const importError = $('layer-import-error')
const importProgress = $('layer-import-progress')
const importClose = $<HTMLButtonElement>('layer-import-close')
const importSubmit = $<HTMLButtonElement>('layer-import-submit')
let catalogSourceId = ''

function syncImportSubmit(): void {
  const ready = (importSource.value === 'file' && importFile.files?.length) ||
    (importSource.value === 'url' && importUrl.value.trim()) ||
    (importSource.value === 'catalog' && catalogSourceId)
  importSubmit.disabled = importFields.disabled || !ready
}

function updateImportSource(): void {
  const local = importSource.value === 'file'
  const remote = importSource.value === 'url'
  const catalog = importSource.value === 'catalog'
  importLocal.hidden = importFile.disabled = !local
  $('layer-import-remote').hidden = importUrl.disabled = !remote
  importCatalog.hidden = !catalog
  importType.disabled = catalog
  if (catalog) importType.value = ''
  fileDropzone.classList.remove('dragging')
  importError.textContent = ''
  if (catalog) void sourcePanel.refresh()
  else sourcePanel.clearPreview()
  syncImportSubmit()
}

function updateImportFile(): void {
  const file = importFile.files?.[0]
  let error = ''
  if (file && !/\.(geojson|json|zip)$/i.test(file.name)) {
    error = '请选择 .geojson、.json 或 Shapefile .zip 文件'
  } else if (file && !/\.zip$/i.test(file.name) && file.size > maxGeoJsonBytes) {
    error = 'GeoJSON 超过 10 MiB'
  }
  if (error) importFile.value = ''
  const selectedFile = importFile.files?.[0]
  fileName.textContent = selectedFile?.name ?? ''
  fileName.title = selectedFile?.name ?? ''
  fileName.classList.toggle('has-file', Boolean(selectedFile))
  importError.textContent = error
  syncImportSubmit()
}

async function fetchGeoJson(url: URL): Promise<string> {
  const signal = AbortSignal.timeout(15_000)
  try {
    const response = await fetch(url, { mode: 'cors', credentials: 'omit', signal })
    if (!response.ok || Number(response.headers.get('Content-Length')) > maxGeoJsonBytes) {
      await response.body?.cancel()
      if (!response.ok) throw new Error(`URL 请求失败（HTTP ${response.status}）`)
      throw new Error('GeoJSON 超过 10 MiB')
    }
    if (!response.body) throw new Error('URL 响应没有内容')
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    const chunks: string[] = []
    let size = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > maxGeoJsonBytes) {
          await reader.cancel()
          throw new Error('GeoJSON 超过 10 MiB')
        }
        chunks.push(decoder.decode(value, { stream: true }))
      }
      chunks.push(decoder.decode())
      return chunks.join('')
    } finally {
      reader.releaseLock()
    }
  } catch (error) {
    if (signal.aborted) throw new Error('读取 GeoJSON 超时（15 秒）')
    if (error instanceof TypeError) throw new Error('无法读取 GeoJSON URL，请检查网络和源站的 CORS 设置')
    throw error
  }
}

function parseLayerJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    throw new Error('JSON 格式无效，请检查 GeoJSON 内容')
  }
}

const geometryTypes = new Map([
  ['Point', 'point'], ['MultiPoint', 'point'],
  ['LineString', 'line'], ['MultiLineString', 'line'],
  ['Polygon', 'polygon'], ['MultiPolygon', 'polygon'],
])

function incompatibleGeometry(geometry: unknown, selectedType: string): string | undefined {
  if (geometry === null) return
  // The shared FeatureCollection parser already validates every geometry and collection member.
  const { type, geometries } = geometry as { type: string; geometries?: unknown[] }
  if (type === 'GeometryCollection') {
    for (const member of geometries!) {
      const incompatible = incompatibleGeometry(member, selectedType)
      if (incompatible) return incompatible
    }
  } else if (geometryTypes.get(type) !== selectedType) {
    return type
  }
}

async function runLayerImport(progress: string, addLayer: () => Promise<string>): Promise<void> {
  if (importFields.disabled) return
  importError.textContent = ''
  importProgress.textContent = progress
  importFields.disabled = importClose.disabled = importSubmit.disabled = true
  try {
    const message = await addLayer()
    layerImport.close()
    showToast(message)
  } catch (error) {
    const message = editingMessage(error)
    const detail = message === 'Expected a GeoJSON FeatureCollection' || message === 'GeoJSON must be an object'
      ? '请选择包含 features 数组的 GeoJSON FeatureCollection'
      : message
    importError.textContent = `添加图层失败：${detail}`
  } finally {
    importProgress.textContent = ''
    importFields.disabled = importClose.disabled = false
    syncImportSubmit()
  }
}

function importLayer(source: File | URL): Promise<void> {
  const customName = importName.value.trim()
  const selectedType = importType.value
  const typeLabel = importType.selectedOptions[0]?.textContent
  return runLayerImport(source instanceof File ? '正在读取文件…' : '正在下载 GeoJSON…', async () => {
    let data: unknown
    let filename: string
    if (source instanceof File) {
      filename = source.name
      if (/\.zip$/i.test(filename)) {
        data = await (await import('./shapefile-import.js')).importShapefileZip(source)
      } else {
        data = parseLayerJson(await source.text())
      }
    } else {
      filename = source.pathname.split('/').pop() || source.hostname
      data = parseLayerJson(await fetchGeoJson(source))
    }
    if (selectedType) {
      const collection = parseFeatureCollection(data)
      for (const [index, feature] of collection.features.entries()) {
        const mismatch = incompatibleGeometry(feature.geometry, selectedType)
        if (mismatch) throw new Error(`所选图层类型为「${typeLabel}」，第 ${index + 1} 个要素包含 ${mismatch} 几何`)
      }
    }
    const name = customName || filename.replace(/\.(geojson|json|zip)$/i, '').trim().slice(0, 200) || '导入图层'
    importProgress.textContent = '正在添加到会话…'
    const { featureCount } = await executeLayerControl('add_geojson_layer', { name, data }) as { featureCount: number }
    return `已导入 ${featureCount} 个要素`
  })
}

function resetImportForm(): void {
  importForm.reset()
  updateImportFile()
  sourcePanel.reset()
  updateImportSource()
}

$('choose-feature-file').addEventListener('click', () => {
  resetImportForm()
  layerImport.showModal()
})
importSource.addEventListener('change', updateImportSource)
importUrl.addEventListener('input', () => {
  importError.textContent = ''
  syncImportSubmit()
})
importClose.addEventListener('click', () => layerImport.close())
layerImport.addEventListener('close', () => { if (!layerImport.open) resetImportForm() })
layerImport.addEventListener('cancel', event => { if (importFields.disabled) event.preventDefault() })
importFile.addEventListener('change', updateImportFile)
function highlightDropzone(event: DragEvent): void {
  if (!event.dataTransfer?.types.includes('Files')) return
  event.preventDefault()
  const canSelect = !importFile.matches(':disabled')
  event.dataTransfer.dropEffect = canSelect ? 'copy' : 'none'
  fileDropzone.classList.toggle('dragging', canSelect)
}
fileDropzone.addEventListener('dragenter', highlightDropzone)
fileDropzone.addEventListener('dragover', highlightDropzone)
fileDropzone.addEventListener('dragleave', event => {
  if (!(event.relatedTarget instanceof Node && fileDropzone.contains(event.relatedTarget))) {
    fileDropzone.classList.remove('dragging')
  }
})
fileDropzone.addEventListener('drop', event => {
  event.preventDefault()
  fileDropzone.classList.remove('dragging')
  const file = event.dataTransfer?.files[0]
  if (!file || importFile.matches(':disabled')) return
  const selection = new DataTransfer()
  selection.items.add(file)
  importFile.files = selection.files
  updateImportFile()
})
importForm.addEventListener('submit', event => {
  event.preventDefault()
  if (importSubmit.disabled) return
  if (importSource.value === 'catalog') {
    const name = importName.value.trim()
    void runLayerImport('正在添加图层…', async () => {
      await executeLayerControl('add_business_layer', { sourceId: catalogSourceId, ...(name ? { name } : {}) })
      return '已添加图层'
    })
    return
  }
  if (importSource.value === 'file') {
    const file = importFile.files?.[0]
    if (file) void importLayer(file)
    return
  }
  if (importSource.value !== 'url') return
  const url = URL.parse(importUrl.value.trim())
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    importError.textContent = '请输入不含账号或密码的 HTTP(S) URL'
    return
  }
  void importLayer(url)
})

async function executeLayerControl(action: MapToolName, params: Record<string, unknown>) {
  const result = await execute(action, params)
  if (mapToolWrites[action]) await renderLayers().catch(reportFailure)
  return result
}
const sourcePanel = mountBusinessLayerPanel(importCatalog, {
  mode: 'source', execute: executeLayerControl, reload: refreshCatalog, catalogIssue: () => catalogIssue,
  onSelectionChange: sourceId => {
    catalogSourceId = sourceId
    syncImportSubmit()
  },
  preview:async(id,signal)=>{
    if(!session.ready)throw new Error('请等待会话连接后再预览')
    sourceCheck?.abort();const job=new AbortController();sourceCheck=job
    try{return await adapter.previewBusinessSource(id,AbortSignal.any([signal,job.signal]))}
    finally{if(sourceCheck===job)sourceCheck=undefined}
  },
})
clearSourcePreview = sourcePanel.clearPreview
resetImportForm()

const layerStyle = $<HTMLDialogElement>('layer-style')
let styleTrigger = ''
$('layer-style-close').addEventListener('click', () => layerStyle.close())
layerStyle.addEventListener('close', () => {
  if (document.querySelector('dialog[open]') || layerDrawer.getAttribute('aria-hidden') === 'true') return
  const trigger = layerDrawer.querySelector<HTMLButtonElement>(styleTrigger)
  if (trigger?.getClientRects().length) trigger.focus()
  else $('choose-feature-file').focus()
})
function openLayerStyle(trigger: string, options: Omit<LayerStyleOptions, 'mode'>) {
  if (layerStyle.open) return
  styleTrigger = trigger
  mountBusinessLayerPanel($('layer-style-panel'), { mode: 'style', ...options })
  layerStyle.showModal()
}
function openSessionLayerStyle(id: string) {
  openLayerStyle(`[data-layer-id="${CSS.escape(id)}"] .layer-style-action`, {
    read: async () => {
      const layers = await execute('list_layers', {}) as MapLayerSummary[]
      const layer = layers.find(item => item.id === id)
      if (!layer) throw new Error('图层已移除')
      if (layer.type !== 'raster') return layer
      const catalog = await execute('list_business_sources', {}) as Array<{id: string}>
      return catalog.some(source => source.id === layer.sourceId)
        ? layer
        : { ...layer, notice: '此图源当前不可用，暂不加载影像。' }
    },
    setOpacity: opacity => executeLayerControl('set_layer_opacity', { id, opacity }),
    setFieldStyle: fieldStyle => executeLayerControl('set_layer_field_style', { id, fieldStyle }),
  })
}
function reportFailure(error: unknown) { showToast(editingMessage(error)) }
const defaultTree=mountDefaultTree($('default-layer-tree'),adapter.defaultLayers,
  JSON.stringify([runtimeOrigin,sessionId]),revision=>{
    if(socket?.readyState===OPEN_SOCKET_STATE) socket.send(JSON.stringify({type:'default_layers_read',revision}))
  }, (id, appearance) => {
    openLayerStyle(`[data-default-layer-id="${CSS.escape(id)}"] .layer-style-action`, {
      read: () => ({ ...appearance.read(), type: 'default' }),
      setOpacity: appearance.setOpacity,
      resetAppearance: appearance.reset,
    })
  })

function showToast(message: string): void {
  mapToast.textContent = message
  mapToast.classList.add('visible')
  if (toastTimer) window.clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => mapToast.classList.remove('visible'), 2800)
}

function setConnection(connected: boolean, label: string): void {
  const failed = !connected && /断开|异常|无法|其他窗口/.test(label)
  connectionDot.classList.toggle('connected', connected)
  connectionDot.classList.toggle('connecting', !connected && !failed)
  connectionDot.classList.toggle('disconnected', failed)
  connectionLabel.textContent = label
}

function handleMapEvent(event: MapViewerEvent): void {
  if(event.type==='viewport:changed'){inspector.invalidated(String(event.data));deferLayerRender();return}
  if(event.type==='viewport:selected'){
    inspector.show(event.data as Parameters<typeof inspector.show>[0]);return
  }
  if (event.type === 'map:state' || event.type === 'map:ready') {
    const state = event.data as { center: [number, number]; zoom: number } | undefined
    if (state) {
      mapCenter.textContent = `${state.center[0].toFixed(4)}°, ${state.center[1].toFixed(4)}°`
      mapZoom.textContent = state.zoom.toFixed(1)
      if (event.type === 'map:state') void session.saveGesture().catch(reportFailure)
    }
  }
  if(event.type==='feature:vertices') {
    void execute('replace_feature_geometry',event.data as Record<string,unknown>).then(()=>showToast('已保存顶点修改')).catch(reportFailure)
  }
  if(event.type==='feature:hint') showToast(String(event.data))
  if(event.type==='feature:snap') chrome.snapToggle.classList.toggle('snapped',event.data===true)
  if(event.type==='feature:box') workflow.box((event.data as {bbox:number[]}).bbox)
  if (event.type === 'feature:edit') {
    const {layerId, featureId} = event.data as FeatureRef
    void openGeometryEditor({layerId,featureId})
  }
  if (event.type === 'feature:selected') {
    const result = event.data as { layerId?:string; count?: number; featureId?: string|number; properties?: Record<string, unknown> }
    if(result.layerId && result.featureId!==undefined) workflow.select(result.layerId,result.featureId)
    if (typeof result.count === 'number') showToast(`框选到 ${result.count} 个要素`)
    else showToast(`已选中要素 ${result.featureId ?? ''}`)
  }
  if (event.type === 'drawing:created') {
    const {geometry} = event.data as {geometry:unknown}
    void session.mutate(localId(), () => adapter.addDrawing(geometry)).then(async id => {
      showToast(`绘制完成：${id}`)
      await renderLayers()
    }).catch(reportFailure)
  }
  if (event.type === 'measurement:completed') {
    const result = event.data as { value: number; unit: string }
    showToast(`测量结果：${result.value} ${result.unit}`)
  }
}

let draggedLayerIndex: number | undefined
let dropRow: HTMLElement | undefined
function clearLayerDrop(): void {
  if (dropRow) delete dropRow.dataset.drop
  dropRow = undefined
}
function resetLayerDrag(): void {
  draggedLayerIndex = undefined
  clearLayerDrop()
}

async function moveSessionLayer(id: string, index: number, focusDirection?: 'up' | 'down'): Promise<void> {
  if (!session.ready || session.busy) return
  try {
    await execute('move_layer', { id, index })
    showToast('已更新图层顺序')
  } catch (error) {
    reportFailure(error)
  } finally {
    await renderLayers()
    if (focusDirection) {
      const buttons = layerList.querySelectorAll<HTMLButtonElement>(
        `[data-layer-id="${CSS.escape(id)}"] .layer-order:not(:disabled)`)
      const target = [...buttons].find(button => button.dataset.direction === focusDirection) ?? buttons[0]
      target?.focus()
    }
  }
}

async function renderLayers(): Promise<void> {
  const layers = await adapter.execute('list_layers', {}) as MapLayerSummary[]
  workflow.refreshLayers(layers)
  resetLayerDrag()
  if (layers.length === 0) {
    layerList.innerHTML = '<div class="empty-state">暂无图层</div>'
    return
  }

  layerList.replaceChildren(...layers.map((layer, index) => {
    const row = document.createElement('div')
    row.className = 'layer-row'
    row.dataset.filterName = layer.name
    row.dataset.layerId = layer.id
    const grip = document.createElement('span')
    grip.className = 'layer-grip'
    grip.textContent = '⠿'
    grip.title = '拖动调整顺序'
    grip.setAttribute('aria-hidden', 'true')
    grip.draggable = true
    grip.addEventListener('dragstart', event => {
      if (!event.dataTransfer) return
      draggedLayerIndex = index
      event.dataTransfer.setData('text/plain', layer.name)
      event.dataTransfer.effectAllowed = 'move'
    })
    grip.addEventListener('dragend', resetLayerDrag)
    row.addEventListener('dragover', event => {
      if (draggedLayerIndex === undefined || draggedLayerIndex === index || !event.dataTransfer) return
      event.preventDefault()
      event.dataTransfer.dropEffect = 'move'
      clearLayerDrop()
      dropRow = row
      row.dataset.drop = index > draggedLayerIndex ? 'above' : 'below'
    })
    row.addEventListener('dragleave', event => {
      if (dropRow === row && !(event.relatedTarget instanceof Node && row.contains(event.relatedTarget))) clearLayerDrop()
    })
    row.addEventListener('drop', event => {
      if (draggedLayerIndex === undefined || draggedLayerIndex === index) return
      event.preventDefault()
      const dragged = layers[draggedLayerIndex]!
      resetLayerDrag()
      void moveSessionLayer(dragged.id, index)
    })
    const actions = document.createElement('div')
    actions.className = 'layer-row-actions'
    for (const [direction, delta, icon, caption] of [
      ['up', 1, 'chevronUp', '上移'],
      ['down', -1, 'chevronDown', '下移'],
    ] as const) {
      const destination = index + delta
      const orderButton = layerAction({
        icon, className: 'layer-row-action layer-order', title: caption + ' ' + layer.name,
        data: { direction }, disabled: destination < 0 || destination >= layers.length,
      })
      orderButton.addEventListener('click', () => void moveSessionLayer(layer.id, destination, direction))
      actions.append(orderButton)
    }
    const label = document.createElement('label')
    label.className = 'layer-label'
    const checkbox = document.createElement('input')
    checkbox.type = 'checkbox'
    checkbox.checked = layer.visible
    checkbox.addEventListener('change', () => {
      void execute('set_layer_visibility', { id: layer.id, visible: checkbox.checked }).catch(reportFailure).finally(renderLayers)
    })
    const name = document.createElement('span')
    name.className = 'layer-name'
    name.textContent = layer.name
    name.title = layer.name
    const remove = layerAction({ icon: 'trash', className: 'layer-row-action layer-remove', title: '移除图层 ' + layer.name })
    remove.addEventListener('click', () => {
      void execute('remove_layer', { id: layer.id }).catch(reportFailure).finally(renderLayers)
    })
    label.append(checkbox, layerIcon(), name)
    row.append(grip,label)
    if(layer.type==='remote-vector'){
      const state = layer.viewport?.state
      if (state === 'error' || state === 'partial' || state === 'loading') {
        row.classList.add('viewport-row')
        const note = document.createElement('span')
        note.className = 'layer-viewport-status'
        note.setAttribute('role', 'status')
        note.textContent = state === 'partial' ? '仅加载部分要素。请放大地图以缩小查询范围。' : viewportLabel(layer.viewport)
        row.append(note)
      }
      if (state === 'error') {
        const retry = layerAction({ icon: 'refresh', className: 'layer-row-action', title: '重试加载 ' + layer.name })
        retry.onclick = () => adapter.refreshViewport(layer.id)
        actions.append(retry)
      }
    } else if (layer.type !== 'raster') {
      const table = layerAction({ icon: 'file', className: 'layer-row-action', title: '属性表 ' + layer.name })
      table.setAttribute('aria-haspopup', 'dialog')
      table.onclick = () => workflow.open(layer.id)
      const download = layerAction({
        icon: 'download', className: 'layer-row-action', title: '导出 ' + layer.name + ' 为 GeoJSON',
      })
      download.addEventListener('click', () => {
        try {
          downloadFeatures(adapter.exportLayer(layer.id), layer.name)
        } catch (error) {
          showToast(error instanceof Error ? error.message : '图层导出失败')
        }
      })
      actions.append(table, download)
    }
    const style = layerAction({ icon: 'settings', className: 'layer-row-action layer-style-action', title: '样式 ' + layer.name })
    style.setAttribute('aria-haspopup', 'dialog')
    style.onclick = () => openSessionLayerStyle(layer.id)
    actions.append(style, remove)
    row.append(actions)
    return row
  }).reverse())
  applyLayerFilter()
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
  session.attach({
    send: packet => {
      if (connection !== socket || connection.readyState !== OPEN_SOCKET_STATE) throw new Error('连接已断开')
      connection.send(JSON.stringify(packet))
    },close: () => connection.close(4000,'Session resync required'),
  })

  connection.addEventListener('open', () => {
    unsuccessfulConnects = 0
    reconnectDelay = 500
    connection.send(JSON.stringify({
      type: 'ready',
      sessionId,
      engine: 'openlayers',
      protocolVersion: 1,
      persistence: true,
      mutationResult: true,
    }))
    setConnection(false, '同步中')
  })

  connection.addEventListener('message', async message => {
    if (connection !== socket) return
    let payload: Record<string, unknown>
    try {
      payload = JSON.parse(String(message.data)) as Record<string, unknown>
    } catch {
      showToast('收到无法识别的 Runtime 消息')
      return
    }
    try {
      if (session.receive(payload)) {
        if (payload.type === 'session_sync') {
          setConnection(true,'已连接')
          // Older Runtimes close the socket on unknown messages.
          if(payload.defaultLayers===true)defaultTree.start()
        }
        return
      }
      if (defaultTree.receive(payload)) return
    } catch (error) {
      reportFailure(error)
      connection.close(4000, 'Invalid session state')
      return
    }
    if (payload.type !== 'command' || typeof payload.id !== 'string'
      || typeof payload.action !== 'string' || !isMapToolName(payload.action)) return

    try {
      const includeCommandResult = payload.commitResult === true && session.durable && mapToolWrites[payload.action]
      const data = await execute(payload.action, (payload.params ?? {}) as Record<string, unknown>, payload.id, includeCommandResult)
      if (!includeCommandResult && connection.readyState === OPEN_SOCKET_STATE) {
        connection.send(JSON.stringify({ type: 'result', id: payload.id, result: { success: true, data } }))
      }
      if(mapToolWrites[payload.action]) workflow.dataChanged()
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
    session.disconnect()
    defaultTree.disconnect()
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
const geometryNotice=$('geometry-error')
geometryInput.addEventListener('input',()=>{geometryNotice.textContent='';delete geometryNotice.dataset.valid})
$('geometry-validate').addEventListener('click',async()=>{
  const draft=geometryInput.value
  try {
    const result=await execute('validate_feature_topology',{geometry:JSON.parse(draft)}) as {valid:boolean;issues:Parameters<typeof topologyIssue>[0][]}
    if(draft!==geometryInput.value||!editor.open)return
    geometryNotice.dataset.valid=String(result.valid)
    geometryNotice.textContent=result.valid?'拓扑检查通过':result.issues.slice(0,4).map(topologyIssue).join('；')
  } catch(error){delete geometryNotice.dataset.valid;geometryNotice.textContent=error instanceof SyntaxError?'GeoJSON 格式有误。':String(error)}
})
$('geometry-cancel').addEventListener('click', () => editor.close())
reload.addEventListener('click', () => { if (editing) void openGeometryEditor(editing) })
$('geometry-form').addEventListener('submit', async event => {
  event.preventDefault()
  if (!editing) return
  const {layerId,featureId,revision} = editing
  delete geometryNotice.dataset.valid
  try {
    await execute('replace_feature_geometry',{layerId,featureId,expectedRevision:revision,
      geometry:JSON.parse(geometryInput.value),allowDimensionLoss:dimensions.checked})
    editor.close()
    showToast('已保存要素几何')
  } catch (error) {
    const message = error instanceof Error ? error.message : '保存失败'
    const stale = message.startsWith('Geometry changed')
    reload.hidden = !stale
    $('geometry-error').textContent = stale ? '几何已被修改。请读取最新版本后再编辑。'
      : error instanceof SyntaxError ? 'GeoJSON 格式有误，请检查括号和逗号。'
      : message.startsWith('Dropping Z/M') ? '坐标缺少原有 Z / M 值；请补全，或明确允许移除维度。' : editingMessage(error)
  }
})

function resetView(): void {
  void execute('set_view', { longitude: 114.0579, latitude: 22.5431, zoom: 10, durationMs: 350 }).catch(reportFailure)
  chrome.setMode('none')
  adapter.setInteractionMode('none')
}

$('zoom-in').addEventListener('click', () => {
  adapter.zoomBy(1)
})
$('zoom-out').addEventListener('click', () => {
  adapter.zoomBy(-1)
})
$('reset-view').addEventListener('click', resetView)
$('refresh-layers').addEventListener('click', () => void renderLayers())

void renderLayers()
void refreshCatalog().catch(reportFailure).finally(connect)

window.addEventListener('beforeunload', () => {
  sourceCheck?.abort()
  defaultTree.disconnect()
  if (reconnectTimer) window.clearTimeout(reconnectTimer)
  if(layerFrame)cancelAnimationFrame(layerFrame)
  adapter.dispose()
  socket?.close(1000, 'Viewer closed')
})

