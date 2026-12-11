import type {MapLayerSummary,MapToolName} from '@openlayers-mcp/contracts'
import type {OpenLayersMapAdapter} from '@openlayers-mcp/openlayers-adapter'
import './business-layer-panel.css'

// Fetch exactly one deployment-owned document, never a URL supplied via a query, MCP command or snapshot.
export async function loadBusinessLayerCatalog():Promise<unknown> {
  const response=await fetch('/business-layers.json',{cache:'no-store',credentials:'omit',redirect:'error',
    referrerPolicy:'no-referrer',signal:AbortSignal.timeout(5000)})
  if(response.status===404)return []
  if(!response.ok)throw new Error('业务图源目录读取失败：HTTP '+response.status)
  const limit=384*1024
  const reader=response.body?.getReader()
  if(!reader)throw new Error('业务图源目录为空')
  const decoder=new TextDecoder()
  let total=0,body=''
  try{
    for(;;){
      const {value,done}=await reader.read();if(done)break
      total+=value.byteLength
      if(total>limit){await reader.cancel();throw new Error('业务图源目录超过 384 KiB')}
      body+=decoder.decode(value,{stream:true})
    }
    try{return JSON.parse(body+decoder.decode())}catch{throw new Error('业务图源目录不是有效 JSON')}
  }finally{reader.releaseLock()}
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (text !== undefined) node.textContent = text
  return node
}

function labelled(name: string, control: HTMLElement) {
  const label = el('label')
  label.append(el('span', name), control)
  return label
}

function button(label: string, primary = false) {
  const control = el('button', label)
  control.type = 'button'
  control.className = primary ? 'ui-btn ui-btn-primary' : 'ui-btn ui-btn-secondary'
  return control
}

function actions(...buttons: HTMLButtonElement[]) {
  const row = el('div')
  row.className = 'layer-dialog-actions'
  row.append(...buttons)
  return row
}

function operationStatus() {
  const message = el('p')
  message.className = 'layer-operation-status'
  message.setAttribute('role', 'status')
  return {
    message,
    show(text: string, error = false) {
      message.textContent = text
      message.classList.toggle('is-error', error)
    },
    fail(error: unknown) {
      this.show(error instanceof Error ? error.message : '操作失败', true)
    },
  }
}

type Execute = (action: MapToolName, params: Record<string, unknown>) => Promise<unknown>
type CatalogItem = {id: string; name: string; kind: string}
type StyleLayer = Pick<MapLayerSummary, 'name' | 'opacity' | 'fieldStyle'> & {
  type: MapLayerSummary['type'] | 'default'
  notice?: string
}
type SourceOptions = {
  mode: 'source'
  execute: Execute
  preview: OpenLayersMapAdapter['previewBusinessSource']
  reload: () => Promise<void>
  catalogIssue: () => string
}
export type LayerStyleOptions = {
  mode: 'style'
  read: () => StyleLayer | Promise<StyleLayer>
  setOpacity: (opacity: number) => void | Promise<unknown>
  setFieldStyle?: (style: unknown) => Promise<unknown>
  resetAppearance?: () => void
}

export function mountBusinessLayerPanel(host: HTMLElement, opts: SourceOptions): ReturnType<typeof mountSources>
export function mountBusinessLayerPanel(host: HTMLElement, opts: LayerStyleOptions): void
export function mountBusinessLayerPanel(host: HTMLElement, opts: SourceOptions | LayerStyleOptions) {
  if (opts.mode === 'source') return mountSources(host, opts)
  mountStyle(host, opts)
}

