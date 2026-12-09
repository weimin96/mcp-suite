/// <reference path="./spatial-analysis-vendor.d.ts" />
import type { Geometry, Position } from 'geojson'
import jsts from 'jsts'
import { parseFeatureCollection } from './geojson.js'
import { MAX_VERTICES } from './spatial-analysis-geometry.js'

type XY = [number,number]
type Location = { x:number; y:number } | null
type Shape = ReturnType<InstanceType<typeof jsts.io.GeoJSONReader>['read']>
type ValidationError = { getErrorType():number; getMessage():string; getCoordinate():Location }
// The pinned JSTS 2.7 public operations return a location, unlike Shape.isValid().
const ops = (jsts as typeof jsts & { operation:{
  valid:{ IsValidOp:new(shape:Shape)=>{getValidationError():ValidationError|null} }
  IsSimpleOp:new(shape:Shape)=>{isSimple():boolean; getNonSimpleLocation():Location}
}}).operation
const reader = new jsts.io.GeoJSONReader()
const codes = ['invalid_topology','duplicate_vertex','hole_outside_shell','nested_holes','disconnected_interior',
  'self_intersection','self_intersection','nested_shells','duplicate_rings','too_few_vertices','invalid_coordinate','ring_not_closed']
const xy = (pos:Position):XY => [pos[0]!,pos[1]!]
export interface TopologyIssue {code:string; message:string; path:string; coordinate?:XY}
export interface TopologyReport {valid:boolean; issues:TopologyIssue[]; truncated:boolean}

export function diagnoseTopology(geometry:unknown):TopologyReport {
  const issues:TopologyIssue[] = []
  let truncated = false, positions = 0
  const issue = (code:string, message:string, path:string, coordinate?:XY) => {
    if(issues.length < 32) issues.push({code,message,path,...(coordinate ? {coordinate} : {})})
    else truncated=true
  }
  // Structural parsing rejects unclosed rings. Locate them on the original
  // array before falling back to a generic invalid-GeoJSON error.
  function invalidStructure(value:unknown,path:string,depth=0) {
    if(!value || typeof value!=='object' || depth>32 || truncated)return
    const g=value as Record<string,unknown>
    const ring=(v:unknown,p:string)=>{
      if(!Array.isArray(v) || truncated)return
      if(v.length<4)issue('too_few_vertices','A polygon ring requires at least four positions',p)
      const first:unknown=v[0],last:unknown=v.at(-1)
      if(Array.isArray(first)&&Array.isArray(last)&&(first.length!==last.length||first.some((n,i)=>n!==last[i])))
        issue('ring_not_closed','First and last positions of a ring must match, including Z/M',p)
    }
    const polygon=(p:unknown,loc:string)=>{if(Array.isArray(p))p.forEach((r,i)=>ring(r,loc+'['+i+']'))}
    if(g.type==='Polygon')polygon(g.coordinates,path+'.coordinates')
    if(g.type==='MultiPolygon' && Array.isArray(g.coordinates))g.coordinates.forEach((p,i)=>polygon(p,path+'.coordinates['+i+']'))
    if(g.type==='GeometryCollection' && Array.isArray(g.geometries))g.geometries.forEach((child,i)=>invalidStructure(child,path+'.geometries['+i+']',depth+1))
  }
  try {
    parseFeatureCollection({type:'FeatureCollection',features:[{type:'Feature',geometry}]},{maxFeatures:1,maxSerializedBytes:1024*1024+128})
  } catch(err) {
    if(!(err instanceof RangeError)) invalidStructure(geometry,'$')
    if(!issues.length)issue(err instanceof RangeError?'geometry_limit':'invalid_geojson',err instanceof Error?err.message:'Expected a WGS84 GeoJSON geometry','$')
    return {valid:false,issues,truncated}
  }
  function count(n:number) {
    positions+=n
    if(positions>MAX_VERTICES)throw new RangeError('Topology checks support up to '+MAX_VERTICES+' positions per geometry')
  }
  function line(coords:Position[],path:string) {
    count(coords.length)
    return coords.map((v,i)=>{
      if(i && coords[i-1]![0]===v[0] && coords[i-1]![1]===v[1])
        issue('duplicate_vertex','Consecutive positions coincide in XY',path+'['+i+']',xy(v))
      return xy(v)
    })
  }
  function inspect(g:Geometry,path:string) {
    // Check XY topology only. Never rewrite or round the persisted geometry.
    const c=path+'.coordinates'
    let planar:Geometry
    switch(g.type) {
      case 'Point':count(1);return
      case 'MultiPoint':count(g.coordinates.length);return
      case 'GeometryCollection':g.geometries.forEach((child,i)=>inspect(child,path+'.geometries['+i+']'));return
      case 'LineString':planar={type:g.type,coordinates:line(g.coordinates,c)};break
      case 'MultiLineString':case 'Polygon':
        planar={type:g.type,coordinates:g.coordinates.map((p,i)=>line(p,c+'['+i+']'))};break
      case 'MultiPolygon':
        planar={type:g.type,coordinates:g.coordinates.map((poly,i)=>poly.map((r,j)=>line(r,c+'['+i+']['+j+']')))};break
    }
    const shape=reader.read(planar)
    const err=new ops.valid.IsValidOp(shape).getValidationError()
    if(err){
      const where=err.getCoordinate()
      issue(codes[err.getErrorType()]??'invalid_topology',err.getMessage(),path,where?[where.x,where.y]:undefined)
    } else if(g.type==='LineString'||g.type==='MultiLineString'){
      // A self-crossing line is OGC-valid but is not a simple editable line.
      const simple=new ops.IsSimpleOp(shape)
      if(!simple.isSimple()){
        const where=simple.getNonSimpleLocation()
        issue('self_intersection','Line self-intersection or non-endpoint crossing',path,where?[where.x,where.y]:undefined)
      }
    }
  }
  if(geometry!==null){
    try {inspect(geometry as Geometry,'$')}
    catch(err) {
      issue(err instanceof RangeError?'geometry_limit':'invalid_topology',err instanceof Error?err.message:'Topology evaluation failed','$')
    }
  }
  return {valid:issues.length===0,issues,truncated}
}

export function assertEditableTopology(geometry:unknown):void {
  const issue=diagnoseTopology(geometry).issues[0]
  if(issue)throw new TypeError(issue.code+' at '+issue.path+': '+issue.message)
}
