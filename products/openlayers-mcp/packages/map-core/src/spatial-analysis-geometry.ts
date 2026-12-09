/// <reference path="./spatial-analysis-vendor.d.ts" />
import jsts from 'jsts'
import { geoAzimuthalEquidistant } from 'd3-geo'
import type { Geometry, Polygon, MultiPolygon, Position } from 'geojson'
import { parseFeatureCollection } from './geojson.js'

type XY = [number, number]
type Bounds = [number, number, number, number]
type Project = (p:XY) => XY
type Area = Polygon | MultiPolygon
type Shape = ReturnType<InstanceType<typeof jsts.io.GeoJSONReader>['read']>
const reader = new jsts.io.GeoJSONReader()
const writer = new jsts.io.GeoJSONWriter()
const EARTH_RADIUS_METERS = 6_371_008.8
export const MAX_VERTICES = 4_096
const isArea = (g:Geometry):g is Area => g.type === 'Polygon' || g.type === 'MultiPolygon'
const blankBounds = ():Bounds => [Infinity,Infinity,-Infinity,-Infinity]
function extend(b:Bounds, x:number, y:number) {
  b[0]=Math.min(b[0],x); b[1]=Math.min(b[1],y); b[2]=Math.max(b[2],x); b[3]=Math.max(b[3],y)
}

// Coordinate conversion never mutates the input; analyses ignore Z/M and return XY.
function transform(g:Geometry, project:Project):Geometry {
  const p = (pos:Position) => project([pos[0]!,pos[1]!])
  switch(g.type) {
    case 'Point':return {type:g.type,coordinates:p(g.coordinates)}
    case 'MultiPoint':case 'LineString':return {type:g.type,coordinates:g.coordinates.map(p)}
    case 'MultiLineString':case 'Polygon':return {type:g.type,coordinates:g.coordinates.map(line=>line.map(p))}
    case 'MultiPolygon':return {type:g.type,coordinates:g.coordinates.map(part=>part.map(line=>line.map(p)))}
    case 'GeometryCollection':return {type:g.type,geometries:g.geometries.map(child=>transform(child,project))}
  }
}

function visitParts(g:Geometry, f:(positions:Iterable<Position>)=>void):void {
  switch(g.type) {
    case 'Point': f([g.coordinates]);break
    case 'MultiPoint': for(const p of g.coordinates) f([p]);break
    case 'LineString': f(g.coordinates);break
    case 'MultiLineString': case 'Polygon': for(const part of g.coordinates) f(part);break
    case 'MultiPolygon': for(const part of g.coordinates) for(const ring of part) f(ring);break
    case 'GeometryCollection':for(const child of g.geometries) visitParts(child,f)
  }
}

