import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { MapSessionSnapshot } from '@openlayers-mcp/contracts'
import { MapCommandBroker } from './command-broker.js'
import { SessionStore } from './session-store.js'

const box=(x:number,y:number,w:number)=>({type:'Polygon',coordinates:[[[x,y],[x+w,y],[x+w,y+w],[x,y+w],[x,y]]]})
const base:MapSessionSnapshot={version:1,view:{center:[3,3],zoom:9,rotation:0},layers:[
  {id:'a',name:'A',type:'geojson',visible:false,style:{},data:{type:'FeatureCollection',features:[
    {type:'Feature',id:1,geometry:box(0,0,2),properties:{privateSourceField:'not copied'}},
    {type:'Feature',id:'b',geometry:box(1,1,2),properties:null},
  ]}},
]}
const input={outputLayerId:'analysis',name:'Buffer 100 m',expectedRevision:1,
  analysis:{tool:'buffer_feature',params:{layerId:'a',featureId:1,distance:100,unit:'meters'}}}
describe('save_analysis_layer — authoritative edits over real SQLite, without a Viewer',()=>{
  let root:string, path:string, store:SessionStore, broker:MapCommandBroker
  beforeEach(()=>{
    root=mkdtempSync(join(tmpdir(),'ol-spatial-result-')); path=join(root,'sessions.db')
    store=new SessionStore(path); broker=new MapCommandBroker({store})
    store.commit('here',0,'source',base)
  })
  afterEach(async()=>{await broker.close(); store.close(); rmSync(root,{recursive:true,force:true})})
  it('persists an independently exportable real buffer, keeps source attributes private, survives restart, undo and redo',async()=>{
    const out=await broker.send('here','save_analysis_layer',input)
    expect(out).toMatchObject({created:true,layerId:'analysis',featureId:'result-1',featureCount:1,revision:2})
    const shape=await broker.send('here','buffer_feature',input.analysis.params) as {geometry:unknown}
    const exported=await broker.send('here','export_layer_geojson',{id:'analysis'})
    expect(exported).toEqual({type:'FeatureCollection',features:[{type:'Feature',id:'result-1',geometry:shape.geometry,
      properties:{_olAnalysis:{schemaVersion:1,tool:input.analysis.tool,params:input.analysis.params,
        createdAt:expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/),sourceRevision:1}}}]})
    expect(store.load('here').snapshot?.layers[0]).toEqual(base.layers[0])
    expect(store.load('elsewhere').snapshot).toBeNull()
    await broker.close(); store.close(); store=new SessionStore(path); broker=new MapCommandBroker({store})
    expect(await broker.send('here','export_layer_geojson',{id:'analysis'})).toEqual(exported)
    expect(broker.moveHistory('here','undo',2)).toMatchObject({revision:3})
    expect(store.load('here').snapshot).toEqual(base)
    expect(broker.moveHistory('here','redo',3)).toMatchObject({revision:4})
    expect(await broker.send('here','export_layer_geojson',{id:'analysis'})).toEqual(exported)
  })
  it('computes both clip and directed overlay instead of accepting caller geometry',async()=>{
    const clip={tool:'clip_feature',params:{layerId:'a',featureId:1,polygon:box(1,1,1)}}
    const overlay={tool:'overlay_features',params:{layerId:'a',featureId:1,otherLayerId:'a',otherFeatureId:'b',operation:'difference'}}
    for(const [index,analysis] of [clip,overlay].entries()){
      const id='result-'+index, expectedRevision=index+1
      await broker.send('here','save_analysis_layer',{...input,expectedRevision,outputLayerId:id,analysis})
      const layer=store.load('here').snapshot!.layers.at(-1)!
      expect(layer.id).toBe(id)
      const reference=await broker.send('here',index===0?'clip_feature':'overlay_features',analysis.params) as {geometry:unknown}
      expect(layer.data.features[0]!.geometry).toEqual(reference.geometry)
      expect(layer.data.features[0]!.properties?._olAnalysis).toMatchObject({...analysis,sourceRevision:expectedRevision})
    }
  })
  it('does not create empty layers or undo entries for disjoint clips and zero-area contacts',async()=>{
    for(const polygon of [box(4,4,1),box(2,0,1)]){
      const out=await broker.send('here','save_analysis_layer',{...input,analysis:{tool:'clip_feature',
        params:{layerId:'a',featureId:1,polygon}}})
      expect(out).toEqual({created:false,reason:'empty',revision:1})
    }
    expect(store.load('here')).toMatchObject({revision:1,snapshot:base})
  })
  it('rejects collisions, lost races, cross-session references, wrong typed IDs and invalid parameters without writing',async()=>{
    for(const invalid of [
      {outputLayerId:'a'},{outputLayerId:'ui-drawings'},{name:'  '},{expectedRevision:0},
      {analysis:{tool:'buffer_feature',params:{...input.analysis.params,featureId:'1'}}},
      {analysis:{tool:'buffer_feature',params:{...input.analysis.params,distance:0}}},
      {analysis:{tool:'buffer_feature',params:{...input.analysis.params,layerId:'missing'}}},
      {sessionId:'other'},
    ]) await expect(broker.send('here','save_analysis_layer',{...input,...invalid})).rejects.toThrow()
    await expect(broker.send('other','save_analysis_layer',{...input,expectedRevision:0})).rejects.toThrow()
    expect(store.status('here').revision).toBe(1)
    await broker.send('here','save_analysis_layer',input)
    await expect(broker.send('here','save_analysis_layer',{...input,outputLayerId:'stale'})).rejects.toThrow(/stale/i)
    await expect(broker.send('here','save_analysis_layer',{...input,expectedRevision:2})).rejects.toThrow(/already exists/i)
    expect(store.status('here').revision).toBe(2)
  })
  it('refuses an analysis result beyond the document layer limit atomically',async()=>{
    const extra=Array.from({length:255},(_,i)=>({...base.layers[0]!, id:'extra-'+i}))
    const full={...base,layers:[...base.layers,...extra]}
    store.commit('here',1,'fill',full)
    await expect(broker.send('here','save_analysis_layer',{...input,expectedRevision:2})).rejects.toThrow(/256/)
    expect(store.load('here')).toMatchObject({revision:2,snapshot:full})
  })
  it('when persistence is disabled does not dispatch ephemeral writes to the Viewer',async()=>{
    const transient=new MapCommandBroker()
    try{ await expect(transient.send('here','save_analysis_layer',input)).rejects.toThrow(/persist|durable|sqlite/i) }
    finally{ await transient.close() }
  })
})
