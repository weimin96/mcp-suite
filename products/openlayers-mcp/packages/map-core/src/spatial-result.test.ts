import { expect, it } from 'vitest'
import type { MapSessionSnapshot } from '@openlayers-mcp/contracts'
import { prepareSpatialResult } from './spatial-result.js'

const scene:MapSessionSnapshot={version:1,view:{center:[0,0],rotation:0,zoom:7},layers:[
  {id:'area',name:'study area',type:'geojson',visible:false,style:{},
    data:{type:'FeatureCollection',features:[{type:'Feature',id:'7',properties:null,
      geometry:{type:'Polygon',coordinates:[[[0,0],[2,0],[2,2],[0,2],[0,0]]]}}]}},
]}
const req={outputLayerId:'out',name:'Named result',expectedRevision:8,
  analysis:{tool:'buffer_feature',params:{layerId:'area',featureId:'7',distance:1,unit:'meters'}}}
it('records typed, validated parameters and a UTC timestamp without touching the source document',()=>{
  const original=structuredClone(scene), input=structuredClone(req)
  const {snapshot}=prepareSpatialResult(scene,8,input,new Date('2026-02-07T12:34:56Z'))
  const feature=snapshot!.layers[1]!.data.features[0]!
  expect(feature.properties).toEqual({_olAnalysis:{tool:'buffer_feature',schemaVersion:1,params:req.analysis.params,
    sourceRevision:8,createdAt:'2026-02-07T12:34:56.000Z'}})
  input.analysis.params.distance=2
  expect(feature.properties!._olAnalysis).toMatchObject({params:{distance:1}})
  expect(scene).toEqual(original)
})
it('applies the payload budget to geometry plus provenance before producing a candidate commit',()=>{
  // Mask fits inside the 4,096-vertex input and 256 KiB geometry budget on its
  // own. Storing both its exact clip parameters and area would exceed 256 KiB.
  const ring=Array.from({length:4050},(_,i)=>{
    const t=i*2*Math.PI/4050
    return [1+0.6*Math.cos(t),1+0.6*Math.sin(t)]
  })
  ring.push(ring[0]!)
  const polygon={type:'Polygon',coordinates:[ring]}
  expect(new TextEncoder().encode(JSON.stringify(polygon)).length).toBeLessThan(256*1024)
  expect(()=>prepareSpatialResult(scene,8,{...req,analysis:{tool:'clip_feature',
    params:{layerId:'area',featureId:'7',polygon}}})).toThrow(/including provenance exceeds 256 KiB/)
  expect(scene.layers).toHaveLength(1)
})
