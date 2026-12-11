import 'ol/ol.css'
import './share.css'
import { OpenLayersMapAdapter } from '@openlayers-mcp/openlayers-adapter'
import { isShareToken } from '@mcp-suite/share-contracts'
import type { MapSessionSnapshot } from '@openlayers-mcp/contracts'

type ShareLayer = MapSessionSnapshot['layers'][number]
type UnsupportedLayer = {id: string; name: string; type: string}
type SharePayload = {
  title: string
  workId: string
  revision: number
  capabilities: string[]
  snapshot: MapSessionSnapshot
  unsupportedLayers: UnsupportedLayer[]
}

const $ = <T extends HTMLElement>(id: string): T => {
  const element = document.getElementById(id)
  if (!element) throw new Error(`Missing share element: #${id}`)
  return element as T
}

const status = $('share-status')
const title = $('share-title')
const meta = $('share-meta')
const note = $('share-note')
const layersToggle = $<HTMLButtonElement>('share-layers-toggle')
const layersPanel = $('share-layers')
const layerList = $('share-layer-list')

function fail(message: string): void {
  status.textContent = message
  status.classList.add('error')
  status.hidden = false
}
function closeLayers(): void {
  layersPanel.hidden = true
  layersToggle.setAttribute('aria-expanded', 'false')
}
layersToggle.addEventListener('click', () => {
  const open = layersPanel.hidden
  layersPanel.hidden = !open
  layersToggle.setAttribute('aria-expanded', String(open))
})

const supportTypes = new Set<ShareLayer['type']>(['marker', 'line', 'polygon', 'geojson', 'drawing'])
const token = (() => {
  const hash = location.hash.replace(/^#/, '')
  const fromParams = new URLSearchParams(hash).get('token')
  return fromParams ?? hash
})()

if (!isShareToken(token)) {
  fail('分享链接无效或已撤销')
} else {
  void loadShare()
}

async function loadShare(): Promise<void> {
  let payload: SharePayload
  try {
    const response = await fetch('/api/share/session', {
      method: 'POST',
      headers: {'content-type': 'application/json', accept: 'application/json'},
      body: JSON.stringify({token}),
    })
    if (!response.ok) throw new Error('unavailable')
    payload = await response.json() as SharePayload
  } catch {
    fail('分享链接无效或已撤销')
    return
  }

  const adapter = new OpenLayersMapAdapter({target: $('share-map')})
  const allLayers = payload.snapshot.layers
  const readableLayers = allLayers.filter(layer => supportTypes.has(layer.type))
  const scene: MapSessionSnapshot = {
    version: 1,
    view: payload.snapshot.view,
    layers: readableLayers,
  }

  function renderLayers(): void {
    if (readableLayers.length === 0) {
      layerList.innerHTML = '<div class="share-layer-empty">此分享没有可显示的矢量图层</div>'
      return
    }
    layerList.replaceChildren(...readableLayers.map(layer => {
      const row = document.createElement('label')
      row.className = 'share-layer-row'
      const checkbox = document.createElement('input')
      checkbox.type = 'checkbox'
      checkbox.checked = layer.visible
      checkbox.addEventListener('change', async () => {
        const visible = checkbox.checked
        try {
          await adapter.execute('set_layer_visibility', {id: layer.id, visible})
        } catch {
          checkbox.checked = !visible
        }
      })
      const name = document.createElement('span')
      name.textContent = layer.name
      const count = document.createElement('span')
      count.className = 'share-layer-count'
      count.textContent = String(layer.data.features.length)
      row.append(checkbox, name, count)
      return row
    }))
  }

  function resetView(): void {
    adapter.restore(scene)
    renderLayers()
  }

  try {
    adapter.restore(scene)
  } catch {
    adapter.dispose()
    fail('分享内容无法显示')
    return
  }

  title.textContent = payload.title
  meta.textContent = `第 ${payload.revision} 版 · 只读`
  meta.hidden = false
  document.title = `${payload.title} · 只读分享`

  if (payload.unsupportedLayers.length > 0) {
    const names = payload.unsupportedLayers.slice(0, 5).map(layer => layer.name).join('、')
    const more = payload.unsupportedLayers.length > 5 ? ` 等 ${payload.unsupportedLayers.length} 个` : ''
    note.textContent = `未显示外部或栅格图层：${names}${more}`
    note.hidden = false
  }

  renderLayers()
  status.hidden = true
  $('share-reset').addEventListener('click', resetView)
  window.addEventListener('pagehide', () => adapter.dispose())
}
