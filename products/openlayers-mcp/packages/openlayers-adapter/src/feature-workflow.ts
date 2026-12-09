import type Feature from 'ol/Feature.js'
import type Geometry from 'ol/geom/Geometry.js'
import type VectorSource from 'ol/source/Vector.js'
import {transformExtent} from 'ol/proj.js'
import {featureWorkflowSchemas, type FeatureWorkflowTool} from '@openlayers-mcp/contracts'
import {assertEditableTopology,createStableId,parseFeatureCollection} from '@openlayers-mcp/core'
import {geometryVersion,MCP_EXPORT_BYTES,propertiesOf,readLayerFeatures,replaceFeatureProperties,writeLayerFeatures} from './geojson-layer.js'

type Source = VectorSource<Feature<Geometry>>
type Id = string | number
export function featureAt(source:Source, id:Id) {
  const feature = source.getFeatureById(id)
  if (!feature || Array.isArray(feature) || typeof feature.getId !== 'function' || feature.getId() !== id)
    throw new Error('Feature not found: ' + JSON.stringify(id))
  return feature
}
function compareId(a:Id,b:Id) {
  if (typeof a !== typeof b) return typeof a === 'number' ? -1 : 1
  return a<b ? -1 : a>b ? 1 : 0
}
export function selectedGeoJson(source:Source, ids:Id[], maxBytes?:number) {
  if (!ids.length) throw new Error('No features selected')
  if (new Set(ids).size!==ids.length) throw new Error('Duplicate feature IDs in selection')
  return writeLayerFeatures(ids.map(id=>featureAt(source,id)),maxBytes)
}
function resultSize(value:unknown) {return new TextEncoder().encode(JSON.stringify(value)).length}
export function executeFeatureWorkflow(action:FeatureWorkflowTool, raw:Record<string,unknown>, source:Source, fixedType?:string,
  queryOptions:{idOf?:(feature:Feature<Geometry>)=>Id;readOnly?:boolean;responseBudget?:number}={}) {
  switch (action) {
    case 'get_feature': {
      const p=featureWorkflowSchemas[action].parse(raw),feature=featureAt(source,p.featureId)
      const result={layerId:p.layerId, revision:geometryVersion(feature), feature:writeLayerFeatures([feature],MCP_EXPORT_BYTES).features[0]}
      if(resultSize(result)>MCP_EXPORT_BYTES) throw new RangeError('Feature exceeds MCP response limit; use Viewer export')
      return result
    }
    case 'insert_feature': {
      const p=featureWorkflowSchemas[action].parse(raw)
      if ((source.getFeaturesCollection()?.getLength() ?? source.getFeatures().length)>=100_000) throw new RangeError('Layer feature limit exceeded')
      const id=p.feature.id??createStableId('feature')
      if (source.getFeatureById(id)) throw new Error('Duplicate GeoJSON feature ID: '+id)
      const data=parseFeatureCollection({type:'FeatureCollection',features:[{...p.feature,id}]},{maxFeatures:1,maxSerializedBytes:MCP_EXPORT_BYTES})
      if (fixedType && data.features[0]!.geometry?.type!==fixedType) throw new Error('This layer requires '+fixedType+' geometry')
      assertEditableTopology(data.features[0]!.geometry)
      const feature=readLayerFeatures(data,p.layerId)[0]!
      source.addFeature(feature)
      return {layerId:p.layerId, featureId:id, revision:geometryVersion(feature)}
    }
    case 'delete_feature': {
      const p=featureWorkflowSchemas[action].parse(raw), feature=featureAt(source,p.featureId)
      if (geometryVersion(feature)!==p.expectedRevision) throw new Error('Feature changed; read it again before deleting')
      source.removeFeature(feature)
      return {layerId:p.layerId, featureId:p.featureId, deleted:true}
    }
    case 'update_feature_properties': {
      const p=featureWorkflowSchemas[action].parse(raw), feature=featureAt(source,p.featureId)
      return {layerId:p.layerId,featureId:p.featureId,...replaceFeatureProperties(feature,p.expectedRevision,p.properties)}
    }
    case 'export_selected_geojson': {
      const p=featureWorkflowSchemas[action].parse(raw)
      return selectedGeoJson(source,p.featureIds,MCP_EXPORT_BYTES)
    }
    case 'query_features': {
      const {layerId, bbox, fields,filter,offset,limit}=featureWorkflowSchemas[action].parse(raw)
      const features:Feature<Geometry>[]=[]
      const visit=(f:Feature<Geometry>)=>{
        if (filter) {
          const props=propertiesOf(f)
          if (!props || !Object.hasOwn(props,filter.field)) return
          const v=props[filter.field]
          switch(filter.op) {
            case 'eq': if (v!==filter.value) return; break
            case 'contains': if(typeof v!=='string'||!v.toLowerCase().includes(filter.value.toLowerCase())) return; break
            case 'lt': if(typeof v!=='number'||!(v<filter.value)) return; break
            case 'lte': if(typeof v!=='number'||!(v<=filter.value)) return; break
            case 'gt': if(typeof v!=='number'||!(v>filter.value)) return; break
            case 'gte': if(typeof v!=='number'||!(v>=filter.value)) return; break
            case 'exists': break
          }
        }
        features.push(f)
      }
      if (bbox) source.forEachFeatureIntersectingExtent(transformExtent(bbox,'EPSG:4326','EPSG:3857'),visit)
      else (source.getFeaturesCollection()?.getArray()??source.getFeatures()).forEach(visit)
      const idOf=queryOptions.idOf??((f:Feature<Geometry>)=>f.getId()!)
      features.sort((a,b)=>compareId(idOf(a),idOf(b)))
      const rows=[]
      let bytes=resultSize({layerId,offset,total:features.length,nextOffset:Number.MAX_SAFE_INTEGER,rows:[]})
      for (const f of features.slice(offset, offset+limit)) {
        const attr=propertiesOf(f)
        const properties = fields ? Object.fromEntries(fields.filter(k=>attr && Object.hasOwn(attr,k)).map(k=>[k,attr![k]])) : attr
        const row={featureId:idOf(f),geometryType:f.getGeometry()?.getType()??null,...(queryOptions.readOnly?{}:{revision:geometryVersion(f)}),properties:structuredClone(properties)}
        const size=resultSize(row)+1
        if (bytes+size>(queryOptions.responseBudget??MCP_EXPORT_BYTES)) {
          if (!rows.length) throw new RangeError('Feature attributes exceed result limit; select fewer fields or use fields:[]')
          break
        }
        bytes+=size;rows.push(row)
      }
      const end=offset+rows.length
      return {layerId,offset,total:features.length,nextOffset:end<features.length?end:null,rows}
    }
  }
}
