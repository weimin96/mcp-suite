import {describe,expect,it} from 'vitest'
import Collection from 'ol/Collection.js'
import type OlMap from 'ol/Map.js'
import type BaseLayer from 'ol/layer/Base.js'
import TileLayer from 'ol/layer/Tile.js'
import VectorLayer from 'ol/layer/Vector.js'
import VectorSource from 'ol/source/Vector.js'
import type TileImage from 'ol/source/TileImage.js'
import {get as getProjection} from 'ol/proj.js'
import {Style,Fill} from 'ol/style.js'
import type {BusinessSourceDefinition,MapLayerSummary,MapSessionSnapshot} from '@openlayers-mcp/contracts'
import {businessLayerToolSchemas,fieldStyleSchema} from '@openlayers-mcp/contracts'
import {parseFeatureCollection,parseSessionSnapshot} from '@openlayers-mcp/core'
import {ViewportVectors} from './viewport-vectors.js'
import {BusinessLayers,makeBusinessTileLayer} from './business-layer.js'
import {readLayerFeatures} from './geojson-layer.js'

const xyz:BusinessSourceDefinition={id:'imagery',name:'影像',kind:'xyz',url:'http://127.0.0.1:8080/t/{z}/{x}/{y}.png'}
const wms:BusinessSourceDefinition={id:'land',name:'地块',kind:'wms',url:'https://gis.example/ogc/wms',layers:'survey:parcels',version:'1.3.0'}
const wmts:BusinessSourceDefinition={id:'land-grid',name:'地块切片',kind:'wmts',url:'https://gis.example/ogc/wmts',
  layer:'a:b',style:'default',matrixSet:'WebMercatorQuad',matrixIds:['EPSG:3857:0','EPSG:3857:1','EPSG:3857:2']}
