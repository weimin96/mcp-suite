import type {AnalysisRef,AnalysisWorkflow,GeoJsonFeatureCollection,MapSessionSnapshot} from '@openlayers-mcp/contracts'
import {boundsIntersect,intersectsArea,readGeometry,requireArea,type SpatialGeometry} from './spatial-analysis-geometry.js'
import {SelectionStats} from './spatial-analysis-stats.js'
import {runSpatialAnalysis} from './spatial-analysis.js'

type Feature=GeoJsonFeatureCollection['features'][number]
type Id=string|number
const collection=(features:Feature[]):GeoJsonFeatureCollection=>({type:'FeatureCollection',features})
export const WORKFLOW_ENGINE='ol-analysis/v1'
const R=6_371_008.8
/** WGS84 longitude/latitude, spherical great-circle distance (not ellipsoidal/network distance). */
function distance(a:number[],b:number[]) {
  const rad=Math.PI/180,lat1=a[1]!*rad,lat2=b[1]!*rad
  const h=Math.sin((lat2-lat1)/2)**2+Math.cos(lat1)*Math.cos(lat2)*Math.sin((b[0]!-a[0]!)*rad/2)**2
  return 2*R*Math.asin(Math.sqrt(Math.min(1,Math.max(0,h))))
}
function point(f:Feature):number[] {
  if(f.geometry?.type!=='Point'||!Array.isArray(f.geometry.coordinates))throw new Error('Nearest currently requires non-null Point geometries on both sides')
  return f.geometry.coordinates
}
function id(f:Feature):Id {if(f.id===undefined)throw new Error('A stable feature ID is required');return f.id}
function less(a:Id,b:Id){if(typeof a!==typeof b)return typeof a==='number';return a<b}
function projected(p:Feature['properties'],fields:readonly string[],prefix:string){
  return Object.fromEntries(fields.filter(k=>p&&Object.hasOwn(p,k)).map(k=>[prefix+k,p![k]]))
}

export function executeAnalysisWorkflow(recipe:AnalysisWorkflow,snapshot:MapSessionSnapshot|null) {
  if(!snapshot)throw new Error('Workflow requires committed local map layers')
  const outputs=new Map<string,GeoJsonFeatureCollection>(),inputs=new Map<string,GeoJsonFeatureCollection>()
  const trace:Array<{stepId:string;op:string;featureCount:number}>=[],shapes=new WeakMap<Feature,SpatialGeometry>()
  let checks=0,vertices=0,vertexPairs=0,totalBytes=0
  function operand(r:AnalysisRef):GeoJsonFeatureCollection{
    if('step' in r){const out=outputs.get(r.step);if(!out)throw new Error('Unknown earlier workflow step: '+r.step);return out}
    const cached=inputs.get(r.layer);if(cached)return cached
    const l=snapshot!.layers.find(x=>x.id===r.layer)
    if(!l)throw new Error('Local input layer not found: '+r.layer)
    if(l.type==='remote-vector'||l.type==='raster')throw new Error('Requires complete local vectors; remote WFS viewport and raster inputs are not full vector datasets')
    if(l.data.features.length>10_000)throw new Error('Workflow input exceeds 10000 rows; narrow it explicitly')
    inputs.set(r.layer,l.data);return l.data
  }
  function charge(n:number){checks+=n;if(checks>100_000)throw new Error('Workflow exceeds 100000 candidate pair comparisons; narrow the inputs')}
  function geom(f:Feature){
    let g=shapes.get(f)
    if(!g){g=readGeometry(f.geometry);vertices+=g.vertices;if(vertices>100_000)throw new Error('Workflow input vertex budget exceeded');shapes.set(f,g)}
    return g
  }
  function hits(zone:SpatialGeometry,other:SpatialGeometry){
    if(!boundsIntersect(zone.bounds,other.bounds))return false
    vertexPairs+=zone.vertices*other.vertices
    if(vertexPairs>2_000_000)throw new Error('Workflow topology budget exceeded; simplify the input')
    return intersectsArea(zone,other)
  }
  for(const step of recipe.steps){
    const input=operand(step.source)
    const rows:Feature[]=[];let stepBytes=0
    function add(f:Feature){
      stepBytes+=new TextEncoder().encode(JSON.stringify(f)).length+1
      if(rows.length>=2000||stepBytes>240*1024||totalBytes+stepBytes>1024*1024)
        throw new Error('Workflow intermediate or result too large; narrow the inputs (no partial results)')
      rows.push(f)
    }
    if(step.op==='buffer'||step.op==='clip'||step.op==='overlay'){
      const rhs=step.op==='buffer'?undefined:operand(step.target)
      const params=step.op==='buffer'?{layerId:'source',featureId:step.featureId,distance:step.distanceMeters,unit:'meters'}
        :{layerId:'source',featureId:step.featureId,otherLayerId:'target',otherFeatureId:step.targetFeatureId,operation:step.op==='clip'?'intersection':step.operation}
      const result=runSpatialAnalysis(step.op==='buffer'?'buffer_feature':'overlay_features',params,k=>k==='source'?input:rhs)
      if('geometry' in result&&result.geometry)add({type:'Feature',id:step.featureId,geometry:result.geometry,properties:{sourceId:step.featureId}})
    }else if(step.op==='nearest'){
      const candidates=operand(step.target).features
      charge(input.features.length*candidates.length)
      const targets=candidates.map(f=>({id:id(f),p:point(f)}))
      for(const f of input.features){
        const p=point(f);let best:typeof targets[number]|undefined,min=Infinity
        for(const t of targets){
          const meters=distance(p,t.p)
          if(meters<min||(meters===min&&best&&less(t.id,best.id))){min=meters;best=t}
        }
        if(best&&(step.maxDistanceMeters===undefined||min<=step.maxDistanceMeters))
          add({type:'Feature',id:id(f),geometry:f.geometry,properties:{sourceId:id(f),targetId:best.id,distanceMeters:min}})
      }
    }else{
      const zones=operand(step.zones).features
      charge(zones.length*input.features.length)
      const data=input.features.filter(f=>f.geometry!==null).map(f=>({f,g:geom(f)}))
      for(const zone of zones){
        const shape=requireArea(geom(zone)),zoneId=id(zone)
        const stats=step.op==='zonal_summary'?new SelectionStats(step.field,step.groupBy):undefined
        for(const {f,g} of data){
          if(!hits(shape,g))continue
          if(step.op==='spatial_join'){
            add({type:'Feature',id:'pair-'+(rows.length+1),geometry:f.geometry,properties:{sourceId:id(f),zoneId,
              ...projected(f.properties,step.sourceFields??[],'source_'),...projected(zone.properties,step.zoneFields??[],'zone_')}})
          }else stats!.add(g.geometry.type,f.properties)
        }
        if(stats)add({type:'Feature',id:zoneId,geometry:zone.geometry,properties:{zoneId,...stats.result()}})
      }
    }
    totalBytes+=stepBytes;outputs.set(step.id,collection(rows));trace.push({stepId:step.id,op:step.op,featureCount:rows.length})
  }
  return {engine:WORKFLOW_ENGINE,crs:'OGC:CRS84',distanceModel:'great-circle mean earth radius 6371008.8 meters',trace,
    sources:[...inputs.keys()],result:outputs.get(recipe.steps.at(-1)!.id)!}
}