function mountSources(host: HTMLElement, opts: SourceOptions) {
  const sources = el('select')
  sources.dataset.role = 'approved-source'
  const sourceField = labelled('图源', sources)
  const test = button('检测并预览')
  test.dataset.action = 'preview-source'
  const add = button('添加图层', true)
  const reload = button('刷新图源')
  const previewOut = el('div')
  previewOut.className = 'source-preview'
  previewOut.setAttribute('role', 'status')
  const status = operationStatus()
  const sourceActions = actions(reload, test, add)
  let previewURL: string | undefined
  let previewJob: AbortController | undefined
  let busy = false

  function syncControls() {
    sourceField.hidden = !sources.options.length
    sources.disabled = reload.disabled = busy
    test.hidden = add.hidden = sourceField.hidden
    add.disabled = busy || !sources.value
    test.disabled = busy || !sources.value || Boolean(previewJob)
  }

  function clearPreview() {
    previewJob?.abort()
    previewJob = undefined
    if (previewURL) URL.revokeObjectURL(previewURL)
    previewURL = undefined
    previewOut.replaceChildren()
    syncControls()
  }

  async function refresh(reloadCatalog = false) {
    if (busy) return
    busy = true
    clearPreview()
    const previous = sources.value
    status.show(reloadCatalog ? '正在刷新图源…' : '正在读取图源…')
    try {
      if (reloadCatalog) await opts.reload()
      const catalog = await opts.execute('list_business_sources', {}) as CatalogItem[]
      sources.replaceChildren(...catalog.map(source => new Option(
        source.name + ' · ' + source.kind.toUpperCase(), source.id,
      )))
      if (catalog.some(source => source.id === previous)) sources.value = previous
      const issue = opts.catalogIssue()
      status.show(issue || (catalog.length ? (reloadCatalog ? '图源已刷新' : '') : '暂无已配置图源'), Boolean(issue))
    } catch (error) {
      sources.replaceChildren()
      status.fail(error)
    } finally {
      busy = false
      syncControls()
    }
  }

  sources.addEventListener('change', () => {
    clearPreview()
    status.show('')
  })
  reload.addEventListener('click', () => { void refresh(true) })
  add.addEventListener('click', async () => {
    if (busy || !sources.value) return
    busy = true
    syncControls()
    status.show('正在添加图层…')
    try {
      await opts.execute('add_business_layer', { sourceId: sources.value })
      status.show('已添加图层')
    } catch (error) {
      status.fail(error)
    } finally {
      busy = false
      syncControls()
    }
  })
  test.addEventListener('click', async () => {
    if (busy || !sources.value) return
    clearPreview()
    const job = new AbortController()
    previewJob = job
    syncControls()
    previewOut.textContent = '正在检测…'
    try {
      const result = await opts.preview(sources.value, job.signal)
      if (previewJob !== job) return
      previewOut.replaceChildren()
      if (result.kind === 'image') {
        const image = el('img')
        image.alt = '当前地图中心的样例瓦片'
        previewURL = URL.createObjectURL(result.blob)
        image.src = previewURL
        previewOut.append(el('span', '影像样例 · ' + result.width + ' × ' + result.height), image)
      } else {
        previewOut.append(el('span', '当前视窗 · ' + result.count + ' 条样本' + (result.partial ? '（部分结果）' : '')))
        for (const row of result.rows) {
          previewOut.append(el('span', String(row.id) + ' · ' + row.geometry + (row.fields.length ? ' · ' + row.fields.join('，') : '')))
        }
      }
    } catch (error) {
      if (previewJob === job) previewOut.textContent = error instanceof Error ? error.message : '预览失败'
    } finally {
      if (previewJob === job) {
        previewJob = undefined
        syncControls()
      }
    }
  })
  host.classList.add('business-layer-panel')
  host.replaceChildren(sourceField, sourceActions, status.message, previewOut)
  syncControls()
  return { refresh, clearPreview }
}

