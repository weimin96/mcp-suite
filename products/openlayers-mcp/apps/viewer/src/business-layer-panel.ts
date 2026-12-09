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

function el<K extends keyof HTMLElementTagNameMap>(tag:K,text?:string):HTMLElementTagNameMap[K]{
  const node=document.createElement(tag)
  if(text!==undefined)node.textContent=text
  return node
}
function labelled(name:string,control:HTMLElement){
  const label=el('label');label.append(el('span',name),control);return label
}
type CatalogItem={id:string,name:string,kind:string}

export function mountBusinessLayerPanel(host:HTMLElement,opts:{
  execute:(action:MapToolName,params:Record<string,unknown>)=>Promise<unknown>
  preview:OpenLayersMapAdapter['previewBusinessSource']
  reload:()=>Promise<void>
  catalogIssue:()=>string
  changed?:()=>void|Promise<void>
}){
  const panel=el('details');panel.className='business-layer-panel'
  const title=el('summary','业务图源与图层样式')
  const body=el('div'),status=el('p')
  status.setAttribute('aria-live','polite')
  const sources=el('select'),targets=el('select')
  sources.dataset.role='approved-source'
  const previewOut=el('div');previewOut.className='source-preview';previewOut.setAttribute('aria-live','polite')
  let previewURL:string|undefined,job:AbortController|undefined
  function clearPreview(){job?.abort();job=undefined;if(previewURL)URL.revokeObjectURL(previewURL);previewURL=undefined;previewOut.replaceChildren()}
  const test=el('button','检测并预览');test.type='button';test.dataset.action='preview-source'
  test.disabled=true
  test.addEventListener('click',async()=>{
    clearPreview();const current=new AbortController();job=current
    previewOut.textContent='正在检测…'
    try{
      const r=await opts.preview(sources.value,current.signal)
      if(job!==current)return
      previewOut.replaceChildren()
      if(r.kind==='image'){
        const image=el('img');image.alt='当前地图中心的样例瓦片';previewURL=URL.createObjectURL(r.blob);image.src=previewURL
        previewOut.append(el('span','影像总览 · '+r.width+' × '+r.height),image)
      }else{
        previewOut.append(el('span','当前视窗 · '+r.count+' 条样本'+(r.partial?'（部分结果）':'')))
        for(const row of r.rows)previewOut.append(el('span',String(row.id)+' · '+row.geometry+(row.fields.length?' · '+row.fields.join('，'):'')))
      }
    }catch(e){if(job===current)previewOut.textContent=e instanceof Error?e.message:'预览失败'}
  })
  sources.addEventListener('change',clearPreview)
  const opacity=el('input');opacity.type='number';opacity.min='0';opacity.max='1';opacity.step='any'
  const field=el('input');field.placeholder='例如：用地性质';field.maxLength=128
  const colors=el('textarea');colors.rows=3
  colors.placeholder='[{"value":"住宅","color":"#2563eb"}]'
  const fallback=el('input');fallback.type='color';fallback.value='#737373'
  let rows:MapLayerSummary[]=[],catalog:CatalogItem[]=[]
  function button(label:string,job:()=>void|Promise<void>){
    const b=el('button',label);b.type='button'
    b.addEventListener('click',()=>{
      if(body.inert)return
      body.inert=true
      Promise.resolve().then(job).catch(e=>{status.textContent=e instanceof Error?e.message:'操作失败'})
        .finally(()=>{body.inert=false})
    })
    return b
  }
  function displayed(){
    const current=rows.find(l=>l.id===targets.value), style=current?.fieldStyle
    opacity.value=String(current?.opacity??1)
    field.value=style?.field??''
    colors.value=style?JSON.stringify(style.categories):''
    fallback.value=style?.fallback??'#737373'
    thematic.hidden=current?.type==='raster'||!current
    controls.hidden=!current
    const i=rows.indexOf(current!)
    up.disabled=i<0||i>=rows.length-1;down.disabled=i<1
    if(current?.type==='raster'&&!catalog.some(c=>c.id===current.sourceId))status.textContent='此图源不在本机目录：保留了图层引用，暂不加载影像。'
  }
  async function refresh(){
    const keep=targets.value,source=sources.value
    catalog=await opts.execute('list_business_sources',{}) as CatalogItem[]
    rows=await opts.execute('list_layers',{}) as MapLayerSummary[]
    sources.replaceChildren(...catalog.map(c=>new Option(c.name+' · '+(c.kind==='wfs'?'视窗属性':'影像总览')+' / '+c.kind.toUpperCase(),c.id)))
    if(catalog.some(c=>c.id===source))sources.value=source
    targets.replaceChildren(...rows.map((l,i)=>new Option((i+1)+'. '+l.name+(l.type==='raster'?'（影像）':l.type==='remote-vector'?'（WFS，视窗只读）':''),l.id)))
    if(rows.some(l=>l.id===keep))targets.value=keep
    add.disabled=!catalog.length
    test.disabled=!catalog.length
    catalogHelp.textContent=opts.catalogIssue()||'尚未配置业务图源。请在 Viewer 的 business-layers.json 中登记 XYZ、WMS、WMTS 或 WFS 2.0。'
    catalogHelp.hidden=Boolean(catalog.length)&&!opts.catalogIssue()
    displayed()
  }
  async function write(action:MapToolName,params:Record<string,unknown>,success:string){
    const result=await opts.execute(action,params)
    await opts.changed?.()
    await refresh()
    if(action==='add_business_layer'){
      targets.value=(result as {layerId:string}).layerId;displayed()
    }
    status.textContent=success
  }
  const add=button('添加图源',async()=>{
    await write('add_business_layer',{sourceId:sources.value},'已添加业务图层')
  })
  add.disabled=true
  const catalogHelp=el('small','尚未配置业务图源。请在 Viewer 的 business-layers.json 中登记 XYZ、WMS、WMTS 或 WFS 2.0。')
  async function move(delta:number){
    // Other clients may have updated the stack while the panel was open.
    const latest=await opts.execute('list_layers',{}) as MapLayerSummary[]
    const index=latest.findIndex(l=>l.id===targets.value)
    if(index<0)throw new Error('图层已移除，请刷新')
    await write('move_layer',{id:targets.value,index:index+delta},'已更新叠放顺序')
  }
  const up=button('上移一层',()=>move(1)),down=button('下移一层',()=>move(-1))
  const controls=el('div'),thematic=el('details'),row=el('div')
  row.append(up,down)
  controls.append(row,labelled('不透明度（0–1）',opacity),button('应用不透明度',async()=>{
    if(opacity.value===''||!opacity.validity.valid)throw new Error('不透明度应在 0 到 1 之间')
    await write('set_layer_opacity',{id:targets.value,opacity:Number(opacity.value)},'已更新图层不透明度')
  }))
  thematic.append(el('summary','按属性分类着色'),labelled('属性名（区分大小写）',field),labelled('分类颜色（JSON，区分文本和数字）',colors),
    labelled('其他值 / 缺失值颜色',fallback),button('应用分类样式',async()=>{
      if(!field.value||!colors.value.trim())throw new Error('请填写属性名和分类颜色')
      let categories:unknown
      try{categories=JSON.parse(colors.value)}catch{throw new Error('分类颜色必须是有效的 JSON 数组')}
      await write('set_layer_field_style',{id:targets.value,fieldStyle:{field:field.value,categories,fallback:fallback.value}},'已应用分类样式')
    }),button('还原默认样式',()=>write('set_layer_field_style',{id:targets.value,fieldStyle:null},'已还原默认样式')))
  targets.addEventListener('change',displayed)
  body.append(labelled('已批准的图源',sources),test,previewOut,add,catalogHelp,labelled('图层（从底到顶）',targets),controls,thematic,
    button('刷新图源与图层',async()=>{clearPreview();try{await opts.reload();status.textContent='目录已校验'}finally{await refresh()}}),status)
  panel.append(title,body);host.replaceChildren(panel)
  panel.addEventListener('toggle',()=>{if(panel.open)void refresh().catch(e=>{status.textContent=e instanceof Error?e.message:'图层读取失败'});else clearPreview()})
  return {panel,clearPreview}
}
