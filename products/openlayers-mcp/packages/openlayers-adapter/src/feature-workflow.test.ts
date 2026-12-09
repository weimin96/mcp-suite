import {describe,it,expect} from 'vitest'
import Collection from 'ol/Collection.js'
import VectorSource from 'ol/source/Vector.js'
import {parseFeatureCollection} from '@openlayers-mcp/core'
import {featureWorkflowSchemas, type FeatureWorkflowTool} from '@openlayers-mcp/contracts'
import {readLayerFeatures,readFeatureGeometry,replaceFeatureGeometry,writeLayerFeatures} from './geojson-layer.js'
import {executeFeatureWorkflow,featureAt,selectedGeoJson} from './feature-workflow.js'

const F=(id:string|number,x=0,properties:unknown={})=>({type:'Feature',id,geometry:{type:'Point',coordinates:[x,1]},properties})
const make=(rows:unknown[])=>{
  const source=new VectorSource({features:new Collection(readLayerFeatures(parseFeatureCollection({type:'FeatureCollection',features:rows}),'survey'))})
  const run=(action:FeatureWorkflowTool,p:Record<string,unknown>={})=>executeFeatureWorkflow(action,{layerId:'survey',...p},source)
  const query=(p:Record<string,unknown>={})=>run('query_features',p) as {rows:{featureId:number|string;properties:Record<string,unknown>|null;revision:string}[];total:number;nextOffset:number|null}
  const read=(featureId:string|number)=>run('get_feature',{featureId}) as {revision:string;feature:ReturnType<typeof F>}
  return {run,query,read,source}
}
describe('feature workflow',()=>{
  it('paginates deterministically across source ordering with typed filtering, explicit field masks, missing versus null and exact bbox intersection',()=>{
    const {query}=make([F('x',10,{tag:null,score:2}),F(10,0,{tag:'Alpha',score:10}),F(2,1,{tag:'alPHabet',score:2}),
      F('a',0,{tag:true}),F('b',0,{}),{type:'Feature',id:'p',geometry:{type:'Polygon',coordinates:[[[0,0],[10,0],[0,10],[0,0]]]},properties:null}])
    expect(query({limit:3}).rows.map(r=>r.featureId)).toEqual([2,10,'a'])
    expect(query({offset:3,limit:3,fields:[]}).rows.map(r=>[r.featureId,r.properties])).toEqual([['b',{}],['p',{}],['x',{}]])
    expect(query({limit:2}).nextOffset).toBe(2)
    expect(query({offset:5,limit:1}).nextOffset).toBeNull()
    expect(query({bbox:[8,8,9,9]}).rows).toEqual([]) // intersects polygon bounds, not its shape
    expect(query({bbox:[0,0,2,2],filter:{field:'tag',op:'contains',value:'PHa'}}).rows.map(r=>r.featureId)).toEqual([2,10])
    expect(query({filter:{field:'tag',op:'eq',value:null}}).rows.map(r=>r.featureId)).toEqual(['x'])
    expect(query({filter:{field:'score',op:'gte',value:3},fields:['score']}).rows[0]?.properties).toEqual({score:10})
    expect(query({filter:{field:'score',op:'eq',value:'2'}}).total).toBe(0)
    expect(query({filter:{field:'toString',op:'exists'}}).total).toBe(0)
  })
  it('uses one revision across geometry, attributes, and delete; stale edits, ID aliases, and bad input never write',()=>{
    const {run,read,source}=make([F(0,0,{geometry:'reserved attr',layerId:true})]), original=read(0)
    const target=featureAt(source,0),g0=readFeatureGeometry(target)
    expect(g0.revision).toBe(original.revision)
    expect(()=>run('update_feature_properties',{featureId:'0',expectedRevision:g0.revision,properties:{}})).toThrow(/not found/i)
    for(const properties of [42,[],undefined]) expect(()=>run('update_feature_properties',{featureId:0,expectedRevision:g0.revision,properties})).toThrow()
    expect(read(0)).toEqual(original)
    const properties=JSON.parse('{"geometry":"河","__proto__":"允许的字段","constructor":0,"layerId":5}')
    run('update_feature_properties',{featureId:0,expectedRevision:g0.revision,properties})
    const updated=read(0)
    expect(updated.feature.properties).toEqual(properties);expect(updated.feature.geometry).toEqual(original.feature.geometry)
    expect(updated.revision).not.toBe(g0.revision)
    expect(()=>replaceFeatureGeometry(target,g0.revision,{type:'Point',coordinates:[1,1]})).toThrow(/changed/)
    const g1=replaceFeatureGeometry(target,updated.revision,{type:'Point',coordinates:[1,2]})
    expect(()=>run('delete_feature',{featureId:0,expectedRevision:updated.revision})).toThrow(/changed/)
    expect(run('delete_feature',{featureId:0,expectedRevision:g1.revision})).toMatchObject({deleted:true})
    run('insert_feature',{feature:F(0)})
    expect(()=>run('delete_feature',{featureId:0,expectedRevision:g1.revision})).toThrow(/changed/)
  })
  it('keeps old IDs on insert and selection order on explicit exports; never substitutes a full or partial export',()=>{
    const {run,read,source}=make([F('abc')])
    const data=F(0,2,{x:'y'})
    expect(run('insert_feature',{feature:data})).toMatchObject({featureId:0})
    expect(read(0).feature).toEqual(data)
    expect(()=>run('insert_feature',{feature:F('0')})).toThrow(/duplicate/i)
    expect(()=>run('insert_feature',{feature:F(15,181)})).toThrow(/WGS84/)
    expect(()=>executeFeatureWorkflow('insert_feature',{layerId:'survey',feature:F(15)},source,'Polygon')).toThrow(/requires Polygon/)
    expect(run('export_selected_geojson',{featureIds:[0]})).toEqual({type:'FeatureCollection',features:[data]})
    expect(()=>run('export_selected_geojson',{featureIds:[0,'gone']})).toThrow(/not found/i)
    expect(()=>selectedGeoJson(source,[0,0])).toThrow(/duplicate/i)
    expect(()=>run('export_selected_geojson',{featureIds:[]})).toThrow()
    expect(writeLayerFeatures(source.getFeatures()).features).toHaveLength(2)
  })
  it('bounds both the byte and row count of pages and individual MCP exports, with ID-only recovery',()=>{
    const {query,run,source}=make([F(1,0,{blob:'大'.repeat(230_000)}), F(2,0,{blob:'字'.repeat(230_000)}), F(3,0,{blob:'字'.repeat(400_000)})])
    expect(query({}).nextOffset).toBe(1)
    expect(()=>query({offset:2})).toThrow(/fewer fields/)
    expect(query({fields:[]}).rows).toHaveLength(3)
    expect(()=>run('export_selected_geojson',{featureIds:[1,2]})).toThrow(/limit/)
    expect(()=>run('get_feature',{featureId:3})).toThrow(/limit/)
    expect(selectedGeoJson(source,[1,2,3]).features).toHaveLength(3)
    expect(featureWorkflowSchemas.query_features.safeParse({layerId:'x',limit:201}).success).toBe(false)
  })
})
