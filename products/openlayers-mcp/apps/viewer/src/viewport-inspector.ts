import type {MapLayerSummary} from '@openlayers-mcp/contracts'
import './viewport-inspector.css'
type Status=MapLayerSummary['viewport']
type Picked={layerId:string;layerName:string;featureId:string|number;properties:Record<string,unknown>|null;viewport:Status}
const reasons:Record<string,string>={'page-limit':'页数上限','feature-limit':'要素数上限','byte-limit':'数据量上限','time-limit':'耗时上限'}
export function viewportLabel(v:Status){
  if(!v)return '等待视窗状态'
  switch(v.state){
    case 'loading':return '正在加载当前视窗…'
    case 'ready':return '当前视窗已加载 '+v.count+' 个要素（不是全图总数）'
    case 'partial':return '当前视窗仅加载 '+v.count+' 个要素（'+(reasons[v.detail??'']??'达到限制')+'）；请放大缩小查询范围'
    case 'error':return '加载失败：'+(v.detail??'请求未完成')
    default:return v.detail??'暂未加载'
  }
}
export function mountViewportInspector(download:(layerId:string,id:string|number,name:string)=>void){
  const dialog=document.querySelector<HTMLDialogElement>('#viewport-inspect')!, fields=document.querySelector('#viewport-fields')!
  const target=document.querySelector('#viewport-target')!,scope=document.querySelector('#viewport-scope')!
  let current:Picked|undefined
  const close=()=>{current=undefined;if(dialog.open)dialog.close()}
  dialog.addEventListener('close',()=>{current=undefined})
  document.querySelector('#viewport-close')!.addEventListener('click',close)
  document.querySelector('#viewport-export')!.addEventListener('click',()=>{if(current){
    try{download(current.layerId,current.featureId,current.layerName)}catch(error){scope.textContent=error instanceof Error?error.message:'导出失败'}
  }})
  return {close,invalidated:(id:string)=>{if(current?.layerId===id)close()},show:(picked:Picked)=>{
    current=picked;target.textContent=picked.layerName+' · ID '+JSON.stringify(picked.featureId)
    scope.textContent=viewportLabel(picked.viewport)+'。导出仅包含此要素。'
    const entries=Object.entries(picked.properties??{})
    fields.replaceChildren()
    for(const [k,v] of entries.slice(0,128)){
      const dt=document.createElement('dt'),dd=document.createElement('dd')
      const val=typeof v==='string'?v:JSON.stringify(v)??'null'
      dt.textContent=k.slice(0,256);dd.textContent=val.length>4000?val.slice(0,4000)+'…':val
      fields.append(dt,dd)
    }
    if(entries.length>128)fields.append(document.createTextNode('仅展示前 128 个属性。'))
    if(!entries.length)fields.append(document.createTextNode('该要素没有属性。'))
    if(!dialog.open)dialog.showModal()
  }}
}
