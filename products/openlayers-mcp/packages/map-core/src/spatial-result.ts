import { spatialResultSchemas, type MapSessionSnapshot } from '@openlayers-mcp/contracts'
import { runSpatialAnalysis } from './spatial-analysis.js'

type Layer = MapSessionSnapshot['layers'][number]
type Prepared =
  | {snapshot:null; outcome:{created:false; reason:'empty'; revision:number}}
  | {snapshot:MapSessionSnapshot; outcome:{created:true; layerId:string; name:string; featureId:string; featureCount:1; revision:number}}

// Pure preparation. The caller takes both snapshot and revision from a single
// authorized store.load(), commits with the SAME revision, and only reports
// success after SQLite commits. Uncommitted Viewer edits are never operands.
export function prepareSpatialResult(snapshot:MapSessionSnapshot|null, revision:number, input:unknown,
  createdAt:Date = new Date()):Prepared {
  const {outputLayerId, name, expectedRevision, analysis} = spatialResultSchemas.save_analysis_layer.parse(input)
  if (revision !== expectedRevision) throw new Error('Stale map revision; reload the authoritative state')
  if (!snapshot) throw new Error('No committed map in this session')
  if (snapshot.layers.some(layer=>layer.id===outputLayerId)) throw new Error('Output layer already exists; choose a new ID')
  // ui-drawings is reserved even before the first local drawing. Reserving it
  // leaves that ID free for the Viewer's own drawing gestures.
  if (outputLayerId === 'ui-drawings') throw new Error('Output layer ID is reserved for Viewer drawings')

  const result = runSpatialAnalysis(analysis.tool, analysis.params, id=>{
    const layer=snapshot.layers.find(l=>l.id===id)
    if (layer?.type === 'remote-vector') throw new Error('Remote WFS features are not stored; analysis requires a complete local vector layer')
    if (layer?.type === 'raster') throw new Error('Spatial analysis requires a vector layer')
    return layer?.data
  })
  if (!('geometry' in result)) throw new TypeError('Expected an area analysis result')
  if (!result.geometry) return {snapshot:null, outcome:{created:false, reason:'empty', revision}}

  // Provenance travels inside ordinary GeoJSON, so download/import, restore,
  // and history preserve it. Do not copy arbitrary source attributes or encode
  // credentials, platform identity, Viewer URLs, or unrelated layer contents.
  const featureId = 'result-1'
  const provenance = {schemaVersion:1,tool:analysis.tool,params:analysis.params,
    createdAt:createdAt.toISOString(),sourceRevision:revision}
  const layer:Layer = {id:outputLayerId,name,type:'geojson',visible:true,style:{},data:{
    type:'FeatureCollection', features:[{type:'Feature',id:featureId,geometry:result.geometry,
      properties:{_olAnalysis:provenance}}],
  }}
  // Geometry itself is bounded by runSpatialAnalysis; count provenance too.
  if (new TextEncoder().encode(JSON.stringify(layer)).length > 256*1024)
    throw new RangeError('Analysis layer including provenance exceeds 256 KiB; simplify input geometry')
  return {snapshot:{...snapshot,layers:[...snapshot.layers,layer]},
    outcome:{created:true,layerId:outputLayerId,name,featureId,featureCount:1,revision}}
}
