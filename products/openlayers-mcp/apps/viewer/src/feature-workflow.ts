import type {MapLayerSummary, MapToolName} from '@openlayers-mcp/contracts'
import {mountBatchAttributes} from './batch-attributes.js'
import {editingMessage} from './topology-message.js'

type Id=string|number
type Row={featureId:Id;revision:string;properties:Record<string,unknown>|null;geometryType:string|null}
type Page={total:number;offset:number;nextOffset:number|null;rows:Row[]}
const $=<T extends HTMLElement>(id:string)=>document.getElementById(id) as T
const errorText=(e:unknown)=>e instanceof Error?e.message:String(e)
const cell=(tag:'td'|'th',v:string)=>{const el=document.createElement(tag);el.textContent=v;return el}
function button(text:string,click:()=>void) {const b=document.createElement('button');b.type='button';b.textContent=text;b.onclick=click;return b}
export function downloadFeatures(value:unknown,name:string) {
  const blob=new Blob([JSON.stringify(value)],{type:'application/geo+json'})
  const a=document.createElement('a')
  a.href=URL.createObjectURL(blob)
  a.download=(name.replace(/[^\p{L}\p{N} _.-]/gu,'_').replace(/^[. ]+|[. ]+$/g,'').slice(0,100)||'layer')+'.geojson'
  try {a.click()} finally {window.setTimeout(()=>URL.revokeObjectURL(a.href),1000)}
}
export function mountFeatureWorkflow(opts:{
  execute:(action:MapToolName,params:Record<string,unknown>)=>Promise<unknown>
  durable:()=>boolean;revisions:(layerId:string,ids:Id[])=>{featureId:Id;expectedRevision:string}[]
  reviewRevision?:()=>number|undefined;draftReview?:(base:number,p:Record<string,unknown>)=>void
  exportSelection:(layer:string,ids:Id[])=>unknown; afterEdit:()=>Promise<void>; notify:(msg:string)=>void;startBox:()=>void
}) {
  const dlg=$<HTMLDialogElement>('feature-table'), input=$<HTMLInputElement>('feature-file')
  const layerSelect=$<HTMLSelectElement>('feature-layer'), errors=$('feature-error')
  const record=$<HTMLFormElement>('feature-record'), json=$<HTMLTextAreaElement>('feature-edit-json')
  let available:MapLayerSummary[]=[],layerId='',filter:Record<string,unknown>|undefined,bbox:number[]|undefined
  let offset=0,previous:number[]=[],page:Page|undefined,epoch=0,chosen=new Set<Id>(),edit:{id:Id;revision:string;action:'update'|'delete'}|'insert'|undefined
  let lastClicked:{layerId:string;ids:Set<Id>}|undefined
  const setError=(e:unknown)=>{errors.textContent=editingMessage(e)}
  const guard=(fn:()=>Promise<void>)=>{void fn().catch(setError)}
  const batch=mountBatchAttributes({...opts,selected:()=>({layerId,ids:[...chosen]}),afterEdit:async()=>{await opts.afterEdit();await load()},setError})
  const selectionCount=()=>{batch.selectionCount(chosen.size);const b=$<HTMLButtonElement>('feature-selected-export');b.disabled=!chosen.size;b.textContent='导出所选（'+chosen.size+'）'}
  function closeEditor(){batch.close();record.hidden=true;edit=undefined;delete dlg.dataset.editing}
  function reset(preserveBbox=false){epoch++;page=undefined;offset=0;previous=[];chosen=new Set();filter=undefined;if(!preserveBbox)bbox=undefined
    $<HTMLFormElement>('feature-filter').reset();errors.textContent='';closeEditor();selectionCount()}
  function populateLayerList(){layerSelect.replaceChildren(...available.map(l=>new Option(l.name,l.id)));layerSelect.value=layerId}
  async function load() {
    const gen=++epoch
    const result=await opts.execute('query_features',{layerId,...(filter?{filter}:{}),...(bbox?{bbox}:{}),offset,limit:25}) as Page
    if(gen!==epoch||!dlg.open)return
    page=result;errors.textContent=''
    $('feature-clear-box').hidden=!bbox
    const fields=[...new Set(result.rows.flatMap(r=>Object.keys(r.properties??{})))].slice(0,8)
    const heading=document.createElement('tr')
    heading.replaceChildren(...['选择','ID','几何',...fields,'操作'].map(v=>cell('th',v)))
    $('feature-head').replaceChildren(heading)
    $('feature-rows').replaceChildren(...result.rows.map(r=>{
      const tr=document.createElement('tr'), sel=document.createElement('input'), slot=cell('td','')
      sel.type='checkbox';sel.checked=chosen.has(r.featureId);sel.setAttribute('aria-label','选择 '+JSON.stringify(r.featureId))
      sel.onchange=()=>{if(sel.checked)chosen.add(r.featureId);else chosen.delete(r.featureId);selectionCount()}
      slot.append(sel)
      const actions=cell('td','')
      function start(action:'update'|'delete') {
        edit={action,id:r.featureId,revision:r.revision};dlg.dataset.editing='true';record.hidden=false;errors.textContent=''
        json.hidden=action==='delete';json.value=JSON.stringify(r.properties,null,2)
        $('feature-edit-label').textContent=action==='delete'?'删除要素 '+JSON.stringify(r.featureId)+'？':'替换 '+JSON.stringify(r.featureId)+' 的全部属性（JSON）'
        $('feature-record-save').textContent=action==='delete'?'确认删除':'保存属性'
        dlg.scrollTop=0
        if(action==='update')json.focus();else $('feature-record-save').focus()
      }
      actions.append(button('编辑属性',()=>start('update')),button('删除',()=>start('delete')))
      tr.append(slot,cell('td',JSON.stringify(r.featureId)),cell('td',r.geometryType??'—'),...fields.map(k=>{
        const v=r.properties && Object.hasOwn(r.properties,k)?r.properties[k]:undefined
        const text=v===undefined?'—':typeof v==='string'?v:JSON.stringify(v)
        return cell('td',text.length>120?text.slice(0,120)+'…':text)
      }),actions);return tr
    }))
    $('feature-page').textContent=result.total?(result.rows.length?(offset+1)+'–'+(offset+result.rows.length)+' / '+result.total:'本页无结果 / '+result.total):'没有匹配的要素'
    $<HTMLButtonElement>('feature-prev').disabled=previous.length===0
    $<HTMLButtonElement>('feature-next').disabled=result.nextOffset===null
    selectionCount()
  }
  function open(id:string,box?:number[]){const replay=lastClicked?.layerId===id?lastClicked.ids:undefined
    layerId=id;reset();bbox=box;if(replay)chosen=new Set(replay);populateLayerList()
    if(!dlg.open)dlg.showModal();guard(load)}
  function refreshLayers(l:MapLayerSummary[]){available=l.filter(x=>x.type!=='raster'&&x.type!=='remote-vector');if(dlg.open){
    if(!available.some(x=>x.id===layerId)){dlg.close();reset();return}populateLayerList()
  }}
  $('feature-close').onclick=()=>dlg.close()
  dlg.onclose=()=>{++epoch;closeEditor()}
  layerSelect.onchange=()=>{layerId=layerSelect.value;reset(true);guard(load)}
  $('feature-box').onclick=()=>{dlg.close();opts.startBox()}
  $('feature-clear-box').onclick=()=>{bbox=undefined;offset=0;previous=[];guard(load)}
  $('feature-prev').onclick=()=>{if(previous.length){offset=previous.pop()!;guard(load)}}
  $('feature-next').onclick=()=>{if(page?.nextOffset!=null){previous.push(offset);offset=page.nextOffset;guard(load)}}
  $('feature-select-page').onclick=()=>{page?.rows.forEach(r=>chosen.add(r.featureId));guard(load)}
  $('feature-clear-selection').onclick=()=>{chosen.clear();guard(load)}
  $('feature-clear').onclick=()=>{filter=undefined;offset=0;previous=[];$<HTMLFormElement>('feature-filter').reset();guard(load)}
  $('feature-filter').onsubmit=ev=>{ev.preventDefault();guard(async()=>{
    const field=$<HTMLInputElement>('feature-field').value,op=$<HTMLSelectElement>('feature-op').value,txt=$<HTMLInputElement>('feature-value').value
    let value:unknown=txt
    if(op==='eq'){try{value=JSON.parse(txt)}catch{ /* literal text */ }}
    if(op==='lt'||op==='gt'){value=Number(txt);if(!txt.trim()||!Number.isFinite(value))throw new Error('请输入有效数字')}
    filter=field?{field,op,...(op==='exists'?{}:{value})}:undefined;previous=[];offset=0;await load()
  })}
  $('feature-selected-export').onclick=()=>{try{const name=available.find(x=>x.id===layerId)?.name??layerId
    downloadFeatures(opts.exportSelection(layerId,[...chosen]),name+'-所选')}catch(e){setError(e)}}
  $('feature-add').onclick=()=>{edit='insert';dlg.dataset.editing='true';record.hidden=false;json.hidden=false;json.value=JSON.stringify({type:'Feature',geometry:null,properties:{}},null,2)
    $('feature-edit-label').textContent='新增 GeoJSON Feature（WGS84）';$('feature-record-save').textContent='新增要素';json.focus()}
  $('feature-record-close').onclick=closeEditor
  record.onsubmit=ev=>{ev.preventDefault();guard(async()=>{
    if(!edit)return;const active=edit
    if(active==='insert'){await opts.execute('insert_feature',{layerId,feature:JSON.parse(json.value)})}
    else {const ref={layerId,featureId:active.id,expectedRevision:active.revision}
      if(active.action==='update')await opts.execute('update_feature_properties',{...ref,properties:JSON.parse(json.value)})
      else {await opts.execute('delete_feature',ref);chosen.delete(active.id)}
    }
    closeEditor();await opts.afterEdit();await load()
  })}
  $('choose-feature-file').onclick=()=>input.click()
  input.onchange=()=>{const file=input.files?.[0];input.value='';if(!file)return
    void (async()=>{let data:unknown
      if(/\.zip$/i.test(file.name))data=await (await import('./shapefile-import.js')).importShapefileZip(file)
      else {if(file.size>32*1024*1024)throw new Error('GeoJSON 超过 32 MiB');data=JSON.parse((await file.text()).replace(/^\uFEFF/,''))}
      const name=file.name.replace(/\.(geojson|json|zip)$/i,'').slice(0,200)||'导入图层'
      const result=await opts.execute('add_geojson_layer',{name,data}) as {featureCount:number}
      await opts.afterEdit();opts.notify('已导入 '+result.featureCount+' 个要素')
    })().catch(e=>opts.notify(errorText(e)))}
  return {
    refreshLayers,open:(id:string)=>open(id),
    select:(id:string,featureId:Id)=>{lastClicked={layerId:id,ids:new Set([featureId])}},
    box:(bounds:number[])=>{const target=available.find(l=>l.id===layerId)??available[0];if(!target){opts.notify('没有可查询的矢量图层');return}open(target.id,bounds)},
    restored:()=>{lastClicked=undefined;chosen.clear();if(dlg.open)dlg.close()},
    dataChanged:()=>{if(dlg.open)guard(load)},
  }
}
