import type Feature from 'ol/Feature.js'
import type Geometry from 'ol/geom/Geometry.js'
import type VectorSource from 'ol/source/Vector.js'
import { editingSchemas } from '@openlayers-mcp/contracts'
import { featureAt } from './feature-workflow.js'
import { geometryVersion, preparePropertyReplacements, propertiesOf } from './geojson-layer.js'

type BatchAction = 'preview_batch_attributes'|'apply_batch_attributes'
type FieldValue = {present:false} | {present:true;value:unknown} | {present:true;omittedBytes:number}
type FieldChange = {field:string;before:FieldValue;after:FieldValue}
const bytes=(s:string)=>new TextEncoder().encode(s).byteLength
const plain=(v:unknown):v is Record<string,unknown>=>v!==null && typeof v==='object' &&
  (Object.getPrototypeOf(v)===Object.prototype || Object.getPrototypeOf(v)===null)
function checkValue(value:unknown,depth=0):void {
  if(depth>64)throw new RangeError('Attribute value exceeds 64 nested levels')
  if(value===null || typeof value==='string' || typeof value==='boolean' || (typeof value==='number'&&Number.isFinite(value)))return
  if(Array.isArray(value)){for(const v of value)checkValue(v,depth+1);return}
  if(plain(value)){for(const v of Object.values(value))checkValue(v,depth+1);return}
  throw new TypeError('Attribute values must be JSON values')
}
function same(a:unknown,b:unknown):boolean {
  if(a===b)return true
  if(Array.isArray(a) && Array.isArray(b))return a.length===b.length && a.every((v,i)=>same(v,b[i]))
  if(!plain(a)||!plain(b))return false
  const keys=Object.keys(a)
  return keys.length===Object.keys(b).length && keys.every(k=>Object.hasOwn(b,k)&&same(a[k],b[k]))
}
export function executeBatchAttributes(action:BatchAction,raw:Record<string,unknown>,source:VectorSource<Feature<Geometry>>) {
  const p=editingSchemas[action].parse(raw),set=p.set===undefined?{}:p.set,unset=p.unset??[]
  if(!plain(set))throw new TypeError('set must be an object of literal attribute names and JSON values')
  const fields=[...Object.keys(set),...unset]
  if(!fields.length || fields.length>64 || new Set(fields).size!==fields.length || fields.some(k=>k.length>1024))
    throw new TypeError('Supply 1–64 distinct fields for set/unset, each at most 1024 characters')
  checkValue(set)
  if(bytes(JSON.stringify(set))>64*1024)throw new RangeError('Attribute patch exceeds 64 KiB')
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
    const old=propertiesOf(feature),updated={...old}
    const modified:string[]=[]
    for(const k of fields){
      if(Object.hasOwn(set,k)){
        if(old && Object.hasOwn(old,k) && same(old[k],set[k]))continue
        // Define a data member; "__proto__" is a legitimate literal attribute.
        Object.defineProperty(updated,k,{value:set[k],configurable:true,writable:true,enumerable:true})
      } else {
        if(!Object.hasOwn(updated,k))continue
        delete updated[k]
      }
      modified.push(k)
    }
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
