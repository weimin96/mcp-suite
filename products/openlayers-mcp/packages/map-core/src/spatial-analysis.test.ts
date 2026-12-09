import { describe, expect, it } from 'vitest'
import type { GeoJsonFeatureCollection as FC, SpatialAnalysisTool } from '@openlayers-mcp/contracts'
import { runSpatialAnalysis as run } from './spatial-analysis.js'

type F=FC['features'][number]
const rect=(x:number,y:number,w:number,h:number)=>({type:'Polygon',coordinates:[[[x,y],[x+w,y],[x+w,y+h],[x,y+h],[x,y]]]})
const point=(x:number,y:number)=>({type:'Point',coordinates:[x,y]})
const line=(coords:number[][])=>({type:'LineString',coordinates:coords})
const feature=(id:string|number,geometry:F['geometry'],properties:Record<string,unknown>|null=null):F=>({type:'Feature',id,geometry,properties})
const fc=(...features:F[]):FC=>({type:'FeatureCollection',features})
const reader=(layers:Record<string,FC>)=>(id:string)=>Object.hasOwn(layers,id)?layers[id]:undefined
const polygon={type:'Polygon',coordinates:[rect(0,0,6,6).coordinates[0],rect(2,2,2,2).coordinates[0]]}
const tri={type:'Polygon',coordinates:[[[0,0],[6,0],[0,6],[0,0]]]}
const mask=rect(0,0,5,5)
const query={layerId:'l',polygon:mask}
const address={layerId:'l',featureId:1}
const remote={otherLayerId:'r',otherFeatureId:'b'}
const geometry=(r:ReturnType<typeof run>)=>{
  if(!('geometry' in r)) throw new Error('expected geometry result')
  return r.geometry
}
describe('polygon selection is an exact read of one supplied session layer',()=>{
  it('does not select bbox-only false positives; includes line through polygon with both endpoints outside and touches',()=>{
    const data=fc(feature(0,point(4,4)),feature('cross',line([[-1,1],[7,1]])),feature('vertex',point(0,6)),
      feature('edge',line([[-1,0],[7,0]])),feature('inside',point(2,2)),feature('null',null))
    const orig=structuredClone(data)
    expect(run('select_by_polygon',{layerId:'l',polygon:tri},reader({l:data}))).toEqual({
      total:4,offset:0,limit:50,featureIds:['cross','vertex','edge','inside'],nextOffset:null})
    expect(data).toEqual(orig)
  })
  it('excludes features wholly in a hole; includes hole boundary, an enclosing polygon, multipart/collection hits',()=>{
    const data=fc(feature(1,point(3,3)),feature(2,rect(2.5,2.5,1,1)),feature(3,point(2,3)),feature(4,rect(-1,-1,8,8)),
      feature(5,{type:'MultiPoint',coordinates:[[8,8],[1,1]]}),feature(6,{type:'GeometryCollection',geometries:[line([[7,7],[8,8]]),point(1,1)]}))
    expect(run('select_by_polygon',{layerId:'l',polygon},reader({l:data}))).toMatchObject({featureIds:[3,4,5,6]})
  })
  it('honors both parts of a MultiPolygon, stable typed IDs and all page boundaries',()=>{
    const multi={type:'MultiPolygon',coordinates:[rect(0,0,1,1).coordinates,rect(5,5,1,1).coordinates]}
    const read=reader({l:fc(feature('z',point(0,0)),feature(7,point(5,5)),feature('a',point(2,2)),feature('10',point(0,1)))})
    const input={layerId:'l',polygon:multi,limit:2}
    expect(run('select_by_polygon',input,read)).toMatchObject({total:3,featureIds:['z',7],nextOffset:2})
    expect(run('select_by_polygon',{...input,offset:2},read)).toMatchObject({featureIds:['10'],nextOffset:null})
    expect(run('select_by_polygon',{...input,offset:5},read)).toMatchObject({total:3,featureIds:[],nextOffset:null})
  })
  it('keeps same-named layers and features isolated between session-scoped readers; not a selection mutation',()=>{
    expect(run('select_by_polygon',query,reader({l:fc(feature('a',point(1,1)))}))).toMatchObject({featureIds:['a']})
    expect(run('select_by_polygon',query,reader({l:fc(feature('a',point(8,8)))}))).toMatchObject({featureIds:[]})
    expect(()=>run('selection_statistics',query,reader({}))).toThrow(/not found/i)
    expect(()=>run('select_by_polygon',{...query,sessionId:'elsewhere'},reader({}))).toThrow()
  })
})
describe('statistics over all polygon matches, never just one page',()=>{
  it('distinguishes numbers, missing/null, and non-numbers including boolean/string; independently groups scalar types',()=>{
    const data=fc(...[
      {n:0,g:1},{n:2,g:'1'},{n:'3',g:'1'},{n:null,g:false},{g:false},{n:true},{n:[],g:null},{n:-5,g:1},
    ].map((p,i)=>feature(i,point(1,1),p)),feature(10,point(8,8),{n:500}))
    expect(run('selection_statistics',{...query,field:'n',groupBy:'g'},reader({l:data}))).toMatchObject({
      count:8,geometryTypes:{Point:8},numeric:{count:3,missing:2,nonNumeric:3,sum:-3,min:-5,max:2,mean:-1},
      groups:[{value:1,count:2,numeric:{sum:-5}},{value:'1',count:2,numeric:{sum:2}},{value:false,count:2,numeric:{min:null,max:null,mean:null}},{value:null,count:2}]})
  })
  it('keeps zero sums distinguishable from empty aggregates and ignores inherited property names',()=>{
    const data=fc(feature('p',point(1,1),{}))
    expect(run('selection_statistics',{...query,field:'toString',groupBy:'constructor'},reader({l:data}))).toMatchObject({
      numeric:{count:0,missing:1,sum:0,min:null,max:null,mean:null},groups:[{value:null,count:1}]})
    expect(run('selection_statistics',{...query,field:'n'},reader({l:fc()}))).toEqual({
      count:0,geometryTypes:{},numeric:{count:0,missing:0,nonNumeric:0,sum:0,min:null,max:null,mean:null}})
  })
  it('does not hide overflow, silently collapse excessive groups, or stringify object group keys',()=>{
    const sample=(n:unknown,g:unknown,i=0)=>feature(i,point(1,1),{n,g})
    const stats=(data:FC)=>run('selection_statistics',{...query,field:'n',groupBy:'g'},reader({l:data}))
    expect(()=>stats(fc(sample(1,{})))).toThrow(/scalar/)
    expect(()=>stats(fc(...Array.from({length:101},(_,i)=>sample(1,i,i))))).toThrow(/100-group/)
    expect(()=>stats(fc(sample(Number.MAX_VALUE,1),sample(Number.MAX_VALUE,2,1)))).toThrow(/sum/)
    expect(stats(fc(sample(1e16,1),sample(1,1,1),sample(-1e16,1,2)))).toMatchObject({numeric:{sum:1}})
  })
})
describe('read-only local buffers',()=>{
  const pixel=point(114.05,22.54)
  const l=fc(feature(1,pixel))
  function buffer(data=l,distance=1000,unit='meters') { return geometry(run('buffer_feature',{...address,distance,unit},reader({l:data}))) }
  it('creates a 1 km WGS84 buffer around Shenzhen, bearings have correct spherical distance and km/m agree',()=>{
    const area=buffer()
    if(area?.type!=='Polygon') throw new Error('expected Polygon')
    expect(buffer(l,1,'kilometers')).toEqual(area)
    const radians=Math.PI/180
    for(const [x,y] of area.coordinates[0]!) {
      const a=Math.sin((y!-22.54)*radians/2)**2+Math.cos(22.54*radians)*Math.cos(y!*radians)*Math.sin((x!-114.05)*radians/2)**2
      expect(2*6371008.8*Math.asin(Math.sqrt(a))).toBeCloseTo(1000,4)
    }
    expect(l.features[0]?.geometry).toEqual(pixel)
  })
  it('expands a line, a MultiPoint and an area; returns planar XY without mutating original Z',()=>{
    for(const g of [line([[3,3],[3.01,3]]),{type:'MultiPoint',coordinates:[[3,3],[3.01,3]]},rect(3,3,.01,.01),
      {type:'Point',coordinates:[3,3,24]}]){
      const orig=structuredClone(g), result=buffer(fc(feature(1,g)))
      expect(result).not.toBeNull()
      expect(g).toEqual(orig)
      if(result?.type==='Polygon') expect(result.coordinates[0]![0]).toHaveLength(2)
    }
  })
  it('rejects wrong ID type, null/collection inputs, polar/large/crossing extents and unsupported distances',()=>{
    expect(()=>run('buffer_feature',{...address,featureId:'1',distance:1,unit:'meters'},reader({l}))).toThrow(/typed ID/)
    for(const g of [null,{type:'GeometryCollection',geometries:[point(0,0)]},point(0,88),line([[0,0],[11,0]]),point(179.999,5)])
      expect(()=>buffer(fc(feature(1,g)))).toThrow()
    for(const [d,u] of [[0,'meters'],[-1,'meters'],[101,'kilometers'],[2,'miles']] as const) expect(()=>buffer(l,d,u)).toThrow()
  })
})
describe('area overlay and clipping',()=>{
  const a=rect(0,0,3,3), b=rect(2,2,3,3)
  const doOp=(a:F['geometry'],b:F['geometry'],operation:string)=>geometry(run('overlay_features',{
    ...address,...remote,operation},reader({l:fc(feature(1,a)),r:fc(feature('b',b))})))
  const matches=(g:F['geometry'],coords:number[][])=>{
    if(!g) throw new Error('expected area')
    return run('select_by_polygon',{layerId:'l',polygon:g},reader({l:fc(...coords.map(([x,y],i)=>feature(i,point(x!,y!))))}))
  }
  it('supports directional subtraction, true intersection, union and clip independently of ring orientation or result order',()=>{
    const pts=[[1,1],[2.5,2.5],[4,4],[10,10]]
    expect(matches(doOp(a,b,'intersection'),pts)).toMatchObject({featureIds:[1]})
    expect(matches(doOp(a,b,'union'),pts)).toMatchObject({featureIds:[0,1,2]})
    expect(matches(doOp(a,b,'difference'),pts)).toMatchObject({featureIds:[0]})
    expect(matches(doOp(b,a,'difference'),pts)).toMatchObject({featureIds:[2]})
    expect(matches(geometry(run('clip_feature',{...address, polygon:b},reader({l:fc(feature(1,a))}))),pts)).toMatchObject({featureIds:[1]})
  })
  it('represents disjoint/contact-only results as null and disconnected unions as MultiPolygon',()=>{
    for(const b of [rect(5,5,1,1),rect(3,0,1,1),rect(3,3,1,1)]) expect(doOp(a,b,'intersection')).toBeNull()
    expect(doOp(a,a,'difference')).toBeNull()
    expect(doOp(a,rect(5,5,1,1),'union')?.type).toBe('MultiPolygon')
    expect(doOp(polygon,rect(2.25,2.25,.5,.5),'intersection')).toBeNull()
  })
  it('refuses implicit line clipping, nonmatching typed feature IDs and inaccessible layers',()=>{
    expect(()=>doOp(a,line([[0,0],[3,3]]),'intersection')).toThrow(/Polygon/)
    expect(()=>run('overlay_features',{...address,...remote,otherFeatureId:0,operation:'union'},reader({l:fc(feature(1,a)),r:fc(feature('0',b))}))).toThrow(/typed ID/)
    expect(()=>run('overlay_features',{...address,...remote,operation:'union'},reader({l:fc(feature(1,a))}))).toThrow(/not found/)
  })
  it('emits right-hand-rule GeoJSON: counterclockwise exterior and clockwise holes',()=>{
    const g=doOp(a,rect(1,1,1,1),'difference')
    if(g?.type!=='Polygon') throw new Error('expected polygon')
    const areas=g.coordinates.map(r=>r.slice(1).reduce((v,p,i)=>v+r[i]![0]!*p[1]!-p[0]!*r[i]![1]!,0))
    expect(areas).toEqual([18,-2])
  })
  it('keeps area but removes line-only remnants from a mixed-dimensional intersection',()=>{
    const multi={type:'MultiPolygon',coordinates:[rect(0,0,2,2).coordinates,rect(4,0,1,1).coordinates]}
    const result=doOp(multi,rect(1,.25,3,1.5),'intersection')
    expect(result?.type).toBe('Polygon')
    expect(matches(result,[[1.5,1],[4,.5]])).toMatchObject({featureIds:[0]})
  })
})
describe('fail closed on invalid geometry and excessive work/output',()=>{
  const read=reader({l:fc(feature('p',point(1,1)))})
  it.each([
    {type:'Polygon',coordinates:[[[0,0],[4,4],[0,4],[4,0],[0,0]]]},
    {type:'Polygon',coordinates:[rect(0,0,3,3).coordinates[0],rect(5,5,1,1).coordinates[0]]},
    {type:'Polygon',coordinates:[[[0,0],[1,1],[2,2],[0,0]]]},
    {type:'Polygon',coordinates:[[[0,0],[1,0],[0,1],[2,2]]]},
    {type:'Polygon',coordinates:[[[0,0],[181,0],[0,1],[0,0]]]},
    {type:'Polygon',coordinates:[[[179,0],[-179,0],[-179,1],[179,0]]]},
    rect(0,80,2,10),
    rect(179,0,1,1)
  ])('rejects invalid/wrapped/polar queries %#',p=>{
    expect(()=>run('select_by_polygon',{...query,polygon:p},read)).toThrow()
  })
  it('rejects scan, payload, page and candidate-pair limits instead of returning truncated statistics',()=>{
    const p=feature('id',point(1,1))
    expect(()=>run('select_by_polygon',query,reader({l:fc(...Array(20_001).fill(p))}))).toThrow(/20000/)
    expect(()=>run('select_by_polygon',query,reader({l:fc(feature('x'.repeat(270_000),point(1,1)))}))).toThrow(/256 KiB/)
    for(const [action,params] of [['select_by_polygon',{...query,limit:201}],['select_by_polygon',{...query,offset:-1}],['selection_statistics',{...query,limit:1}]] as const)
      expect(()=>run(action as SpatialAnalysisTool,params,read)).toThrow()
    const coords=Array.from({length:1600},(_,i)=>[2+Math.cos(i*Math.PI/800),2+Math.sin(i*Math.PI/800)])
    const ring=[...coords,coords[0]]
    const dense={type:'Polygon',coordinates:[ring]}
    expect(()=>run('clip_feature',{...address,polygon:dense},reader({l:fc(feature(1,dense))}))).toThrow(/work budget/)
  })
})
