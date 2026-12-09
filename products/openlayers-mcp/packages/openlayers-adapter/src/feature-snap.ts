import type Feature from 'ol/Feature.js'
import GeoJSON from 'ol/format/GeoJSON.js'
import type Geometry from 'ol/geom/Geometry.js'
import Snap from 'ol/interaction/Snap.js'
import type OlMap from 'ol/Map.js'
import type VectorSource from 'ol/source/Vector.js'
import {fromLonLat, toLonLat} from 'ol/proj.js'
import {geometryOf} from './geojson-layer.js'

type XY = [number,number]
type VertexIndex = Map<string,XY>
const key = (xy: number[]) => xy[0] + '/' + xy[1]
const xy = (p: number[]): XY => [p[0]!,p[1]!]
const format = new GeoJSON()

/** Use authoritative WGS84, not a Mercator round-trip, for existing vertices. */
export function originalVertices(f:Feature<Geometry>):VertexIndex {
  const index:VertexIndex = new Map()
  const coordinates=(p:unknown):void=>{
    if(!Array.isArray(p))return
    if(typeof p[0]==='number'){index.set(key(fromLonLat(xy(p))),xy(p));return}
    p.forEach(coordinates)
  }
  function visit(g:ReturnType<typeof geometryOf>):void {
    if(!g)return
    if(g.type==='GeometryCollection') (g.geometries as (typeof g)[]).forEach(visit)
    else coordinates(g.coordinates)
  }
  visit(geometryOf(f))
  return index
}

/** Only used for XY drawing/vertex gestures. Z/M inputs are never edited here. */
export function writeGestureGeometry(geom:Geometry, original?:VertexIndex, snapped?:VertexIndex) {
  const raw=format.writeGeometryObject(geom,{featureProjection:'EPSG:3857',dataProjection:'EPSG:3857'})
  if(!('coordinates' in raw))throw new TypeError('集合几何请使用坐标编辑器')
  const convert=(p:unknown):unknown=>{
    if(!Array.isArray(p))throw new TypeError('顶点坐标无效')
    if(typeof p[0]!=='number')return p.map(convert)
    return original?.get(key(p))??snapped?.get(key(p))??xy(toLonLat(p))
  }
  return {type:raw.type,coordinates:convert(raw.coordinates)}
}

/** One nearest visible vertex across layers, including layers with identical
 * feature IDs. The source R-trees bound the candidate set to the pointer. */
export class FeatureSnap extends Snap {
  readonly captured:VertexIndex = new Map()
  excluded:Feature<Geometry>|undefined
  private nearby=new Set<Feature<Geometry>>()
  private indexes=new WeakMap<Feature<Geometry>,{geom:Geometry|undefined;revision:number|undefined;points:VertexIndex}>()
  private readonly sources:()=>Iterable<VectorSource<Feature<Geometry>>>
  constructor(sources:()=>Iterable<VectorSource<Feature<Geometry>>>) {
    super({pixelTolerance:10,vertex:true,edge:false,intersection:false})
    this.sources=sources
  }
  override snapTo(pixel:number[],coord:number[],map:OlMap) {
    const r=10*(map.getView().getResolution()??0),[x,y]=xy(coord)
    const candidates=new Set<Feature<Geometry>>()
    for(const source of this.sources()) source.forEachFeatureInExtent([x-r,y-r,x+r,y+r],f=>{
      if(f!==this.excluded)candidates.add(f)
    })
    for(const f of this.nearby)if(!candidates.has(f))this.removeFeature(f)
    for(const f of candidates)if(!this.nearby.has(f))this.addFeature(f)
    this.nearby=candidates
    const result=super.snapTo(pixel,coord,map)
    if(result?.feature&&result.vertex){
      const f=result.feature,geom=f.getGeometry(),revision=geom?.getRevision()
      let data=this.indexes.get(f)
      if(!data||data.geom!==geom||data.revision!==revision){
        data={geom,revision,points:originalVertices(f)};this.indexes.set(f,data)
      }
      const k=key(result.vertex),point=data.points.get(k)
      if(point)this.captured.set(k,point)
    }
    return result
  }
}
