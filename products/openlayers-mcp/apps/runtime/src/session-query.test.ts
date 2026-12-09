import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { MapSessionSnapshot, GeoJsonFeatureCollection } from '@openlayers-mcp/contracts'
import { SessionStore } from './session-store.js'

type Feature=GeoJsonFeatureCollection['features'][number]
const point=(x:number,y:number)=>({type:'Point',coordinates:[x,y]})
const feature=(id:string|number,properties:Feature['properties'],geometry:Feature['geometry']=point(1,1)):Feature =>
  ({type:'Feature',id,properties:properties??null,geometry})
const snapshot=(features:Feature[],id='data'):MapSessionSnapshot=>({version:1,view:{center:[0,0],rotation:0,zoom:0},
  layers:[{id,name:id,type:'geojson',style:{},visible:true,data:{type:'FeatureCollection',features}}]})
describe('committed SQLite layer query and aggregate',()=>{
  let dir:string, path:string, store:SessionStore
  beforeEach(()=>{dir=mkdtempSync(join(tmpdir(),'ol-query-'));path=join(dir,'maps.db');store=new SessionStore(path)})
  afterEach(()=>{store.close();rmSync(dir,{recursive:true,force:true})})
  it('orders typed IDs, pins pages to the map revision and never reads another session or a stale undo index',()=>{
    const data=snapshot([feature('b',{n:5}),feature(9,{n:2}),feature('a',{n:3}),feature(-1,{n:1})])
    store.commit('one',0,'save',data)
    const mirror=new SessionStore(path)
    try {
      const page=store.querySavedFeatures('one',{layerId:'data',limit:2})
      expect(page).toMatchObject({revision:1,total:4,nextOffset:2,offset:0})
      expect(page.rows.map(r=>r.featureId)).toEqual([-1,9])
      expect(store.querySavedFeatures('one',{layerId:'data',expectedRevision:1,offset:2}).rows.map(r=>r.featureId)).toEqual(['a','b'])
      expect(()=>store.querySavedFeatures('one',{layerId:'data',offset:2})).toThrow(/expectedRevision/)
      expect(()=>store.querySavedFeatures('two',{layerId:'data'})).toThrow(/not found/)
      mirror.commit('two',0,'save',snapshot([feature('secret',{})]))
      expect(store.querySavedFeatures('two',{layerId:'data'}).rows.map(r=>r.featureId)).toEqual(['secret'])
      mirror.commit('one',1,'replace',snapshot([feature(20,{v:3})]))
      expect(()=>store.querySavedFeatures('one',{layerId:'data',offset:2,expectedRevision:1})).toThrow(expect.objectContaining({code:'REVISION_CONFLICT',currentRevision:2}))
      expect(store.querySavedFeatures('one',{layerId:'data'}).rows).toHaveLength(1)
      mirror.moveHistory('one',2,'undo','undo')
      expect(store.querySavedFeatures('one',{layerId:'data',expectedRevision:3})).toMatchObject({total:4,revision:3})
      mirror.moveHistory('one',3,'redo','redo')
      store.close();store=new SessionStore(path)
      expect(store.querySavedFeatures('one',{layerId:'data',offset:5,expectedRevision:4})).toMatchObject({rows:[],nextOffset:null,total:1})
    } finally {mirror.close()}
  })
  it('implements literal-key projection and typed filtering without SQLite/JSON-path interpolation',()=>{
    const field='a."b[]\' --', raw=JSON.parse('{"__proto__":true,"constructor":{"valid":1}}')
    store.commit('s',0,'save',snapshot([
      feature(1,{...raw,[field]:'École',flag:true,n:null,props:{a:true}}),
      feature(2,{[field]:'2',flag:1,n:2}),feature(3,{[field]:2,flag:false,n:0}),feature(4,null)]))
    const base={layerId:'data'}
    const filter=(field:string,op:string,value?:unknown)=>store.querySavedFeatures('s',{...base,fields:[],filter:value===undefined?{field,op}:{field,op,value}}).rows.map(r=>r.featureId)
    expect(filter(field,'contains','éC')).toEqual([1])
    expect(filter(field,'eq','2')).toEqual([2]);expect(filter(field,'eq',2)).toEqual([3])
    expect(filter('flag','eq',true)).toEqual([1]);expect(filter('n','eq',null)).toEqual([1])
    expect(filter('n','exists')).toEqual([1,2,3]);expect(filter('n','lt',2)).toEqual([3])
    expect(filter('n','lte',2)).toEqual([2,3]);expect(filter('n','gt',0)).toEqual([2])
    expect(filter('n','gte',2)).toEqual([2]);expect(filter('props.a','exists')).toEqual([])
    const first=store.querySavedFeatures('s',{...base,limit:1,fields:['__proto__','constructor',field],includeGeometry:true}).rows[0]!
    expect(Object.hasOwn(first.properties!,'__proto__')).toBe(true)
    expect(first.properties).toEqual({...raw,[field]:'École'});expect(first.geometry).toEqual(point(1,1))
    expect(store.querySavedFeatures('s',{...base,fields:[]}).rows.every(r=>!('geometry'in r)&&Object.keys(r.properties!).length===0)).toBe(true)
  })
  it('matches closed WGS84 envelopes (not exact geometry), ignores Z/M, includes collections and rejects false-positive R*Tree rounding',()=>{
    store.commit('s',0,'save',snapshot([
      feature('line',{}, {type:'LineString',coordinates:[[0,0],[3,3]]}),
      feature('collection',{}, {type:'GeometryCollection',geometries:[{type:'MultiPoint',coordinates:[[10.12345678,2,80,90]]}]}),
      feature('tiny',{},point(1e-50,-1e-43)),feature('empty',{}, {type:'GeometryCollection',geometries:[]}),feature('null',{},null),
    ]))
    const q=(bbox:number[])=>store.querySavedFeatures('s',{layerId:'data',bbox}).rows.map(r=>r.featureId)
    expect(q([0,3,0,3])).toEqual(['line'])
    expect(q([10.12345678,2,10.12345678,2])).toEqual(['collection'])
    expect(q([10.12345679,2,10.12345679,2])).toEqual([])
    expect(q([1e-50,-1e-43,1e-50,-1e-43])).toEqual(['tiny'])
    expect(q([-180,-90,180,90])).toEqual(['collection','line','tiny'])
    expect(()=>q([170,-1,-170,1])).toThrow(/bbox/)
  })
  it('aggregates only numeric values; counts JSON null/missing/text/boolean separately, rejects overflow and raster layers',()=>{
    const n=(v:unknown)=>({v})
    const s=snapshot([feature(0,n(-3)),feature(1,n(5.5)),feature(2,n(null)),feature(3,n(true)),
      feature(4,n('2')),feature(5,n([])),feature(6,{}),feature(7,null)])
    s.layers.push({id:'base',type:'raster',name:'base',visible:true,style:{},sourceId:'osm',data:{type:'FeatureCollection',features:[]}})
    store.commit('s',0,'base',s)
    const base={layerId:'data',field:'v'}
    expect(store.aggregateSavedFeatures('s',base)).toEqual({...base,revision:1,matchedCount:8,numericCount:2,missingCount:2,
      nullCount:1,nonNumericCount:3,min:-3,max:5.5,sum:2.5,mean:1.25})
    expect(store.aggregateSavedFeatures('s',{...base,bbox:[0,0,0,0]})).toMatchObject({matchedCount:0,numericCount:0,min:null,max:null,sum:null,mean:null})
    expect(store.aggregateSavedFeatures('s',{...base,filter:{field:'v',op:'eq',value:'2'}})).toMatchObject({matchedCount:1,nonNumericCount:1,min:null})
    expect(()=>store.aggregateSavedFeatures('s',{...base,layerId:'base'})).toThrow(/vector/)
    store.commit('s',1,'overflow',snapshot([feature(1,n(1e308)),feature(2,n(1e308))]))
    expect(()=>store.aggregateSavedFeatures('s',base)).toThrow(/finite/)
  })
  it('caps UTF-8 bytes across rows, including geometry, without stranding the pagination cursor',()=>{
    const body='图'.repeat(205_000)
    store.commit('s',0,'base',snapshot([feature(1,{body}),feature(2,{body}),feature(3,{body:body+body})]))
    const base={layerId:'data'}
    expect(store.querySavedFeatures('s',base)).toMatchObject({nextOffset:1})
    expect(store.querySavedFeatures('s',{...base,offset:1,expectedRevision:1})).toMatchObject({nextOffset:2})
    expect(()=>store.querySavedFeatures('s',{...base,offset:2,expectedRevision:1})).toThrow(/1 MiB/)
    expect(store.querySavedFeatures('s',{...base,fields:[]})).toMatchObject({total:3,nextOffset:null})
    expect(()=>store.querySavedFeatures('s',{...base,limit:201})).toThrow(/Invalid/)
    const coords=Array.from({length:60_000},()=>[1.123456789,2.123456789])
    store.commit('s',1,'line',snapshot([feature('big',{}, {type:'LineString',coordinates:coords})]))
    expect(()=>store.querySavedFeatures('s',{...base,includeGeometry:true})).toThrow(/1 MiB/)
    expect(store.querySavedFeatures('s',base).rows[0]).toEqual({featureId:'big',geometryType:'LineString',properties:{}})
  })
  it('pages and aggregates a 12,000-feature committed layer without calling load() or requiring a Viewer',()=>{
    const count=12_000
    store.commit('large',0,'whole',snapshot(Array.from({length:count},(_,i)=>feature(i,{rank:i},point(i%100,Math.floor(i/100)%80)))))
    const load=vi.spyOn(store,'load').mockImplementation(()=>{throw new Error('Unexpected full snapshot load')})
    const base={layerId:'data',fields:['rank'],expectedRevision:1,limit:8}
    expect(store.querySavedFeatures('large',{...base,offset:11_997}).rows.map(r=>r.featureId)).toEqual([11997,11998,11999])
    expect(store.aggregateSavedFeatures('large',{layerId:'data',field:'rank',bbox:[5,20,5,20]})).toMatchObject({matchedCount:2,numericCount:2,sum:12010})
    expect(load).not.toHaveBeenCalled()
  })
})