function mountStyle(host: HTMLElement, opts: LayerStyleOptions) {
  const name = el('p')
  name.className = 'style-layer-name'
  const notice = el('p')
  notice.className = 'layer-operation-status'
  const opacity = el('input')
  opacity.type = 'number'
  opacity.min = '0'
  opacity.max = '1'
  opacity.step = 'any'
  const applyOpacity = button('应用不透明度', true)
  const resetAppearance = button('恢复默认值')
  resetAppearance.hidden = !opts.resetAppearance
  const opacityRow = el('div')
  opacityRow.className = 'layer-opacity-row'
  opacityRow.append(labelled('不透明度（0–1）', opacity), actions(resetAppearance, applyOpacity))

  const thematic = el('details')
  thematic.className = 'layer-thematic'
  thematic.hidden = true
  const field = el('input')
  field.placeholder = '例如：用地性质'
  field.maxLength = 128
  const colors = el('textarea')
  colors.rows = 4
  colors.spellcheck = false
  colors.placeholder = '[{"value":"住宅","color":"#2563eb"}]'
  const fallback = el('input')
  fallback.type = 'color'
  const applyThematic = button('应用分类样式', true)
  const resetThematic = button('还原默认样式')
  const fields = el('div')
  fields.className = 'business-layer-panel'
  fields.append(labelled('属性名（区分大小写）', field), labelled('分类颜色（JSON 数组）', colors),
    labelled('其他值 / 缺失值颜色', fallback), actions(resetThematic, applyThematic))
  thematic.append(el('summary', '按属性分类着色'), fields)

  const status = operationStatus()
  const controls = el('fieldset')
  controls.className = 'business-layer-panel'
  controls.disabled = true
  controls.hidden = true
  controls.append(opacityRow, thematic)
  host.classList.add('business-layer-panel')
  host.replaceChildren(name, notice, controls, status.message)

  function showThematic(style: StyleLayer['fieldStyle']) {
    field.value = style?.field ?? ''
    colors.value = style ? JSON.stringify(style.categories, null, 2) : ''
    fallback.value = style?.fallback ?? '#737373'
  }

  async function run(pending: string, task: () => Promise<void>) {
    if (controls.disabled) return
    controls.disabled = true
    status.show(pending)
    try {
      await task()
    } catch (error) {
      status.fail(error)
    } finally {
      controls.disabled = false
    }
  }

  applyOpacity.addEventListener('click', () => {
    void run('正在更新不透明度…', async () => {
      if (!opacity.value || !opacity.validity.valid) throw new Error('不透明度应在 0 到 1 之间')
      await opts.setOpacity(Number(opacity.value))
      status.show('已更新图层不透明度')
    })
  })
  resetAppearance.addEventListener('click', () => {
    void run('正在恢复默认值…', async () => {
      opts.resetAppearance?.()
      opacity.value = String((await opts.read()).opacity ?? 1)
      status.show('已恢复默认值')
    })
  })
  applyThematic.addEventListener('click', () => {
    void run('正在更新分类样式…', async () => {
      if (!field.value || !colors.value.trim()) throw new Error('请填写属性名和分类颜色')
      let categories: unknown
      try {
        categories = JSON.parse(colors.value)
      } catch {
        throw new Error('分类颜色必须是有效的 JSON 数组')
      }
      if (!Array.isArray(categories)) throw new Error('分类颜色必须是有效的 JSON 数组')
      await opts.setFieldStyle?.({ field: field.value, categories, fallback: fallback.value })
      status.show('已应用分类样式')
    })
  })
  resetThematic.addEventListener('click', () => {
    void run('正在还原分类样式…', async () => {
      await opts.setFieldStyle?.(null)
      showThematic(undefined)
      status.show('已还原默认样式')
    })
  })

  status.show('正在读取图层…')
  void Promise.resolve().then(opts.read).then(layer => {
    name.textContent = layer.name
    notice.textContent = layer.notice ?? ''
    opacity.value = String(layer.opacity ?? 1)
    thematic.hidden = !opts.setFieldStyle || layer.type === 'raster'
    if (!thematic.hidden) showThematic(layer.fieldStyle)
    controls.hidden = controls.disabled = false
    status.show('')
  }).catch(error => status.fail(error))
}
