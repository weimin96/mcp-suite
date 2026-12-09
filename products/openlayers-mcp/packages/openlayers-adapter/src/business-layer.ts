import type OlMap from 'ol/Map.js'
import Feature from 'ol/Feature.js'
import type Geometry from 'ol/geom/Geometry.js'
import type BaseLayer from 'ol/layer/Base.js'
import TileLayer from 'ol/layer/Tile.js'
import type VectorLayer from 'ol/layer/Vector.js'
import type VectorSource from 'ol/source/Vector.js'
import XYZ from 'ol/source/XYZ.js'
import WMTS from 'ol/source/WMTS.js'
import TileWMS from 'ol/source/TileWMS.js'
import WMTSGrid from 'ol/tilegrid/WMTS.js'
import {createXYZ} from 'ol/tilegrid.js'
import type Style from 'ol/style/Style.js'
import type ImageTile from 'ol/ImageTile.js'
import {businessCatalogSchema,businessLayerToolSchemas,type BusinessSourceDefinition,
  type MapLayerSummary,type MapSessionSnapshot} from '@openlayers-mcp/contracts'
import {createStableId} from '@openlayers-mcp/core'
import {propertiesOf} from './geojson-layer.js'
import {previewBusinessSource} from './source-preview.js'
import type {MapViewState} from '@openlayers-mcp/contracts'