export interface SpatialGeometry {geometry:Geometry; shape:Shape; bounds:Bounds; vertices:number}
export function readGeometry(input:unknown, maxVertices=MAX_VERTICES):SpatialGeometry {
  parseFeatureCollection({type:'FeatureCollection',features:[{type:'Feature',geometry:input}]},
    {maxFeatures:1,maxSerializedBytes:1024*1024})
  if (!input) throw new TypeError('A non-null WGS84 geometry is required')
  const source = input as Geometry
  const bounds = blankBounds()
  let vertices=0
  visitParts(source, positions=>{
    const segment=blankBounds()
    for(const p of positions) {
      if (++vertices > maxVertices) throw new RangeError('Spatial geometry exceeds its vertex limit ('+maxVertices+')')
      const x=p[0]!, y=p[1]!
      if(Math.abs(x)===180 || Math.abs(y)===90) throw new RangeError('Antimeridian and pole coordinates are not supported')
      extend(bounds,x,y); extend(segment,x,y)
    }
    // RFC 7946 line segments are Cartesian in this coordinate space. Do not silently
    // interpret a wrapped or hemispheric segment/ring as covering the other hemisphere.
    if(segment[2]-segment[0]>=180 || segment[3]-segment[1]>=90)
      throw new RangeError('Antimeridian or hemispheric geometry unsupported; use regional geometries')
  })
  const geometry=transform(source,p=>p)
  const shape=reader.read(geometry)
  if(!shape.isValid()) throw new TypeError('Invalid spatial topology (degenerate geometry, crossing ring, or invalid hole)')
  return {geometry,shape,bounds,vertices}
}
export function requireArea(g: SpatialGeometry):SpatialGeometry {
  if(!isArea(g.geometry)|| g.shape.isEmpty()) throw new TypeError('Non-empty Polygon or MultiPolygon required')
  return g
}
export function boundsIntersect(a:Bounds,b:Bounds) {
  return a[0]<=b[2]&&a[2]>=b[0]&&a[1]<=b[3]&&a[3]>=b[1]
}
export function intersectsArea(area:SpatialGeometry, other:SpatialGeometry):boolean {
  // Relate predicates in JSTS 2.7 do not handle arbitrary GeometryCollections.
  function parts(g:Geometry):boolean {
    return g.type==='GeometryCollection'
      ? g.geometries.some(parts)
      : area.shape.intersects(reader.read(g))
  }
  if (other.shape.isEmpty()) return false
  return other.geometry.type==='GeometryCollection' ? parts(other.geometry) : area.shape.intersects(other.shape)
}
function areaPart(shape:Shape):Area|null {
  if (shape.isEmpty()) return null
  const result=writer.write(shape)
  if(isArea(result)) return result
  if(result.type!=='GeometryCollection') return null
  const polygons:Polygon['coordinates'][]=[]
  function collect(g:Geometry) {
    if(g.type==='Polygon') polygons.push(g.coordinates)
    else if(g.type==='MultiPolygon') polygons.push(...g.coordinates)
    else if(g.type==='GeometryCollection') g.geometries.forEach(collect)
  }
  collect(result)
  return polygons.length===0 ? null : polygons.length===1 ? {type:'Polygon',coordinates:polygons[0]!}
    : {type:'MultiPolygon',coordinates:polygons}
}
function checkedResult(area:Area|null) {
  if(!area) return {geometry:null}
  // Check newly constructed geometry (including projection inversions), not just operands.
  readGeometry(area,16_384)
  // The GIS engine may emit either winding. RFC 7946 specifies counterclockwise
  // exterior rings and clockwise holes. Offset coordinates for local precision.
  const orient=(rings:Polygon['coordinates'])=>rings.map((ring,index)=>{
    const [x,y]=ring[0]!
    let twiceArea=0
    for(let i=1;i<ring.length;i++){
      const a=ring[i-1]!,b=ring[i]!
      twiceArea+=(a[0]!-x!)*(b[1]!-y!)-(b[0]!-x!)*(a[1]!-y!)
    }
    return (twiceArea>0)===(index===0)?ring:[...ring].reverse()
  })
  const geometry:Area=area.type==='Polygon' ? {type:area.type,coordinates:orient(area.coordinates)}
    :{type:area.type,coordinates:area.coordinates.map(orient)}
  return {geometry}
}
export function overlay(a:SpatialGeometry,b:SpatialGeometry,operation:'intersection'|'difference'|'union') {
  requireArea(a);requireArea(b)
  return checkedResult(areaPart(a.shape[operation](b.shape)))
}
export function metricBuffer(input:SpatialGeometry,distance:number,unit:'meters'|'kilometers') {
  if(input.geometry.type==='GeometryCollection'||input.shape.isEmpty())
    throw new TypeError('Buffer requires a nonempty Point, LineString, Polygon or corresponding multi-geometry')
  const meters=distance*(unit==='kilometers'?1000:1)
  if(meters<=0||meters>100_000) throw new RangeError('Buffer distance must be positive and at most 100 km')
  const [w,s,e,n]=input.bounds
  if(e-w>10||n-s>10||s < -85 || n>85)
    throw new RangeError('Local metric buffer requires a span of at most 10 degrees and latitudes within 85 degrees')
  // Local spherical azimuthal-equidistant projection (radial distances in meters);
  // polygon topology and 16-segments-per-quadrant buffering use the same JSTS engine.
  const projection = geoAzimuthalEquidistant().rotate([-(w+e)/2,-(s+n)/2]).translate([0,0]).scale(EARTH_RADIUS_METERS)
  const metric=reader.read(transform(input.geometry,projection))
  const area=areaPart(metric.buffer(meters,16))
  if(!area) throw new Error('Buffer computation produced no area')
  const result=transform(area,xy=>projection.invert(xy)) as Area
  return checkedResult(result)
}
