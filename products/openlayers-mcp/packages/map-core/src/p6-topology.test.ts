import {describe,expect,it} from 'vitest'
import {assertEditableTopology,diagnoseTopology} from './p6-topology.js'
const polygon=(...coordinates:number[][][])=>({type:'Polygon',coordinates})
const square=(x:number,y:number,n:number)=>[[x,y],[x+n,y],[x+n,y+n],[x,y+n],[x,y]]
describe('WGS84 edit diagnostics',()=>{
  it('returns the topology engine intersection location for polygon and line; never silently repairs',()=>{
    const coords=[[0,0,7,1],[2,2,8,2],[0,2,9,3],[2,0,10,4],[0,0,7,1]]
    for(const g of [polygon(coords),{type:'LineString',coordinates:coords.slice(0,-1)}]){
      const original=structuredClone(g),report=diagnoseTopology(g)
      expect(report.valid).toBe(false)
      expect(report.issues).toContainEqual(expect.objectContaining({code:'self_intersection',coordinate:[1,1]}))
      expect(()=>assertEditableTopology(g)).toThrow(/self_intersection/)
      expect(g).toEqual(original)
    }
  })
  it('locates an unclosed ring incl Z/M, rejects external holes and overlapping multipolygons',()=>{
    expect(diagnoseTopology(polygon([[0,0,1],[2,0,2],[2,2,3],[0,0,4]])).issues[0]).toMatchObject({code:'ring_not_closed',path:'$.coordinates[0]'})
    expect(diagnoseTopology(polygon(square(0,0,4),square(5,5,1))).issues[0]).toMatchObject({code:'hole_outside_shell'})
    expect(diagnoseTopology({type:'MultiPolygon',coordinates:[[square(0,0,3)],[square(1,1,2)]]}).valid).toBe(false)
    expect(diagnoseTopology(polygon(square(0,0,8),square(1,1,2)))).toEqual({valid:true,issues:[],truncated:false})
  })
  it('finds duplicate XY vertices inside collections and bounds diagnostics',()=>{
    const l={type:'LineString',coordinates:[[0,0,1],[0,0,2],[1,1,2]]}
    const report=diagnoseTopology({type:'GeometryCollection',geometries:[l]})
    expect(report.issues).toContainEqual(expect.objectContaining({code:'duplicate_vertex',path:'$.geometries[0].coordinates[1]',coordinate:[0,0]}))
    const noisy=diagnoseTopology({type:'LineString',coordinates:[...Array(34).fill([0,0]),[1,1]]})
    expect(noisy).toMatchObject({valid:false,truncated:true});expect(noisy.issues).toHaveLength(32)
    expect(diagnoseTopology({type:'LineString',coordinates:Array(4097).fill([0,0])}).issues[0]?.code).toBe('geometry_limit')
  })
  it('preserves normal XYZM lines and null, rejects coordinates outside WGS84',()=>{
    for(const g of [null,{type:'LineString',coordinates:[[10,4,2,7],[20,4,5,8]]}]){
      const before=structuredClone(g)
      expect(diagnoseTopology(g)).toEqual({valid:true,issues:[],truncated:false})
      expect(g).toEqual(before)
    }
    expect(()=>assertEditableTopology({type:'Point',coordinates:[181,0]})).toThrow(/WGS84/)
  })
})
