import {describe,expect,it} from 'vitest'
import {analysisWorkflowSchema,type MapSessionSnapshot} from '@openlayers-mcp/contracts'
import {executeAnalysisWorkflow} from './analysis-workflow.js'

const at=(id:string|number,x:number,y:number,p:object={})=>({type:'Feature',id,geometry:{type:'Point',coordinates:[x,y]},properties:p})
const layer=(id:string,features:unknown[])=>({id,type:'geojson',name:id,visible:true,style:{},data:{type:'FeatureCollection',features}})
const s={version:1,view:{center:[0,0],zoom:4,rotation:0},layers:[
  layer('sites',[at('a',1,1,{value:5,other:'not returned'}),at('hole',2,2,{value:10}),at(1,0,0,{value:null})]),
  layer('zones',[{type:'Feature',id:'z',geometry:{type:'Polygon',coordinates:[
    [[0,0],[4,0],[4,4],[0,4],[0,0]],[[1.5,1.5],[1.5,2.5],[2.5,2.5],[2.5,1.5],[1.5,1.5]]]},properties:{name:'district'}}]),
  layer('settlements',[at(1,179.75,0),at('1',-20,70)]),
  layer('hubs',[at('z',-179.75,0),at('7',-21,70),at(7,-21,70)]),
  {...layer('remote',[]),type:'remote-vector',sourceId:'wfs'}
]} as MapSessionSnapshot
const ref=(layer:string)=>({layer})
const execute=(steps:unknown[],map=s)=>executeAnalysisWorkflow(analysisWorkflowSchema.parse({name:'test',schemaVersion:1,steps}),map)
describe('bounded GIS recipes over complete WGS84 input',()=>{
  it('joins exact geometry including boundaries, excludes holes and only exports requested attributes',()=>{
    const step={op:'spatial_join',id:'pairs',source:ref('sites'),zones:ref('zones'),sourceFields:['value'],zoneFields:['name']}
    const r=execute([step]);expect(r.result.features.map(f=>f.properties)).toEqual([
      {sourceId:'a',zoneId:'z',source_value:5,zone_name:'district'},{sourceId:1,zoneId:'z',source_value:null,zone_name:'district'}])
    const grouped=execute([step,{op:'zonal_summary',id:'count',zones:ref('zones'),source:{step:'pairs'},field:'source_value',groupBy:'zone_name'}])
    expect(grouped.result.features[0]?.properties).toMatchObject({count:2,numeric:{sum:5,missing:1},groups:[{value:'district',count:2}]})
  })
  it('great-circle point distance crosses the date line and selects typed-ID ties deterministically; max is in meters',()=>{
    const step={id:'closest',op:'nearest',source:ref('settlements'),target:ref('hubs')}
    const r=execute([step]).result.features
    expect(r.map(f=>f.properties?.targetId)).toEqual(['z',7])
    expect(r[0]!.properties?.distanceMeters).toBeCloseTo(55_597.54,0)
    expect(r[1]!.properties?.distanceMeters).toBeCloseTo(38_030.53,0)
    expect(execute([{...step,maxDistanceMeters:50000}]).result.features.map(f=>f.id)).toEqual(['1'])
  })
  it('rejects forward/duplicate steps, remote sources on either side, oversized work and unsupported nearest geometry',()=>{
    const step={id:'a',op:'nearest',source:ref('sites'),target:ref('hubs')}
    for(const steps of [[{...step,source:{step:'a'}}],[step,step],[{...step,target:ref('remote')}],[{...step,source:ref('remote')}],
      [step,{id:'bad',op:'spatial_join',source:{step:'a'},zones:ref('remote')}],[{...step,target:ref('zones')}]]){
      expect(()=>execute(steps)).toThrow()
    }
    const many=Array.from({length:325},(_,i)=>at(i,i/100,0))
    expect(()=>execute([step],{...s,layers:[layer('sites',many),layer('hubs',many)]} as MapSessionSnapshot)).toThrow(/100000/)
  })
  it('supports real buffer and polygon overlay intersections feeding zonal summaries without mutating inputs',()=>{
    const before=JSON.stringify(s)
    const nearestZone=execute([{id:'cover',op:'buffer',source:ref('sites'),featureId:'a',distanceMeters:5000},
      {id:'service',op:'clip',source:{step:'cover'},featureId:'a',target:ref('zones'),targetFeatureId:'z'},
      {id:'summary',op:'zonal_summary',source:ref('sites'),zones:{step:'service'},field:'value'}])
    expect(nearestZone.result.features[0]!.properties).toMatchObject({count:1,numeric:{sum:5}})
    expect(JSON.stringify(s)).toEqual(before)
  })
})