type DocLayer = MapSessionSnapshot['layers'][number]
type LayerStyle = DocLayer['style']
type VectorRecord = {summary:MapLayerSummary, layer:VectorLayer<VectorSource<Feature<Geometry>>>, style:LayerStyle}
type Raster = {id:string,name:string,sourceId:string,layer:TileLayer}
type StyleFactory = (color:string,summary:MapLayerSummary,style:LayerStyle)=>Style
type Hooks = {
  addViewport?:(doc:DocLayer)=>void
  getVector:(id:string)=>VectorRecord|undefined
  baseStyle:(summary:MapLayerSummary,style:LayerStyle)=>Style
  colorStyle:StyleFactory
}
export function validateBusinessEndpoint(source:BusinessSourceDefinition):void {
  const s=source.url
  const isRoot=s.startsWith('/') && !s.startsWith('//')
  if ((!isRoot && !/^https?:\/\//i.test(s)) || /[?#\\\u0000-\u0020\u007f]/.test(s))
    throw new Error('Business source endpoints must be explicit HTTP(S) URLs or same-origin paths without a query or fragment')
  const parsed=new URL(s,'https://catalog.invalid')
  const authority=s.match(/^https?:\/\/([^\/]+)/i)?.[1]
  if(parsed.username || parsed.password || !parsed.hostname || (!isRoot && !authority) || /[{}@]/.test(authority??''))
    throw new Error('Credentials and templated origins are not allowed in business sources')
  // Restrict placeholders to path positions and disallow range expansion to other hosts.
  if(source.kind==='xyz'){
    if(!s.includes('{z}') || !s.includes('{x}') || (s.includes('{y}')===s.includes('{-y}')) ||
      /[{}]/.test(s.replace(/\{(?:z|x|y|-y)\}/g,'')))
      throw new Error('XYZ path requires {z}, {x}, and either {y} or {-y}')
  } else if(/[{}]/.test(s)) throw new Error('Business services require a fixed endpoint')
}

export function makeBusinessTileLayer(s:BusinessSourceDefinition):TileLayer {
  validateBusinessEndpoint(s)
  const common={url:s.url,crossOrigin:'anonymous',projection:'EPSG:3857',wrapX:false,
    tileLoadFunction:(tile:import('ol/Tile.js').default,url:string)=>{
      const image=(tile as ImageTile).getImage() as HTMLImageElement
      image.referrerPolicy='no-referrer'
      image.src=url
    }}
  switch(s.kind){
    case 'wfs':throw new Error('WFS is not a raster tile source')
    case 'xyz':return new TileLayer({source:new XYZ({...common,maxZoom:s.maxZoom??22})})
    case 'wms':return new TileLayer({source:new TileWMS({...common,hidpi:false,
      params:{LAYERS:s.layers,STYLES:s.styles??'',VERSION:s.version,FORMAT:s.format??'image/png',
        TRANSPARENT:s.format!=='image/jpeg'}})})
    case 'wmts':{
      // This explicitly supported profile is EPSG:3857, NW origin, 256 px,
      // halving resolutions from the whole-world matrix at zoom zero (not an arbitrary regional grid).
      const grid=createXYZ({maxZoom:s.matrixIds.length-1,tileSize:256})
      return new TileLayer({source:new WMTS({...common,requestEncoding:'KVP',version:'1.0.0',layer:s.layer,style:s.style,
        matrixSet:s.matrixSet,format:s.format??'image/png',tileGrid:new WMTSGrid({
          origin:grid.getOrigin(0),resolutions:grid.getResolutions(),tileSize:256,matrixIds:s.matrixIds,
        })})})
    }
  }
}

export class BusinessLayers {
  private catalog=new Map<string,BusinessSourceDefinition>()
  private readonly raster=new Map<string,Raster>()
  constructor(private readonly map:OlMap,private readonly hooks:Hooks) {}
  configure(input:unknown):void {
    const parsed=businessCatalogSchema.safeParse(input)
    if(!parsed.success){
      const path=parsed.error.issues[0]?.path??[],line=typeof path[0]==='number'?'第 '+(path[0]+1)+' 项 ':''
      throw new Error('业务图源目录无效：'+line+(typeof path[1]==='string'?path[1]+' 字段不符合图源协议':'请检查图源类型、参数及重复 ID'))
    }
    const rows=parsed.data
    rows.forEach((s,i)=>{try{validateBusinessEndpoint(s)}catch{throw new Error('业务图源目录第 '+(i+1)+' 项：服务地址无效')}})
    this.catalog=new Map(rows.map(s=>[s.id,s]))
    // Startup calls configure before attaching any session; make reconfiguration safe for embedders too.
    for(const r of this.raster.values()){
      const s=this.catalog.get(r.sourceId)
      r.layer.setSource(s && s.kind!=='wfs' ? makeBusinessTileLayer(s).getSource() : null)
    }
  }
  wfs(id:string){const s=this.catalog.get(id);return s?.kind==='wfs'?s:undefined}
  preview(id:string,camera:MapViewState,signal:AbortSignal){
    const source=this.catalog.get(id)
    if(!source)throw new Error('未在本机图源目录中找到所选图源')
    return previewBusinessSource(source,camera,this.map.getView().getCenter()??[0,0],makeBusinessTileLayer,signal)
  }
  hasRaster(id:string):boolean {return this.raster.has(id)}
  private getLayer(id:string):BaseLayer {
    const layer=this.raster.get(id)?.layer??this.hooks.getVector(id)?.layer
    if(!layer)throw new Error('Layer not found: '+id)
    return layer
  }
  private ordered():BaseLayer[]{
    return this.map.getLayers().getArray().filter(l=>l.get('managed')===true)
  }
  private sort<T extends {id:string}>(rows:T[]):T[]{
    const byId=new Map(rows.map(r=>[r.id,r]))
    return this.ordered().map(l=>{
      const row=byId.get(l.get('id'))
      if(!row)throw new Error('Managed map layer is missing its document')
      return row
    })
  }
  prepareRaster(doc:DocLayer):Raster {
    if(doc.type!=='raster'||!doc.sourceId)throw new Error('Invalid raster document')
    const s=this.catalog.get(doc.sourceId)
    // An unavailable/revoked source must never block restoring other layers or drop this reference.
    const layer=s && s.kind!=='wfs' ? makeBusinessTileLayer(s) : new TileLayer({})
    layer.setVisible(doc.visible)
    layer.setOpacity(doc.opacity??1)
    return {id:doc.id,name:doc.name,sourceId:doc.sourceId,layer}
  }
  attachRaster(r:Raster):void {
    if(this.hasRaster(r.id)||this.hooks.getVector(r.id))throw new Error('Layer already exists: '+r.id)
    r.layer.setProperties({id:r.id,name:r.name,managed:true})
    r.layer.setZIndex(10)
    this.map.addLayer(r.layer)
    this.raster.set(r.id,r)
  }
  clearRasters():void {
    for(const {layer} of this.raster.values())this.map.removeLayer(layer)
    this.raster.clear()
  }
  private rasterDoc(r:Raster):DocLayer{
    return {id:r.id,name:r.name,type:'raster',visible:r.layer.getVisible(),sourceId:r.sourceId,
      ...(r.layer.getOpacity()===1?{}:{opacity:r.layer.getOpacity()}),style:{},data:{type:'FeatureCollection',features:[]}}
  }
  joinSnapshots(vectors:DocLayer[]):DocLayer[]{
    return this.sort([...vectors.map(v=>{
      const opacity=this.getLayer(v.id).getOpacity()
      return {...v,...(v.style.fieldStyle?{style:{...v.style,fieldStyle:structuredClone(v.style.fieldStyle)}}:{}),...(opacity===1?{}:{opacity})}
    }),...[...this.raster.values()].map(r=>this.rasterDoc(r))])
  }
  joinSummaries(vectors:MapLayerSummary[]):MapLayerSummary[]{
    return this.sort([...vectors.map(v=>{
      const record=this.hooks.getVector(v.id)!
      const opacity=record.layer.getOpacity()
      return {...v,...(opacity===1?{}:{opacity}),...(record.style.fieldStyle?{fieldStyle:structuredClone(record.style.fieldStyle)}:{})}
    }),...[...this.raster.values()].map(r=>({id:r.id,name:r.name,type:'raster' as const,sourceId:r.sourceId,
      visible:r.layer.getVisible(),featureCount:0,...(r.layer.getOpacity()===1?{}:{opacity:r.layer.getOpacity()})}))])
  }
  applyVectorStyle(id:string):void {
    const v=this.hooks.getVector(id)
    if(!v)throw new Error('Field styling requires a vector layer: '+id)
    const s=v.style.fieldStyle
    if(!s){v.layer.setStyle(this.hooks.baseStyle(v.summary,v.style));return}
    const styles=new Map<string,Style>()
    const styled=(color:string)=>{
      const cached=styles.get(color)
      if(cached)return cached
      const fn=this.hooks.colorStyle(color,v.summary,v.style)
      styles.set(color,fn)
      return fn
    }
    const categories=new Map(s.categories.map(c=>[c.value,styled(c.color)]))
    const fallback=styled(s.fallback)
    v.layer.setStyle(f=>{
      const props=f instanceof Feature ? propertiesOf(f) : null
      const x=props && Object.hasOwn(props,s.field) ? props[s.field] : undefined
      return ((typeof x==='string'||typeof x==='boolean'||typeof x==='number')?categories.get(x):undefined)??fallback
    })
  }
  execute(action:Exclude<keyof typeof businessLayerToolSchemas,'query_viewport_features'>|'set_layer_visibility'|'remove_layer',params:Record<string,unknown>){
    switch(action){
      case 'list_business_sources':return [...this.catalog.values()].map(({id,name,kind})=>({id,name,kind}))
      case 'add_business_layer':{
        const p=businessLayerToolSchemas.add_business_layer.parse(params),s=this.catalog.get(p.sourceId)
        if(!s)throw new Error('Unknown or unavailable business source ID: '+p.sourceId)
        if(s.kind==='wfs'){
          const id=createStableId('wfs',p.id)
          if(this.hasRaster(id)||this.hooks.getVector(id))throw new Error('Layer already exists: '+id)
          if(!this.hooks.addViewport)throw new Error('Viewport loading unavailable')
          this.hooks.addViewport({id,name:p.name??s.name,type:'remote-vector',sourceId:s.id,visible:true,style:{},data:{type:'FeatureCollection',features:[]}})
          return {layerId:id,sourceId:s.id}
        }
        const id=createStableId('raster',p.id)
        this.attachRaster(this.prepareRaster({id,name:p.name??s.name,type:'raster',visible:true,sourceId:s.id,style:{},data:{type:'FeatureCollection',features:[]}}))
        return {layerId:id,sourceId:s.id}
      }
      case 'move_layer':{
        const {id,index}=businessLayerToolSchemas.move_layer.parse(params)
        const layer=this.getLayer(id),ordered=this.ordered(),oldIndex=ordered.indexOf(layer)
        if(index>=ordered.length)throw new RangeError('Layer index exceeds managed layer count')
        if(oldIndex!==index){
          const all=this.map.getLayers(),anchor=ordered[index]!
          all.remove(layer)
          // Insert relative to a managed anchor; leave unmanaged basemap/overlays independent.
          all.insertAt(all.getArray().indexOf(anchor)+(oldIndex<index?1:0),layer)
        }
        return {id,index}
      }
      case 'set_layer_opacity':{
        const {id,opacity}=businessLayerToolSchemas.set_layer_opacity.parse(params)
        this.getLayer(id).setOpacity(opacity)
        return {id,opacity}
      }
      case 'set_layer_field_style':{
        const {id,fieldStyle}=businessLayerToolSchemas.set_layer_field_style.parse(params),v=this.hooks.getVector(id)
        if(!v)throw new Error('Field styling requires a vector layer: '+id)
        if(fieldStyle)v.style.fieldStyle=structuredClone(fieldStyle)
        else delete v.style.fieldStyle
        this.applyVectorStyle(id)
        return {id,fieldStyle}
      }
      case 'set_layer_visibility':{
        const id=String(params.id),r=this.raster.get(id)
        if(!r||typeof params.visible!=='boolean')throw new Error('Invalid raster or visibility')
        r.layer.setVisible(params.visible);return {id,visible:params.visible}
      }
      case 'remove_layer':{
        const id=String(params.id),r=this.raster.get(id)
        if(!r)throw new Error('Raster not found: '+id)
        this.map.removeLayer(r.layer);this.raster.delete(id);return {id,removed:true as const}
      }
    }
  }
}
