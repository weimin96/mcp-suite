import type OlMap from 'ol/Map.js'
import {transformExtent} from 'ol/proj.js'
import type Feature from 'ol/Feature.js'
import type Geometry from 'ol/geom/Geometry.js'
import VectorLayer from 'ol/layer/Vector.js'
import VectorSource from 'ol/source/Vector.js'
import type Style from 'ol/style/Style.js'
import type {BusinessSourceDefinition,MapLayerSummary,MapSessionSnapshot,MapViewState} from '@openlayers-mcp/contracts'
import {executeFeatureWorkflow} from './feature-workflow.js'
import {MCP_EXPORT_BYTES,readLayerFeatures,writeLayerFeatures} from './geojson-layer.js'
import {loadWfsViewport} from './remote-vector-transport.js'

type Doc=MapSessionSnapshot['layers'][number]
type Id=string|number
type Status=NonNullable<MapLayerSummary['viewport']>
type Camera=Pick<MapViewState,'bounds'|'zoom'>
type Entry={
  summary:MapLayerSummary;sourceId:string;style:Doc['style'];layer:VectorLayer<VectorSource<Feature<Geometry>>>
  status:Status;key?:string;epoch:number;job?:AbortController;timer?:ReturnType<typeof setTimeout>
}
function encode(id:Id){return (typeof id==='number'?'n:':'s:')+id}
function decode(raw:unknown):Id{const id=String(raw);return id.startsWith('n:')?Number(id.slice(2)):id.slice(2)}
export const remoteReadOnlyError=()=>new Error('Read-only viewport layer: no complete local dataset. Use query_viewport_features or get_feature for currently loaded features.')

export function viewportBox({bounds:[w,s,e,n],zoom}:Camera):{bbox:[number,number,number,number]}|{hint:string}{
  if(![w,s,e,n,zoom].every(Number.isFinite)||e<=w||n<=s)return {hint:'等待有效视窗'}
  if(zoom<6||e-w>30||n-s>30)return {hint:'请放大后加载（至少 6 级，视窗跨度不超过 30°）'}
  const west=w>=-180&&w<180?w:((w+180)%360+360)%360-180,east=west+(e-w)
  if(east>180+1e-9)return {hint:'此视窗跨越换日线；请移至一侧后加载'}
  const south=Math.max(-90,s),north=Math.min(90,n)
  return north<=south?{hint:'视窗超出 WGS84 范围'}:{bbox:[west,south,Math.min(180,east),north]}
}

