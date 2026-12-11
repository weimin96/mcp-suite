import { spatialAnalysisSchemas, type SpatialAnalysisTool, type GeoJsonFeatureCollection } from '@openlayers-mcp/contracts'
import { boundsIntersect, intersectsArea, metricBuffer, overlay, readGeometry, requireArea } from './spatial-analysis-geometry.js'
import { SelectionStats } from './spatial-analysis-stats.js'

type ReadLayer = (id:string) => GeoJsonFeatureCollection | undefined
type Feature = GeoJsonFeatureCollection['features'][number]
const MAX_SCAN=20_000
const MAX_VERTICES_PER_SCAN=100_000
const MAX_VERTEX_PAIRS=2_000_000
function boundedWork(n:number) {
  if(n>MAX_VERTEX_PAIRS) throw new RangeError('Spatial work budget exceeded; narrow the layer or simplify geometry')
}
function boundedResult<T>(result:T):T {
  if (new TextEncoder().encode(JSON.stringify(result)).length>256*1024)
    throw new RangeError('Spatial result exceeds 256 KiB; simplify geometry or use a smaller page')
  return result
}
function layer(readLayer:ReadLayer,id:string) {
  const data=readLayer(id)
  if(!data) throw new Error('Vector layer not found: '+id)
  return data
}
function getGeometry(source:GeoJsonFeatureCollection,id:string|number) {
  const feature=source.features.find(f=>f.id===id)
  if(!feature) throw new Error('Feature not found with the supplied typed ID')
  return readGeometry(feature.geometry)
}
function select(readLayer:ReadLayer,layerId:string,polygon:unknown,visit:(f:Feature)=>void) {
  const area=requireArea(readGeometry(polygon)), source=layer(readLayer,layerId)
  if(source.features.length>MAX_SCAN) throw new RangeError('Polygon query scans at most 20000 features; narrow the layer first')
  let vertices=0,work=0,count=0
  for(const feature of source.features){
    if(feature.geometry===null) continue
    const other=readGeometry(feature.geometry)
    vertices+=other.vertices
    if(vertices>MAX_VERTICES_PER_SCAN) throw new RangeError('Polygon query exceeds the 100000-vertex scan limit')
    if(!boundsIntersect(area.bounds,other.bounds)) continue
    work+=area.vertices*other.vertices; boundedWork(work)
    if(intersectsArea(area,other)){ visit(feature);count++ }
  }
  return count
}

export function selectFeaturesByPolygon(readLayer: ReadLayer, layerId: string, polygon: unknown, offset = 0, limit = 50) {
  const featureIds:(string|number)[]=[]
  let index=0
  const total=select(readLayer,layerId,polygon,f=>{
    if(f.id===undefined) throw new Error('Selected feature has no stable ID')
    if(index>=offset&&featureIds.length<limit) featureIds.push(f.id)
    index++
  })
  return boundedResult({total,offset,limit,featureIds,nextOffset:offset+limit<total ? offset+limit:null})
}

/** Supply only the current, authorized session's committed (or ephemeral Viewer)
 * layer reader. There is no application-global geometry, selected-ID or result cache. */
export function runSpatialAnalysis(action:SpatialAnalysisTool,input:unknown,readLayer:ReadLayer) {
  switch(action) {
    case 'select_by_polygon':{
      const {layerId, polygon, offset, limit} = spatialAnalysisSchemas[action].parse(input)
      return selectFeaturesByPolygon(readLayer, layerId, polygon, offset, limit)
    }
    case 'selection_statistics':{
      const {layerId,polygon,field,groupBy}=spatialAnalysisSchemas[action].parse(input)
      const stats=new SelectionStats(field,groupBy)
      select(readLayer,layerId,polygon,f=>stats.add(f.geometry!.type,f.properties))
      return boundedResult(stats.result())
    }
    case 'buffer_feature':{
      const {layerId,featureId,distance,unit}=spatialAnalysisSchemas[action].parse(input)
      const feature=getGeometry(layer(readLayer,layerId),featureId)
      boundedWork(feature.vertices**2)
      return boundedResult(metricBuffer(feature,distance,unit))
    }
    case 'clip_feature':{
      const {layerId,featureId,polygon}=spatialAnalysisSchemas[action].parse(input)
      const a=getGeometry(layer(readLayer,layerId),featureId), b=readGeometry(polygon)
      boundedWork(a.vertices*b.vertices)
      return boundedResult(overlay(a,b,'intersection'))
    }
    case 'overlay_features':{
      const {layerId,featureId,otherLayerId,otherFeatureId,operation}=spatialAnalysisSchemas[action].parse(input)
      const source=layer(readLayer,layerId), other=layerId===otherLayerId?source:layer(readLayer,otherLayerId)
      const a=getGeometry(source,featureId),b=getGeometry(other,otherFeatureId)
      boundedWork(a.vertices*b.vertices)
      return boundedResult(overlay(a,b,operation))
    }
  }
}
