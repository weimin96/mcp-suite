import {createHash,randomUUID} from 'node:crypto'
import type {DatabaseSync} from 'node:sqlite'
import {z} from 'zod'
import type {GeoJsonFeatureCollection,MapSessionSnapshot} from '@openlayers-mcp/contracts'
import {assertEditableTopology,parseFeatureCollection} from '@openlayers-mcp/core'

type Feature=GeoJsonFeatureCollection['features'][number]
type Id=string|number
type Change={featureId:Id;before:Feature|null;after:Feature|null;beforeIndex:number}
type Status='draft'|'submitted'|'approved'|'rejected'|'reverted'
type Action='submit'|'approve'|'reject'|'revert'
type Event={action:string;at:string;via:'viewer'|'mcp';mapRevision:number;note?:string}
type MapAccess={
  load:()=>{revision:number;snapshot:MapSessionSnapshot|null}
  commit:(revision:number,id:string,snapshot:MapSessionSnapshot)=>{revision:number}
}
export class ReviewError extends Error {readonly code='INVALID_REVIEW'}
function fail(message:string):never{throw new ReviewError(message)}
const id=z.union([z.string().min(1).max(1024),z.number().finite()])
const rev=z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const common={featureId:id}
const change=z.discriminatedUnion('op',[
  z.strictObject({...common,op:z.literal('patch'),set:z.unknown().optional(),unset:z.array(z.string().max(1024)).max(64).optional(),geometry:z.unknown().optional()}),
  z.strictObject({...common,op:z.literal('insert'),geometry:z.unknown(),properties:z.unknown().optional()}),
  z.strictObject({...common,op:z.literal('delete')}),
])
export const reviewSchemas={
  create_edit_review:z.strictObject({requestId:z.string().uuid(),title:z.string().trim().min(1).max(120),expectedRevision:rev,layerId:z.string().min(1).max(128),changes:z.array(change).min(1).max(100)}),
  list_edit_reviews:z.strictObject({offset:z.number().int().min(0).max(128).default(0),limit:z.number().int().min(1).max(100).default(25)}),
  get_edit_review:z.strictObject({reviewId:z.string().uuid()}),
  transition_edit_review:z.strictObject({reviewId:z.string().uuid(),expectedVersion:rev,action:z.enum(['submit','approve','reject','revert']),note:z.string().trim().max(300).optional()}),
}
export type ReviewTool=keyof typeof reviewSchemas
type Doc={id:string;title:string;layerId:string;status:Status;version:number;baseRevision:number;appliedRevision:number|null;updated:string;changes:Change[];audit:Event[]}
type Meta=Omit<Doc,'changes'|'audit'>
const json=(x:unknown)=>JSON.stringify(x,(_k,v:unknown)=>v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,(v as Record<string,unknown>)[k]])):v)
const bytes=(x:unknown)=>Buffer.byteLength(JSON.stringify(x))
const object=(x:unknown):x is Record<string,unknown>=>!!x&&typeof x==='object'&&!Array.isArray(x)&&(Object.getPrototypeOf(x)===Object.prototype||Object.getPrototypeOf(x)===null)
function asFeature(data:Feature){
  try {return parseFeatureCollection({type:'FeatureCollection',features:[data]},{maxFeatures:1,maxSerializedBytes:256*1024}).features[0]!}
  catch {return fail('审核要素不是有效 WGS84 GeoJSON，或超过 256 KiB')}
}
function dims(g:unknown):number[]{
  if(!object(g))return []
  const result:number[]=[]
  const scan=(a:unknown)=>{if(Array.isArray(a)){if(typeof a[0]==='number')result.push(a.length);else a.forEach(scan)}}
  if(g.type==='GeometryCollection'&&Array.isArray(g.geometries))return g.geometries.flatMap(dims)
  scan(g.coordinates);return result
}
const summary=({changes:_,audit:__,...meta}:Doc):Meta=>meta
const table='ol_edit_review'
/** The caller holds one SQLite transaction shared with the map's own commit/undo ledger. */
export function runReview(db:DatabaseSync,map:MapAccess,sid:string,tool:ReviewTool,raw:unknown,via:Event['via']):unknown {
  let serialized:number
  try{serialized=bytes(raw)}catch{return fail('审核请求不是有效 JSON')}
  if(serialized>384*1024)fail('审核请求超过 384 KiB')
  if(!db.isTransaction)throw new Error('Review transaction required')
  db.exec(`CREATE TABLE IF NOT EXISTS ${table}(
    sid TEXT NOT NULL REFERENCES ol_session(sid), id TEXT NOT NULL, updated TEXT NOT NULL,
    meta TEXT NOT NULL, changes TEXT NOT NULL, audit TEXT NOT NULL,
    request_id TEXT NOT NULL, fingerprint TEXT NOT NULL, PRIMARY KEY(sid,id), UNIQUE(sid,request_id)) STRICT`)
  const check=<T>(schema:z.ZodType<T>):T=>{const p=schema.safeParse(raw);if(!p.success)fail('审核参数格式无效');return p.data}
  const load=(id:string):Doc=>{
    const row=db.prepare('SELECT meta,changes,audit FROM '+table+' WHERE sid=? AND id=?').get(sid,id)
    if(!row)fail('此会话中没有该审核单')
    return {...JSON.parse(String(row.meta)),changes:JSON.parse(String(row.changes)),audit:JSON.parse(String(row.audit))}
  }
  const now=new Date().toISOString()
  if(tool==='list_edit_reviews'){
    const {offset,limit}=check(reviewSchemas.list_edit_reviews)
    const rows=db.prepare('SELECT meta FROM '+table+' WHERE sid=? ORDER BY updated DESC,id LIMIT ? OFFSET ?').all(sid,limit+1,offset)
    return {items:rows.slice(0,limit).map(r=>JSON.parse(String(r.meta))),nextOffset:rows.length>limit?offset+limit:null}
  }
  if(tool==='get_edit_review')return load(check(reviewSchemas.get_edit_review).reviewId)
  const {revision,snapshot}=map.load()
  if(!snapshot)fail('会话还没有已保存的本地地图')
  const getLayer=(id:string)=>{
    const layer=snapshot.layers.find(l=>l.id===id)
    if(!layer)fail('找不到该本地图层')
    if(layer.type==='remote-vector'||layer.type==='raster')fail('远程或栅格图层不可通过审核修改')
    return layer
  }
  if(tool==='create_edit_review'){
    const p=check(reviewSchemas.create_edit_review)
    const fingerprint=createHash('sha256').update(json(p)).digest('hex')
    const retry=db.prepare('SELECT id,fingerprint FROM '+table+' WHERE sid=? AND request_id=?').get(sid,p.requestId)
    if(retry){if(retry.fingerprint!==fingerprint)fail('请求 ID 已用于另一份草稿');return {...load(String(retry.id)),replayed:true}}
    if(revision!==p.expectedRevision)fail('地图版本冲突，请刷新后重新创建草稿')
    const layer=getLayer(p.layerId), byId=new Map(layer.data.features.map((f,i)=>[f.id,{f,i}])), occupiedIds=new Set(layer.data.features.map(f=>String(f.id)))
    const changes:Change[]=[],touched=new Set<string>()
    for(const c of p.changes){
      const key=String(c.featureId)
      if(touched.has(key))fail('重复的要素 ID')
      touched.add(key)
      const current=byId.get(c.featureId),before=current?.f??null
      if(c.op==='insert'?occupiedIds.has(key):!before)fail('要素不存在、已存在或 ID 类型不匹配')
      if(c.op!=='patch'&&layer.type!=='geojson')fail('仅本地 GeoJSON 图层支持审核新增和删除')
      let after:Feature|null=null
      if(c.op==='insert'){
        if(c.properties!==undefined&&c.properties!==null&&!object(c.properties))fail('要素属性必须是对象或 null')
        after=asFeature({type:'Feature',id:c.featureId,properties:(c.properties??null) as Record<string,unknown>|null,geometry:c.geometry as Feature['geometry']})
      }
      if(c.op==='patch'&&before){
        after=structuredClone(before)
        if(c.set!==undefined&&!object(c.set))fail('设置属性必须是 JSON 对象')
        const entries=Object.entries(c.set??{}),unset=c.unset??[],fields=[...entries.map(([k])=>k),...unset]
        if(fields.length>64||fields.some(k=>k.length>1024)||new Set(fields).size!==fields.length)fail('一项修改最多包含 64 个不重复字段')
        if(fields.length){
          const props=new Map(Object.entries(after.properties??{}));for(const k of unset)props.delete(k);for(const [k,v] of entries)props.set(k,v)
          after.properties=Object.fromEntries(props)
        }
        if(Object.hasOwn(c,'geometry')){
          after.geometry=c.geometry as Feature['geometry']
          if(layer.type!=='geojson'&&before.geometry?.type!==after.geometry?.type)fail('不能改变此图层的几何类型')
        }
        after=asFeature(after)
        if(Object.hasOwn(c,'geometry')){
          const a=dims(before.geometry),b=dims(after.geometry)
          const widest=a.reduce((m,d)=>Math.max(m,d),2)
          if(widest>2&&(!b.length||b.some(d=>d<widest)))fail('审核不允许隐式丢弃 Z/M 维度')
        }
      }
      if(after&&(c.op==='insert'||'geometry' in c)){
        try{assertEditableTopology(after.geometry)}catch{fail('几何拓扑未通过校验')}
      }
      if(json(before)!==json(after))changes.push({featureId:c.featureId,before,after,beforeIndex:current?.i??-1})
    }
    if(!changes.length)fail('草稿没有实际变更')
    const payload=JSON.stringify(changes),size=Buffer.byteLength(payload)
    if(size>512*1024)fail('完整前后对比超过 512 KiB，请拆分审核')
    const usage=db.prepare('SELECT COUNT(*) n,COALESCE(SUM(length(CAST(changes AS BLOB))),0) b FROM '+table+' WHERE sid=?').get(sid)!
    if(Number(usage.n)>=128||Number(usage.b)+size>16*1024*1024)fail('本会话审核记录已达到容量上限（128 单或 16 MiB）')
    const doc:Doc={id:randomUUID(),title:p.title,layerId:p.layerId,status:'draft',version:1,baseRevision:revision,appliedRevision:null,updated:now,changes,
      audit:[{action:'create',at:now,via,mapRevision:revision}]}
    db.prepare('INSERT INTO '+table+'(sid,id,updated,meta,changes,audit,request_id,fingerprint) VALUES(?,?,?,?,?,?,?,?)').run(sid,doc.id,now,JSON.stringify(summary(doc)),payload,JSON.stringify(doc.audit),p.requestId,fingerprint)
    return doc
  }
  const p=check(reviewSchemas.transition_edit_review),doc=load(p.reviewId)
  if(doc.version!==p.expectedVersion){
    const receipt=p.expectedVersion>=1?doc.audit[p.expectedVersion]:undefined
    if(receipt?.action===p.action&&receipt.note===(p.note||undefined))return {...doc,replayed:true,receipt}
    fail('审核单版本冲突，请重新读取')
  }
  const from:Record<Action,Status[]>={submit:['draft'],approve:['submitted'],reject:['draft','submitted'],revert:['approved']}
  if(!from[p.action].includes(doc.status))fail('此审核状态不允许该操作')
  let changedRevision=revision
  if(p.action==='approve'||p.action==='revert'){
    const reverse=p.action==='revert',layer=getLayer(doc.layerId)
    if(reverse&&doc.appliedRevision!==revision)fail('批准后地图版本已改变；不会覆盖后续改动。请新建反向草稿')
    const expected=new Map(doc.changes.map(c=>[c.featureId,reverse?c.after:c.before]))
    const replacements=new Map(doc.changes.map(c=>[c.featureId,reverse?c.before:c.after]))
    const originalIndex=new Map(doc.changes.map(c=>[c.featureId,c.beforeIndex]))
    const found=new Set<Id>()
    const next:Feature[]=[]
    for(const [index,f] of layer.data.features.entries()){
      if(f.id===undefined||!expected.has(f.id)){next.push(f);continue}
      if(json(f)!==json(expected.get(f.id))||(!reverse&&replacements.get(f.id)===null&&originalIndex.get(f.id)!==index))fail('要素发生冲突；未应用任何修改')
      found.add(f.id);const value=replacements.get(f.id);if(value)next.push(value)
    }
    const occupied=new Set(next.map(f=>String(f.id)))
    const order=reverse?[...doc.changes].sort((a,b)=>a.beforeIndex-b.beforeIndex):doc.changes
    for(const {featureId:id,beforeIndex} of order)if(!found.has(id)){
      const target=expected.get(id)
      if(target!==null||occupied.has(String(id)))fail('要素已删除或发生 ID 冲突；未应用任何修改')
      const v=replacements.get(id);if(v){if(reverse)next.splice(beforeIndex,0,v);else next.push(v);occupied.add(String(id))}
    }
    layer.data.features=next
    changedRevision=map.commit(revision,'review-'+doc.id+'-'+p.action,snapshot).revision
    if(!reverse)doc.appliedRevision=changedRevision
  }
  doc.status=({submit:'submitted',approve:'approved',reject:'rejected',revert:'reverted'} as const)[p.action]
  doc.version++;doc.updated=now;doc.audit.push({action:p.action,at:now,via,mapRevision:changedRevision,...(p.note?{note:p.note}:{})})
  db.prepare('UPDATE '+table+' SET updated=?,meta=?,audit=? WHERE sid=? AND id=?').run(now,JSON.stringify(summary(doc)),JSON.stringify(doc.audit),sid,doc.id)
  return doc
}