export class ViewportVectors{
  private readonly entries=new Map<string,Entry>()
  private active=false
  // One Viewer may have many configured layers. Per-layer limits alone do not bound simultaneous downloads.
  private running=0
  private readonly waiting=new Set<()=>void>()
  private acquire(signal:AbortSignal):Promise<()=>void>{
    return new Promise((resolve,reject)=>{
      const cancel=()=>{this.waiting.delete(start);reject(new DOMException('Cancelled','AbortError'))}
      const start=()=>{
        this.waiting.delete(start);signal.removeEventListener('abort',cancel)
        if(signal.aborted){cancel();return}
        this.running++
        resolve(()=>{this.running--;this.waiting.values().next().value?.()})
      }
      if(this.running<4){start();return}
      this.waiting.add(start);signal.addEventListener('abort',cancel,{once:true})
    })
  }
  constructor(private readonly hooks:{
    map:OlMap;camera:()=>Camera;lookup:(id:string)=>Extract<BusinessSourceDefinition,{kind:'wfs'}>|undefined
    style:(style:Doc['style'])=>Style;changed:(id:string)=>void;load?:typeof loadWfsViewport;debounce?:number
  }){}
  get(id:string){return this.entries.get(id)}
  setActive(active:boolean){if(active!==this.active){this.active=active;this.update(true)}}
  add(doc:Doc){
    if(!doc.sourceId||doc.type!=='remote-vector'||this.entries.has(doc.id))throw new Error('Invalid or duplicate viewport layer')
    const style=structuredClone(doc.style),layer=new VectorLayer({source:new VectorSource<Feature<Geometry>>({wrapX:true}),
      style:this.hooks.style(style),visible:doc.visible,opacity:doc.opacity??1})
    layer.setProperties({id:doc.id,name:doc.name,managed:true,readOnlyViewport:true})
    layer.setZIndex(10)
    const r:Entry={sourceId:doc.sourceId,style,layer,summary:{id:doc.id,name:doc.name,type:'remote-vector',visible:doc.visible,featureCount:null,sourceId:doc.sourceId},
      status:{state:'idle',count:0},epoch:0}
    this.entries.set(doc.id,r);this.hooks.map.addLayer(layer);this.schedule(r,true)
  }
  private stop(r:Entry){
    ++r.epoch
    if(r.timer!==undefined){clearTimeout(r.timer);delete r.timer}
    r.job?.abort();delete r.job
    r.layer.getSource()?.clear(true)
  }
  private state(r:Entry,status:Status){r.status=status;this.hooks.changed(r.summary.id)}
  private schedule(r:Entry,force:boolean,extent=viewportBox(this.hooks.camera())){
    const source=this.hooks.lookup(r.sourceId)
    const blocked:Status|undefined=!this.active?{state:'idle',count:0,detail:'会话未连接'}
      :!r.layer.getVisible()||r.layer.getOpacity()===0?{state:'idle',count:0,detail:'图层已隐藏'}
      :!source?{state:'unavailable',count:0,detail:'本机目录未配置对应 WFS 图源'}
      :'hint' in extent?{state:'idle',count:0,detail:extent.hint}:undefined
    const key=blocked?'paused:'+blocked.detail:JSON.stringify(extent)
    if(!force&&key===r.key)return
    r.key=key;this.stop(r)
    if(blocked||!source||!('bbox' in extent)){this.state(r,blocked??{state:'idle',count:0});return}
    const epoch=r.epoch
    this.state(r,{state:'loading',count:0,detail:'正在加载当前视窗'})
    r.timer=setTimeout(()=>{
      delete r.timer
      const job=new AbortController();r.job=job
      void (async()=>{
        let release:(()=>void)|undefined
        try{
          release=await this.acquire(job.signal)
          if(epoch!==r.epoch)return
          const page=await (this.hooks.load??loadWfsViewport)(source,extent.bbox,{signal:job.signal})
          if(epoch!==r.epoch)return
          const indexed={...page.data,features:page.data.features.map(f=>{
            if(f.id===undefined)throw new Error('WFS feature missing stable ID')
            return {...f,id:encode(f.id)}
          })}
          // Some OGC servers use overlap of envelopes, not true geometry intersection.
          // Scope both display and MCP identification to geometries actually touching this view.
          const projectedBox=transformExtent([...extent.bbox],'EPSG:4326','EPSG:3857')
          const features=readLayerFeatures(indexed,r.summary.id).filter(f=>f.getGeometry()?.intersectsExtent(projectedBox))
          r.layer.setSource(new VectorSource({features,wrapX:true}))
          this.state(r,{state:page.status==='partial'?'partial':'ready',count:features.length,...(page.status==='partial'?{detail:page.reason}:{})})
        }catch(error){
          if(epoch===r.epoch)this.state(r,{state:'error',count:0,detail:error instanceof Error?error.message:'当前视窗加载失败'})
        }finally{release?.();if(r.job===job)delete r.job}
      })()
    },this.hooks.debounce??180)
  }
  update(force=false){
    if(!this.entries.size)return
    const extent=viewportBox(this.hooks.camera())
    for(const r of this.entries.values())this.schedule(r,force,extent)
  }
  retry(id:string){const r=this.get(id);if(r)this.schedule(r,true)}
  remove(id:string){const r=this.get(id);if(r){this.stop(r);this.entries.delete(id);this.hooks.map.removeLayer(r.layer);r.layer.dispose();this.hooks.changed(id)}}
  clear(){for(const id of Array.from(this.entries.keys()))this.remove(id)}
  documents():Doc[]{return [...this.entries.values()].map(r=>({id:r.summary.id,name:r.summary.name,type:'remote-vector',sourceId:r.sourceId,
    style:structuredClone(r.style),visible:r.layer.getVisible(),data:{type:'FeatureCollection',features:[]}}))}
  summaries():MapLayerSummary[]{return [...this.entries.values()].map(r=>({...r.summary,visible:r.layer.getVisible(),viewport:{...r.status}}))}
  private ready(id:string){
    const r=this.get(id);if(!r)throw new Error('Viewport layer not found: '+id)
    if(r.status.state!=='ready'&&r.status.state!=='partial')throw new Error('Viewport not ready ('+r.status.state+'): '+(r.status.detail??''))
    return r
  }
  private feature(r:Entry,id:Id){
    const f=r.layer.getSource()!.getFeatureById(encode(id))
    if(!f||Array.isArray(f))throw new Error('Feature not found in current loaded viewport: '+JSON.stringify(id))
    return f
  }
  identify(layerId:string,f:Feature<Geometry>){
    const r=this.ready(layerId),featureId=decode(f.getId())
    if(this.feature(r,featureId)!==f)throw new Error('Viewport changed; select the feature again')
    return {layerId,featureId,layerName:r.summary.name,readOnly:true as const,viewport:{...r.status}}
  }
  selected(layerId:string,ids:Id[],maxBytes?:number){
    const r=this.ready(layerId)
    if(!ids.length||new Set(ids).size!==ids.length)throw new Error('Provide distinct currently loaded feature IDs')
    const data=writeLayerFeatures(ids.map(id=>this.feature(r,id)),maxBytes)
    data.features.forEach((f,i)=>{f.id=ids[i]!})
    return {...data,scope:'viewport-selection',readOnly:true,viewport:{...r.status},layerId}
  }
  readOne(layerId:string,id:Id){
    const item=this.selected(layerId,[id],MCP_EXPORT_BYTES-4096)
    return {layerId,scope:'viewport',readOnly:true,viewport:item.viewport,feature:item.features[0]}
  }
  query(p:Record<string,unknown>){
    const layerId=String(p.layerId),r=this.ready(layerId)
    const result=executeFeatureWorkflow('query_features',{...p,offset:0},r.layer.getSource()!,undefined,{readOnly:true,responseBudget:MCP_EXPORT_BYTES-4096,idOf:f=>decode(f.getId())}) as {
      total:number;nextOffset:number|null;rows:Array<{featureId:Id,properties:unknown,geometryType:string|null}>
    }
    return {layerId,scope:'viewport',readOnly:true,viewport:{...r.status},matchedCount:result.total,hasMore:result.nextOffset!==null,
      rows:result.rows}
  }
}
