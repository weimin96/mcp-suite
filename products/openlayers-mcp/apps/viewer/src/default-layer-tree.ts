import {validateDefaultLayerTree, type DefaultLayerNode, type DefaultLayerTree} from '@openlayers-mcp/contracts'
import type {OpenLayersMapAdapter} from '@openlayers-mcp/openlayers-adapter'
import {folderIcon} from './layer-icons'
import './default-layer-tree.css'

type Appearance = {visible:boolean;opacity:number}
const tag = <K extends keyof HTMLElementTagNameMap>(name:K,text?:string) => {
  const el=document.createElement(name)
  if (text!==undefined) el.textContent=text
  return el
}

export function mountDefaultTree(host:HTMLElement, layers:OpenLayersMapAdapter['defaultLayers'],
  scope:string, request:(revision?:string)=>void) {
  const storageKey='ol.default-layers.v1:'+scope
  const overrides = new Map<string,Partial<Appearance>>()
  // Tab-scoped individual presentation only; never persist a catalog, its URLs or a ticket.
  try {
    const data:unknown=JSON.parse(sessionStorage.getItem(storageKey)??'[]')
    if(Array.isArray(data) && data.length<=512) for(const item of data){
      if (!Array.isArray(item) || item.length!==2) continue
      const [id,p]=item
      if(typeof id!=='string' || !p || typeof p!=='object') continue
      const safe:Partial<Appearance>={}
      if(typeof p.visible==='boolean')safe.visible=p.visible
      if(typeof p.opacity==='number' && Number.isFinite(p.opacity) && p.opacity>=0 && p.opacity<=1)safe.opacity=p.opacity
      if(Object.keys(safe).length)overrides.set(id,safe)
    }
  } catch { /* storage disabled or cleared: keep in-memory overrides */ }
  const save=()=>{try{sessionStorage.setItem(storageKey,JSON.stringify([...overrides]))}catch{/* private browsing */}}
  const header=tag('div');header.className='default-header'
  const refresh=tag('button','刷新');refresh.type='button';refresh.id='refresh-default-layers'
  const title=tag('strong','默认图层');header.append(title,refresh)
  const status=tag('p');status.setAttribute('role','status')
  const body=tag('div');body.className='default-nodes'
  const panel=tag('section');panel.setAttribute('aria-label','默认图层');panel.append(header,status,body)
  host.replaceChildren(panel);host.hidden=true
  let revision:string|undefined
  let tree:DefaultLayerTree|null=null
  let timer:number|undefined
  let deferred:number|undefined,lastRequestAt=0
  let started=false
  const refreshTree=()=>{
    if(!started)return
    clearTimeout(deferred)
    const wait=1050-(Date.now()-lastRequestAt)
    if(wait>0){deferred=window.setTimeout(refreshTree,wait);return}
    lastRequestAt=Date.now();request(revision)
  }
  refresh.onclick=refreshTree
  const schedule=()=>{clearTimeout(timer);timer=window.setTimeout(refreshTree,15_000)}
  function render(doc:DefaultLayerTree|null) {
    const closed = new Set(Array.from(body.querySelectorAll<HTMLDetailsElement>('details:not([open])'),d=>d.dataset.defaultGroupId))
    const ids = new Set<string>()
    function draw(node:DefaultLayerNode):HTMLElement {
      if(node.kind==='group'){
        const folder=tag('details');folder.dataset.defaultGroupId=node.id;folder.open=!closed.has(node.id)
        const summary=tag('summary');summary.append(folderIcon(),document.createTextNode(node.name))
        folder.append(summary,...node.children.map(draw));return folder
      }
      ids.add(node.id)
      const row=tag('div'); row.className='default-layer-row';row.dataset.defaultLayerId=node.id;row.dataset.filterName=node.name
      const label=tag('label'), on=tag('input');on.type='checkbox';label.append(on,tag('span',node.name))
      const alpha=tag('input');alpha.type='range';alpha.min='0';alpha.max='1';alpha.step='0.01';alpha.className='default-opacity'
      alpha.setAttribute('aria-label',node.name+' 不透明度')
      const reset=tag('button','↺');reset.type='button';reset.className='default-reset';reset.title='恢复该图层默认值';reset.setAttribute('aria-label','恢复 '+node.name+' 默认值')
      const sync=()=>{
        const patch=overrides.get(node.id), visible=patch?.visible??node.visible, opacity=patch?.opacity??node.opacity
        on.checked=visible;alpha.value=String(opacity);alpha.title='不透明度 '+Math.round(opacity*100)+'%';reset.hidden=!patch
        layers.present(node.id,{visible,opacity})
      }
      const change=(patch:Partial<Appearance>)=>{
        overrides.set(node.id,{...overrides.get(node.id),...patch});sync();save()
      }
      on.onchange=()=>change({visible:on.checked})
      alpha.oninput=()=>change({opacity:Number(alpha.value)})
      reset.onclick=()=>{overrides.delete(node.id);sync();save()}
      sync();row.append(label,alpha,reset);return row
    }
    body.replaceChildren(...(doc?.nodes.map(draw)??[]))
    for(const key of overrides.keys())if(!ids.has(key))overrides.delete(key)
    save()
  }
  const clear=()=>{
    clearTimeout(timer);clearTimeout(deferred);lastRequestAt=0;tree=null;revision=undefined
    layers.replace([],new Map());body.replaceChildren();host.hidden=true;status.textContent=''
  }
  const error=(discard:boolean)=>{
    if(discard)clear()
    host.hidden=false
    status.textContent=tree?'暂时无法更新，仍显示上次已加载的图层。':'暂时无法加载默认图层，可点刷新重试。'
    schedule()
  }
  return {
    start(){if(!started){started=true;refreshTree()}},
    disconnect(){started=false;clear()},
    receive(packet:Record<string,unknown>) {
      if(packet.type!=='default_layers' && packet.type!=='default_layers_error')return false
      if(!started)return true
      if(packet.type==='default_layers_error'){error(packet.discard===true);return true}
      if(packet.mode==='none'){clear();return true}
      try {
        if(packet.mode!=='standalone' && packet.mode!=='managed')throw Error()
        if(packet.unchanged===true){
          if(!tree || packet.revision!==revision)throw Error()
        } else {
          if((packet.tree===null)!==(packet.revision===null))throw Error()
          if(packet.revision!==null && typeof packet.revision!=='string')throw Error()
          const next=packet.tree===null?null:validateDefaultLayerTree(packet.tree,'openlayers')
          layers.replace(next?.nodes??[],overrides)
          render(next);tree=next;revision=typeof packet.revision==='string'?packet.revision:undefined
        }
        host.hidden=false
        status.textContent=tree?.nodes.length?'':(packet.mode==='managed'?'尚未发布默认图层。':'尚未配置默认图层。')
        schedule()
      } catch { error(false) }
      return true
    },
  }
}
