import type {MapToolName} from '@openlayers-mcp/contracts'

type Id=string|number
type Target={featureId:Id;expectedRevision:string}
type FieldValue={present:boolean;value?:unknown;omittedBytes?:number}
type Preview={matched:number;changed:number;truncated:boolean;rows:{
  featureId:Id;changes:{field:string;before:FieldValue;after:FieldValue}[]
}[]}
const $=<T extends HTMLElement>(id:string)=>document.getElementById(id) as T
const el=<T extends keyof HTMLElementTagNameMap>(tag:T,text:string)=>{
  const element=document.createElement(tag);element.textContent=text;return element
}
function display(value:FieldValue) {
  if(!value.present)return '（无此字段）'
  if(value.omittedBytes!==undefined)return '（'+value.omittedBytes+' 字节，未展开）'
  return JSON.stringify(value.value)??'null'
}
function showPreview(result:Preview,output:HTMLElement) {
  const heading=el('p','所选 '+result.matched+' 个要素，其中 '+result.changed+' 个将改变。')
  output.replaceChildren(heading)
  if(result.changed){
    const wrap=el('div',''),table=el('table',''),head=table.createTHead().insertRow()
    wrap.className='feature-content'
    for(const text of ['要素 ID','字段','原值','新值'])head.append(el('th',text))
    const body=table.createTBody()
    for(const item of result.rows)for(const change of item.changes){
      const row=body.insertRow()
      for(const value of [JSON.stringify(item.featureId),change.field,display(change.before),display(change.after)])row.append(el('td',value))
    }
    wrap.append(table);output.append(wrap)
    if(result.truncated)output.append(el('p','仅展示部分差异；确认后将应用于全部所选要素。'))
  }
}

export function mountBatchAttributes(opts:{
  durable:()=>boolean; selected:()=>{layerId:string;ids:Id[]}
  revisions:(layerId:string,ids:Id[])=>Target[]
  execute:(action:MapToolName,params:Record<string,unknown>)=>Promise<unknown>
  afterEdit:()=>Promise<void>;notify:(message:string)=>void;setError:(error:unknown)=>void
  reviewRevision?:()=>number|undefined;draftReview?:(base:number,p:Record<string,unknown>)=>void
}) {
  const dlg=$<HTMLDialogElement>('feature-table'),panel=$('feature-batch'),open=$<HTMLButtonElement>('feature-batch-open'),
    apply=$<HTMLButtonElement>('feature-batch-apply'),preview=$<HTMLButtonElement>('feature-batch-preview'),
    set=$<HTMLTextAreaElement>('feature-batch-set'),unset=$<HTMLTextAreaElement>('feature-batch-unset'),output=$('feature-batch-output')
  const draft=$<HTMLButtonElement>('feature-batch-draft')
  let generation=0,reviewed:Record<string,unknown>|undefined,reviewBase:number|undefined
  draft.onclick=()=>{if(reviewed&&reviewBase!==undefined)opts.draftReview?.(reviewBase,reviewed)}
  function invalidate(){
    generation++;reviewed=undefined;draft.hidden=true;reviewBase=undefined;output.replaceChildren();apply.disabled=true;apply.hidden=true;preview.disabled=false
  }
  function close(){invalidate();panel.hidden=true;delete dlg.dataset.batching}
  function selectionCount(n:number){
    open.disabled=n===0||n>100
    open.title=n>100?'每批最多选择 100 个要素':n?'修改所选要素的字段':'先选择要素'
  }
  open.onclick=()=>{
    if(!opts.durable()){opts.setError('批量修改需要开启 SQLite 会话，以便整体撤销。');return}
    invalidate();opts.setError('');panel.hidden=false;dlg.dataset.batching='true';dlg.scrollTop=0
    set.value='';unset.value='';$('feature-batch-scope').textContent='已选 '+opts.selected().ids.length+' 个要素。整批修改可一次撤销。';set.focus()
  }
  $('feature-batch-close').onclick=()=>{close();opts.setError('');open.focus()}
  set.oninput=unset.oninput=()=>{invalidate();opts.setError('')}
  $('feature-batch-form').onsubmit=async ev=>{
    ev.preventDefault();invalidate();const gen=generation;opts.setError('');preview.disabled=true
    try{
      const {layerId,ids}=opts.selected()
      if(!ids.length||ids.length>100)throw new Error('请选择 1–100 个要素')
      const fields=JSON.parse(set.value.trim()||'{}'),remove=JSON.parse(unset.value.trim()||'[]')
      if(fields===null||Array.isArray(fields)||typeof fields!=='object')throw new Error('设置字段必须是 JSON 对象')
      if(!Array.isArray(remove)||!remove.every(v=>typeof v==='string'))throw new Error('删除字段必须是字段名数组')
      if(!Object.keys(fields).length&&!remove.length)throw new Error('请至少设置或删除一个字段')
      const params={layerId,targets:opts.revisions(layerId,ids),...(Object.keys(fields).length?{set:fields}:{}),...(remove.length?{unset:remove}:{})}
      const base=opts.reviewRevision?.()
      const result=await opts.execute('preview_batch_attributes',params) as Preview
      if(gen!==generation)return
      showPreview(result,output)
      if(result.changed&&base!==undefined&&opts.draftReview){reviewBase=base;draft.hidden=false}
      if(result.changed){reviewed=params;apply.hidden=false;apply.disabled=false;apply.textContent='确认修改 '+result.changed+' 个要素'}
    }catch(e){
      if(gen===generation)opts.setError(e instanceof SyntaxError?'JSON 格式有误，请检查字段名和引号。':e)
    }finally{if(gen===generation)preview.disabled=false}
  }
  apply.onclick=async()=>{
    const params=reviewed
    if(!params||!opts.durable())return
    const gen=generation;reviewed=undefined;apply.disabled=true;preview.disabled=true;opts.setError('')
    // Keep the exact reviewed IDs, values, revisions: no implicit re-preview.
    try {
      const result=await opts.execute('apply_batch_attributes',params) as Preview
      if(gen!==generation)return
      close();opts.notify('已修改 '+result.changed+' 个要素，可在地图工具栏一次撤销。')
      await opts.afterEdit()
    } catch(e){
      if(gen!==generation)return
      invalidate();opts.setError((e instanceof Error?e.message:String(e))+'；请重新预览后再应用。')
    }
  }
  return {close,selectionCount}
}
