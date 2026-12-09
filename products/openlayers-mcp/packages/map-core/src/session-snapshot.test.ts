import { describe, expect, it } from 'vitest'
import { MAX_SESSION_SNAPSHOT_BYTES, parseSessionSnapshot } from './index.js'

const sample=(props:Record<string,unknown>)=>({version:1,view:{center:[0,0],zoom:0,rotation:0},layers:[{
  id:'l',name:'',type:'geojson',visible:true,style:{},data:{type:'FeatureCollection',features:[
    {type:'Feature',id:'id',properties:props,geometry:null},
  ]},
}]})
describe('session snapshot guardrails',()=>{
  it('rejects non-JSON, overdeep, cyclic and oversized attribute values',()=>{
    let deep:unknown=null; for(let n=0;n<65;n++) deep={child:deep}
    const circular:Record<string,unknown>={}; circular.self=circular
    for(const bad of [deep,circular,Infinity,undefined,new Date(),1n,'x'.repeat(MAX_SESSION_SNAPSHOT_BYTES+1)]) {
      expect(()=>parseSessionSnapshot(sample({v:bad}))).toThrow(/snapshot/)
    }
  })
  it('rejects huge layer counts and unclosed polygons before persistence',()=>{
    const s=sample({})
    expect(()=>parseSessionSnapshot({...s,layers:Array(257).fill(s.layers[0])})).toThrow(/256/)
    const data={type:'FeatureCollection',features:[{type:'Feature',id:1,geometry:{type:'Polygon',coordinates:[[[0,0],[1,0],[1,1],[0,1]]]}}]}
    expect(()=>parseSessionSnapshot({...s,layers:[{...s.layers[0],data}]})).toThrow(/WGS84/)
  })
  it('does not coerce or strip legitimate domain fields or attributes',()=>{
    const s=sample(JSON.parse('{"__proto__":{"label":"attribute"},"geometry":"domain property"}'))
    expect(parseSessionSnapshot(s)).toBe(s)
  })
})
