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

  it('persists only an opaque catalog reference for remote layers, alongside legacy vector data',()=>{
    const legacy=sample({label:'original'})
    const remote={id:'roads',name:'Roads',type:'remote-vector',visible:true,opacity:0.5,sourceId:'catalog:roads',
      style:{fieldStyle:{field:'class',categories:[{value:'A',color:'#aa0022'}],fallback:'#000044'}},data:{type:'FeatureCollection',features:[]}}
    expect(parseSessionSnapshot({...legacy,layers:[...legacy.layers,remote]}).layers[1]).toEqual(remote)
    for(const invalid of [{sourceId:'https://private.example/data'},{sourceId:undefined},{url:'https://invalid.test'},
      {style:{token:'not persistable'}},{style:{color:'url(https://invalid.test/style)'}},
      {style:{fieldStyle:{...remote.style.fieldStyle,fallback:'url(https://invalid.test)'}}},
      {data:legacy.layers[0]!.data},{viewport:{state:'ready',count:42}},
      {data:{...remote.data,next:'page2'}}]) {
      expect(()=>parseSessionSnapshot({...legacy,layers:[{...remote,...invalid}]})).toThrow(/Invalid map snapshot/)
    }
  })
})
