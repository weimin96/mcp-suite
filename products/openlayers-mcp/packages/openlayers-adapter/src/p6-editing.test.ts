import {expect,it} from 'vitest'
import Collection from 'ol/Collection.js'
import VectorSource from 'ol/source/Vector.js'
import {parseFeatureCollection} from '@openlayers-mcp/core'
import {executeBatchAttributes} from './p6-editing.js'
import {geometryVersion,propertiesOf,readLayerFeatures,replaceFeatureGeometry,writeLayerFeatures} from './geojson-layer.js'
import {executeFeatureWorkflow} from './feature-workflow.js'
function scene(attributes:(Record<string,unknown>|null)[]){
  const data=parseFeatureCollection({type:'FeatureCollection',features:attributes.map((properties,i)=>({
    type:'Feature',id:i%2?String(i):i,properties,geometry:{type:'Point',coordinates:[11,44,77,88]}
  }))})
  const features=readLayerFeatures(data,'layer')
  const source=new VectorSource({features:new Collection(features)})
  const targets=features.map(f=>({featureId:f.getId()!,expectedRevision:geometryVersion(f)}))
  const params={layerId:'layer',targets}
  const preview=(raw:Record<string,unknown>)=>executeBatchAttributes('preview_batch_attributes',{...params,...raw},source)
  const apply=(raw:Record<string,unknown>)=>executeBatchAttributes('apply_batch_attributes',{...params,...raw},source)
  return {data,source,features,targets,preview,apply}
}
it('previews exact null vs missing changes, publishes a batch to observers atomically, preserves WGS84/IDs and unrelated attributes',()=>{
  const {data,features,preview,apply}=scene([{name:'a',other:1,remove:null},null])
  const original=writeLayerFeatures(features)
  const patch={set:JSON.parse('{"__proto__":"literal","name":null}'),unset:['remove']}
  const observed:unknown[]=[]
  features[0]!.on('change',()=>observed.push(propertiesOf(features[1]!)?.name))
  const before=features.map(geometryVersion)
  const diff=preview(patch)
  expect(diff).toMatchObject({matched:2,changed:2,applied:false,truncated:false})
  expect(diff.rows[1]?.changes).toContainEqual({field:'name',before:{present:false},after:{present:true,value:null}})
  expect(diff.rows[0]?.changes).toContainEqual({field:'remove',before:{present:true,value:null},after:{present:false}})
  expect(writeLayerFeatures(features)).toEqual(original);expect(features.map(geometryVersion)).toEqual(before)
  expect(observed).toEqual([])
  expect(apply(patch)).toEqual({...diff,applied:true})
  expect(observed).toEqual([null])
  expect(features.every((f,i)=>geometryVersion(f)!==before[i])).toBe(true)
  const after=writeLayerFeatures(features)
  expect(after.features.map(f=>[f.id,f.geometry])).toEqual(data.features.map(f=>[f.id,f.geometry]))
  expect(after.features[0]!.properties).toEqual(JSON.parse('{"__proto__":"literal","name":null,"other":1}'))
  expect(()=>apply(patch)).toThrow(/changed/)
})
it('rejects stale, missing, repeated, aliased or oversized final targets before any feature changes',()=>{
  const {features,targets,apply,preview}=scene([{x:1},{x:2,huge:'z'.repeat(1024*1024)}])
  const original=writeLayerFeatures(features), revisions=features.map(geometryVersion)
  for(const ts of [[targets[0],{...targets[1],expectedRevision:crypto.randomUUID()}],
    [targets[0],{...targets[1],featureId:1}], [targets[0],targets[0]], targets]){
    for(const action of [apply,preview])expect(()=>action({set:{x:null},targets:ts})).toThrow()
  }
  expect(features.map(geometryVersion)).toEqual(revisions)
  expect(writeLayerFeatures(features)).toEqual(original)
  expect(()=>apply({unset:['hi'],set:{hi:0}})).toThrow(/distinct/)
  expect(()=>apply({set:{n:NaN}})).toThrow(/JSON/)
})
it('retains revision for unchanged features, compares deep JSON objects independent of key order and bounds large diffs',()=>{
  const {features,apply}=scene([{x:{a:1,b:2}},{x:{b:2,a:1}},{x:0,blob:'large'.repeat(5000)}])
  const before=features.map(geometryVersion)
  const result=apply({set:{x:{a:1,b:2}},unset:['blob']})
  expect(result).toMatchObject({matched:3,changed:1,truncated:true,rows:[{featureId:2}]})
  expect(result.rows[0]?.changes.find(c=>c.field==='blob')?.before).toEqual({present:true,omittedBytes:25002})
  expect(features.slice(0,2).map(geometryVersion)).toEqual(before.slice(0,2))
  expect(geometryVersion(features[2]!)).not.toBe(before[2])
  const many=scene(Array.from({length:26},()=>null))
  const report=many.preview({set:{q:4}})
  expect(report).toMatchObject({matched:26,changed:26,truncated:true});expect(report.rows).toHaveLength(20)
})
it('restores domain records and exact revision tokens even if an application change listener throws',()=>{
  const {features,apply}=scene([{a:1},{a:2}])
  const before=writeLayerFeatures(features),revisions=features.map(geometryVersion)
  features[0]!.on('change',()=>{throw Error('observer failed')})
  expect(()=>apply({set:{a:99}})).toThrow(/observer failed/)
  expect(writeLayerFeatures(features)).toEqual(before);expect(features.map(geometryVersion)).toEqual(revisions)
})
it('blocks invalid new edits without rewriting imported historical geometries or updating their revisions',()=>{
  const bowtie={type:'Polygon',coordinates:[[[0,0,3],[2,2,4],[0,2,5],[2,0,6],[0,0,3]]]}
  const valid={type:'Polygon',coordinates:[[[0,0,3],[2,0,4],[2,2,5],[0,0,3]]]}
  const data=parseFeatureCollection({type:'FeatureCollection',features:[{type:'Feature',id:'old',geometry:bowtie,properties:{}}]})
  const features=readLayerFeatures(data,'layer'),feature=features[0]!,revision=geometryVersion(feature)
  const source=new VectorSource({features:new Collection(features)})
  expect(writeLayerFeatures(features)).toEqual(data)
  expect(()=>replaceFeatureGeometry(feature,revision,bowtie)).toThrow(/self_intersection/)
  expect(()=>executeFeatureWorkflow('insert_feature',{layerId:'layer',feature:{...data.features[0],id:'new'}},source)).toThrow(/self_intersection/)
  expect(source.getFeatures()).toHaveLength(1);expect(geometryVersion(feature)).toBe(revision)
  expect(writeLayerFeatures(features)).toEqual(data)
  replaceFeatureGeometry(feature,revision,valid)
  expect(writeLayerFeatures(features).features[0]?.geometry).toEqual(valid)
})
