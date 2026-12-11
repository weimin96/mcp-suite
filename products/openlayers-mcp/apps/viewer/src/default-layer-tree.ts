import {validateDefaultLayerTree, type DefaultLayerNode, type DefaultLayerTree} from '@openlayers-mcp/contracts'
import type {OpenLayersMapAdapter} from '@openlayers-mcp/openlayers-adapter'
import {viewerButton} from '@mcp-suite/viewer-ui'
import {folderIcon} from './layer-icons'
import './default-layer-tree.css'

type Appearance = {visible:boolean;opacity:number}
type LayerAppearance = {
  read: () => {name: string; opacity: number}
  setOpacity: (opacity: number) => void
  reset: () => void
}
const tag = <K extends keyof HTMLElementTagNameMap>(name:K,text?:string) => {
  const el=document.createElement(name)
  if (text!==undefined) el.textContent=text
  return el
}

export function mountDefaultTree(host:HTMLElement, layers:OpenLayersMapAdapter['defaultLayers'],
  scope:string, request:(revision?:string)=>void, openStyle:(id:string, appearance:LayerAppearance)=>void) {
  const storageKey='ol.default-layers.v1:'+scope
  const overrides = new Map<string,Partial<Appearance>>()
  const appearances = new Map<string, LayerAppearance>()
  function appearanceFor(id: string) {
    const appearance = appearances.get(id)
    if (!appearance) throw new Error('图层已移除')
    return appearance
  }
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
  const title=tag('strong','默认图层');header.append(title)
  header.insertAdjacentHTML('beforeend',viewerButton({
    id:'refresh-default-layers',icon:'refresh',iconOnly:true,title:'刷新默认图层',className:'layer-row-action',
  }))
  const refresh=header.querySelector('button')!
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
    appearances.clear()
    function draw(node:DefaultLayerNode):HTMLElement {
      if(node.kind==='group'){
        const folder=tag('details');folder.dataset.defaultGroupId=node.id;folder.open=!closed.has(node.id)
        const summary=tag('summary');summary.append(folderIcon(),document.createTextNode(node.name))
        folder.append(summary,...node.children.map(draw));return folder
      }
      const row=tag('div'); row.className='default-layer-row';row.dataset.defaultLayerId=node.id;row.dataset.filterName=node.name
      const label=tag('label'), on=tag('input');on.type='checkbox';label.append(on,tag('span',node.name))
      row.append(label)
      row.insertAdjacentHTML('beforeend',viewerButton({
        icon:'settings',iconOnly:true,title:'样式 '+node.name,className:'layer-row-action layer-style-action',
      }))
      const style=row.querySelector('button')!
      style.setAttribute('aria-haspopup','dialog')
      const sync=()=>{
        const patch=overrides.get(node.id), visible=patch?.visible??node.visible, opacity=patch?.opacity??node.opacity
        on.checked=visible
        layers.present(node.id,{visible,opacity})
      }
      const change=(patch:Partial<Appearance>)=>{
        overrides.set(node.id,{...overrides.get(node.id),...patch});sync();save()
      }
      on.onchange=()=>change({visible:on.checked})
      appearances.set(node.id, {
        read: () => ({name: node.name, opacity: overrides.get(node.id)?.opacity ?? node.opacity}),
        setOpacity: opacity => change({opacity}),
        reset: () => {overrides.delete(node.id);sync();save()},
      })
      style.onclick=()=>openStyle(node.id, {
        read: () => appearanceFor(node.id).read(),
        setOpacity: opacity => appearanceFor(node.id).setOpacity(opacity),
        reset: () => appearanceFor(node.id).reset(),
      })
      sync();return row
    }
    body.replaceChildren(...(doc?.nodes.map(draw)??[]))
    for(const key of overrides.keys())if(!appearances.has(key))overrides.delete(key)
    save()
  }
  const clear=()=>{
    clearTimeout(timer);clearTimeout(deferred);lastRequestAt=0;tree=null;revision=undefined
    appearances.clear()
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
