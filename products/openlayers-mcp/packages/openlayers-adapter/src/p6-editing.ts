import type Feature from 'ol/Feature.js'
import type Geometry from 'ol/geom/Geometry.js'
import type VectorSource from 'ol/source/Vector.js'
import { editingSchemas } from '@openlayers-mcp/contracts'
import { parseAttributePatch, patchAttributes } from '@openlayers-mcp/core'
import { featureAt } from './feature-workflow.js'
import { geometryVersion, preparePropertyReplacements, propertiesOf } from './geojson-layer.js'

type BatchAction = 'preview_batch_attributes'|'apply_batch_attributes'
type FieldValue = {present:false} | {present:true;value:unknown} | {present:true;omittedBytes:number}
type FieldChange = {field:string;before:FieldValue;after:FieldValue}
const bytes=(s:string)=>new TextEncoder().encode(s).byteLength
export function executeBatchAttributes(action:BatchAction,raw:Record<string,unknown>,source:VectorSource<Feature<Geometry>>) {
  const p=editingSchemas[action].parse(raw)
  // One shared validator/derivation keeps this live batch and the Runtime's
  // feature patch on exactly the same attribute semantics.
  const patch=parseAttributePatch(p.set,p.unset)
  const targets=p.targets.map(t=>({...t,feature:featureAt(source,t.featureId)}))
  if(new Set(targets.map(t=>t.featureId)).size!==targets.length)throw new TypeError('Duplicate target feature ID')
  for(const {feature,expectedRevision,featureId} of targets){
    if(geometryVersion(feature)!==expectedRevision)throw new Error('Feature changed; read it again: '+JSON.stringify(featureId))
  }

  const rows:{featureId:string|number;changes:FieldChange[]}[]=[],edits:Parameters<typeof preparePropertyReplacements>[0][number][]=[]
  let truncated=false, remaining=32*1024
  function fieldValue(props:Record<string,unknown>|null,name:string):FieldValue {
    if(!props || !Object.hasOwn(props,name))return {present:false}
    const value=props[name],size=bytes(JSON.stringify(value))
    if(size>512){truncated=true;return {present:true,omittedBytes:size}}
    return {present:true,value:structuredClone(value)}
  }
  for(const {feature,featureId,expectedRevision} of targets) {
    const old=propertiesOf(feature),{properties:updated,modified}=patchAttributes(old,patch)
    if(!modified.length)continue
    edits.push({feature,expectedRevision,properties:updated})
    if(rows.length>=20 || remaining<=0){truncated=true;continue}
    const changes:FieldChange[]=[]
    remaining-=bytes(JSON.stringify({featureId,changes:[]}))+1
    for(const field of modified){
      const change={field,before:fieldValue(old,field),after:fieldValue(updated,field)}
      const cost=bytes(JSON.stringify(change))+1
      if(cost>remaining){truncated=true;remaining=0;break}
      changes.push(change);remaining-=cost
    }
    if(changes.length)rows.push({featureId,changes})
  }
  // Both preview and apply validate every final properties object, including the
  // single-feature edit size limit, before anything is visible to observers.
  const commit=preparePropertyReplacements(edits)
  if(action==='apply_batch_attributes')commit()
  return {layerId:p.layerId,matched:targets.length,changed:edits.length,rows,truncated,applied:action==='apply_batch_attributes'}
}