type DocLayer=MapSessionSnapshot['layers'][number]
function setup(){
  const basemap=new TileLayer({});basemap.set('id','base')
  const layers=new Collection<BaseLayer>([basemap])
  const map={getLayers:()=>layers,addLayer:(l:BaseLayer)=>layers.push(l),removeLayer:(l:BaseLayer)=>layers.remove(l)} as unknown as OlMap
  const data=parseFeatureCollection({type:'FeatureCollection',features:['1',1,false,'other'].map((v,i)=>({
    type:'Feature',id:i,properties:{geometry:v},geometry:{type:'Point',coordinates:[i,2]},
  }))})
  const features=readLayerFeatures(data,'v')
  const vector=new VectorLayer({source:new VectorSource({features})})
  vector.setProperties({id:'v',managed:true});layers.push(vector)
  const record={summary:{id:'v',name:'vector',type:'geojson',featureCount:4,visible:true} as MapLayerSummary,
    layer:vector,style:{color:'#222222'} as DocLayer['style']}
  const style=(color:string)=>new Style({fill:new Fill({color})})
  const business=new BusinessLayers(map,{getVector:id=>id==='v'?record:undefined,baseStyle:(_r,s)=>style(s.color!),colorStyle:color=>style(color)})
  const doc=():DocLayer=>({id:'v',name:'vector',type:'geojson',visible:vector.getVisible(),style:record.style,data})
  return {map,layers,business,vector,record,features,doc}
}
function request(def:BusinessSourceDefinition):URL{
  const source=makeBusinessTileLayer(def).getSource() as TileImage
  const url=source.getTileUrlFunction().call(source,[2,1,2],1,getProjection('EPSG:3857')!)
  expect(url).toBeTruthy()
  return new URL(url!)
}
describe('trusted business sources',()=>{
  it('uses XYZ and TMS coordinates and the advertised WMTS matrix id, row and column',()=>{
    expect(request(xyz).pathname).toBe('/t/2/1/2.png')
    expect(request({...xyz,url:xyz.url.replace('{y}','{-y}')}).pathname).toBe('/t/2/1/1.png')
    const q=Object.fromEntries([...request(wmts).searchParams].map(([k,v])=>[k.toUpperCase(),v]))
    expect(q).toMatchObject({SERVICE:'WMTS',REQUEST:'GetTile',TILEMATRIXSET:'WebMercatorQuad',TILEMATRIX:'EPSG:3857:2',TILEROW:'2',TILECOL:'1',LAYER:'a:b',STYLE:'default'})
  })
  it.each(['1.3.0','1.1.1'] as const)('produces standards-correct tiled WMS %s requests',version=>{
    const q=request({...wms,version}).searchParams
    expect(q.get('REQUEST')).toBe('GetMap')
    expect(q.get('LAYERS')).toBe('survey:parcels');expect(q.get('WIDTH')).toBe('256')
    expect(q.get(version==='1.1.1'?'SRS':'CRS')).toBe('EPSG:3857')
    expect(q.get(version==='1.3.0'?'SRS':'CRS')).toBeNull()
    expect(q.get('BBOX')!.split(',').map(Number).every(Number.isFinite)).toBe(true)
  })
  it('replaces the entire catalog atomically, exposes public descriptors only, rejects arbitrary endpoints in commands',()=>{
    const {business}=setup()
    business.configure([xyz,wms,wmts])
    const list=()=>business.execute('list_business_sources',{})
    expect(list()).toEqual([xyz,wms,wmts].map(({id,name,kind})=>({id,name,kind})))
    for(const bad of [
      [{...xyz,url:'data:image/png;base64,abc'}],[{...xyz,url:'https://user:pass@host/t/{z}/{x}/{y}'}],
      [{...xyz,url:xyz.url+'?token=x'}],[{...xyz,url:'//external/t/{z}/{x}/{y}'}],
      [{...xyz,url:'https://{z}.test/t/{x}/{y}'}],[{...xyz,url:'https://tiles.test/t/{x}/{y}'}],
      [{...wms,token:'secret'}],[{...wms,layers:'first,second',styles:'style'}],[{...wmts,matrixIds:['0','0']}],[xyz,xyz],
    ])expect(()=>business.configure(bad)).toThrow()
    expect(list()).toHaveLength(3)
    expect(()=>business.execute('add_business_layer',{sourceId:'imagery',url:xyz.url})).toThrow()
    expect(()=>business.execute('add_business_layer',{sourceId:'unlisted'})).toThrow(/Unknown/)
    expect(()=>business.execute('add_business_layer',{sourceId:'imagery',id:'v'})).toThrow(/exists/)
  })
  it('keeps order/opacity/visible state and an unresolved source ID without persisting an endpoint; removal is explicit',()=>{
    const {layers,business,doc,record}=setup()
    business.configure([xyz,wms])
    business.execute('add_business_layer',{sourceId:'imagery',id:'r'})
    business.execute('add_business_layer',{sourceId:'land',id:'r2'})
    business.execute('move_layer',{id:'r2',index:0})
    business.execute('move_layer',{id:'v',index:2})
    expect(layers.getArray().map(l=>l.get('id'))).toEqual(['base','r2','r','v'])
    const pre=layers.getArray().slice()
    expect(()=>business.execute('move_layer',{id:'v',index:3})).toThrow(/index/)
    expect(layers.getArray()).toEqual(pre)
    business.execute('set_layer_opacity',{id:'r',opacity:0})
    business.execute('set_layer_opacity',{id:'v',opacity:0.4})
    business.execute('set_layer_visibility',{id:'r2',visible:false})
    const docs=business.joinSnapshots([doc()])
    expect(docs.map(({id})=>id)).toEqual(['r2','r','v'])
    expect(docs[0]).toMatchObject({visible:false,sourceId:'land',data:{type:'FeatureCollection',features:[]}})
    expect(docs[1]).toMatchObject({visible:true,opacity:0,sourceId:'imagery'})
    expect(docs[2]).toMatchObject({visible:true,opacity:0.4})
    expect(JSON.stringify(docs)).not.toMatch(/https?:|8080|ogc\/wms/)
    expect(business.joinSummaries([record.summary]).map(r=>r.id)).toEqual(['r2','r','v'])
    business.clearRasters();business.configure([])
    const restored=business.prepareRaster(docs[1]!)
    expect(restored.layer.getSource()).toBeNull();business.attachRaster(restored)
    expect(business.joinSnapshots([doc()]).find(r=>r.id==='r')).toEqual(docs[1])
    business.execute('remove_layer',{id:'r'});expect(business.hasRaster('r')).toBe(false)
  })
  it('categorizes by exact business attribute (including geometry as a property), caches styles and resets base color',()=>{
    const {business,record,vector,features}=setup()
    const rule={field:'geometry',categories:[{value:1,color:'#110000'},{value:'1',color:'#001100'},{value:false,color:'#000011'}],fallback:'#eeeeee'}
    business.execute('set_layer_field_style',{id:'v',fieldStyle:rule})
    const paint=()=>features.map(f=>{
      const result=vector.getStyleFunction()!(f,1)
      return (Array.isArray(result)?result[0]:result)?.getFill()?.getColor()
    })
    expect(paint()).toEqual(['#001100','#110000','#000011','#eeeeee'])
    expect(vector.getStyleFunction()!(features[0]!,1)).toBe(vector.getStyleFunction()!(features[0]!,1))
    expect(record.style.fieldStyle).toEqual(rule)
    rule.categories[0]!.color='#ffffff';expect(record.style.fieldStyle?.categories[0]?.color).toBe('#110000')
    expect(()=>business.execute('set_layer_field_style',{id:'v',fieldStyle:{...rule,fallback:'red'}})).toThrow()
    expect(paint()).toEqual(['#001100','#110000','#000011','#eeeeee'])
    business.execute('set_layer_field_style',{id:'v',fieldStyle:null})
    expect(record.style.fieldStyle).toBeUndefined()
    expect(paint()).toEqual(Array(4).fill('#222222'))
  })
  it('bounds field categories and opacity and never coerces bad inputs',()=>{
    expect(businessLayerToolSchemas.set_layer_opacity.safeParse({id:'v',opacity:'0.5'}).success).toBe(false)
    expect(businessLayerToolSchemas.set_layer_opacity.safeParse({id:'v',opacity:1.01}).success).toBe(false)
    expect(fieldStyleSchema.safeParse({field:'a',categories:[{value:1,color:'#123456'},{value:1,color:'#123457'}],fallback:'#aaaaaa'}).success).toBe(false)
    expect(fieldStyleSchema.safeParse({field:'a',categories:[{value:1,color:'#123456'}],fallback:'#aaaaaa',url:xyz.url}).success).toBe(false)
  })
})
describe('business-layer stack with remote vectors',()=>{
  it('retains exactly one configured WFS reference and its style/order/visibility/opacity after hydration',()=>{
    const {map,layers,doc,record}=setup()
    const style=(color:string)=>new Style({fill:new Fill({color})})
    let stack:BusinessLayers
    const remote=new ViewportVectors({map,camera:()=>({bounds:[112,20,114,24],zoom:10}),lookup:id=>stack.wfs(id),
      style:s=>style(s.color??'#2563eb'),changed:()=>{}})
    stack=new BusinessLayers(map,{getVector:id=>id==='v'?record:remote.get(id),addViewport:d=>remote.add(d),
      baseStyle:(_r,s)=>style(s.color??'#2563eb'),colorStyle:color=>style(color)})
    const wfs={kind:'wfs',id:'w',name:'Parcels',url:'/private-wfs',typeName:'ns:parcels'}
    stack.configure([xyz,wfs])
    stack.execute('add_business_layer',{sourceId:'imagery',id:'tile'})
    stack.execute('add_business_layer',{sourceId:'w',id:'remote'})
    expect(()=>stack.execute('add_business_layer',{sourceId:'w',id:'tile'})).toThrow(/exists/)
    expect(()=>stack.execute('add_business_layer',{sourceId:'imagery',id:'remote'})).toThrow(/exists/)
    expect(stack.hasRaster('remote')).toBe(false)
    stack.execute('move_layer',{id:'remote',index:1})
    stack.execute('set_layer_opacity',{id:'remote',opacity:0.4})
    const fieldStyle={field:'kind',categories:[{value:'park',color:'#00aa22'}],fallback:'#808080'}
    stack.execute('set_layer_field_style',{id:'remote',fieldStyle})
    remote.get('remote')!.layer.setVisible(false)
    const save=()=>parseSessionSnapshot({version:1,view:{center:[113,22],zoom:10,rotation:0},layers:stack.joinSnapshots([doc(),...remote.documents()])})
    const saved=save()
    expect(saved.layers.map(r=>r.id)).toEqual(['v','remote','tile'])
    expect(saved.layers[1]).toEqual({id:'remote',name:'Parcels',type:'remote-vector',sourceId:'w',visible:false,opacity:.4,
      style:{fieldStyle},data:{type:'FeatureCollection',features:[]}})
    expect(JSON.stringify(saved)).not.toMatch(/private-wfs|ns:parcels|viewport/)
    const live=stack.joinSummaries([record.summary,...remote.summaries()])
    expect(live.map(r=>r.id)).toEqual(['v','remote','tile'])
    expect(live[1]).toMatchObject({opacity:.4,sourceId:'w',fieldStyle,featureCount:null,visible:false})
    remote.clear();stack.clearRasters();stack.configure([xyz])
    // A catalog missing the WFS still restores the display settings and allows future reconfiguration.
    for(const d of saved.layers){
      if(d.type==='remote-vector'){remote.add(d);stack.applyVectorStyle(d.id)}
      if(d.type==='raster')stack.attachRaster(stack.prepareRaster(d))
    }
    expect(layers.getArray().map(l=>l.get('id'))).toEqual(['base','v','remote','tile'])
    expect(save()).toEqual(saved)
    stack.configure([xyz,wfs])
    remote.get('remote')!.layer.setVisible(true)
    stack.execute('set_layer_opacity',{id:'remote',opacity:1})
    expect(save().layers[1]).not.toHaveProperty('opacity')
    remote.clear();stack.clearRasters()
  })
})
