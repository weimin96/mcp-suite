import { expect, it, vi } from 'vitest'
import * as Cesium from 'cesium'
import { VIEWER_DEFAULT_LAYERS_SCRIPT } from './viewer-script-default-layers.js'

// Use Cesium's real collection and resource lifecycle. Only the DOM is stubbed.
class Element {
  dataset:Record<string,string>={}
  children:Element[]=[]
  listeners=new Map<string,()=>void>()
  checked=false
  textContent=''
  querySelectorAll(){return []}
  appendChild(e:Element){this.children.push(e)}
  replaceChildren(e:Element){this.children=e.children}
  addEventListener(k:string,v:()=>void){this.listeners.set(k,v)}
}
it('keeps defaults between the basemap and session imagery, across toggles, reorder, replacement, withdrawal and republication',async()=>{
  const imageryLayers=new Cesium.ImageryLayerCollection()
  const grid=new Cesium.UrlTemplateImageryProvider({url:'https://example.test/b/{z}/{x}/{y}'})
  imageryLayers.addImageryProvider(grid)
  const viewer={imageryLayers, scene:{requestRender:vi.fn(),globe:{}}, entities:new Cesium.EntityCollection(),dataSources:new Cesium.DataSourceCollection()} as unknown as Cesium.Viewer
  const layerManager={basemapLayerCount:1}
  const user=imageryLayers.addImageryProvider(new Cesium.UrlTemplateImageryProvider({url:'https://example.test/user/{z}/{x}/{y}'}))
  const elements=new Map<string,Element>(), el=(id:string)=>{if(!elements.has(id))elements.set(id,new Element());return elements.get(id)!}
  const document={createElement:()=>new Element(),createDocumentFragment:()=>new Element()}
  const storage=new Map<string,string>()
  const {apply,get}=new Function('viewer','bridge','$','Cesium','document','window','SESSION','layerCountEl',
    VIEWER_DEFAULT_LAYERS_SCRIPT+';return {apply:applyDefaultCatalog,get:(id)=>catalogEntries.get(id).layer}')(viewer,{layerManager},el,Cesium,document,
    {sessionStorage:{getItem:(k:string)=>storage.get(k),setItem:(k:string,v:string)=>storage.set(k,v)}},'sample',el('counter'))
  const leaf=(id:string,url='https://example.test/a/{z}/{x}/{y}')=>({kind:'layer',id,name:'Name',visible:true,opacity:0.65,source:{kind:'xyz',url}})
  const version=(revision:number,nodes:object[])=>({revision,tree:{schemaVersion:1,product:'cesium',nodes}})
  apply(version(1,[{kind:'group',id:'group',name:'Group',children:[leaf('same'),leaf('extra')]}]))
  const first=get('same'), extra=get('extra')
  expect(imageryLayers.indexOf(first)).toBe(1);expect(imageryLayers.indexOf(user)).toBe(3)
  expect(first.alpha).toBe(0.65)
  const input=el('defaultLayerTree').children[0]!.children[1]!.children[0]!
  input.checked=false;input.listeners.get('change')!()
  expect(first.show).toBe(false)
  apply(version(2,[leaf('extra'),leaf('same')]))
  expect(get('same')).toBe(first);expect(imageryLayers.indexOf(first)).toBe(2);expect(first.show).toBe(false)
  apply(version(3,[leaf('same','https://example.test/new/{z}/{x}/{y}')]))
  expect(first.isDestroyed()).toBe(true); expect(extra.isDestroyed()).toBe(true);expect(get('same').show).toBe(false)
  apply(null)
  expect(imageryLayers.contains(user)).toBe(true);expect(imageryLayers.length).toBe(2)
  apply(version(4,[leaf('same')]))
  expect(imageryLayers.contains(get('same'))).toBe(true)
  expect(get('same').show).toBe(true)
  expect(el('counter').textContent).toBe('1')
})
