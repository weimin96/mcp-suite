import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { MCP_LAYER_EXPORT_BYTES, savedFeatureSchemas, type SavedQueryInput, type SavedAggregateInput } from '@openlayers-mcp/contracts'

class QueryError extends Error {
  constructor(readonly code:'INVALID_QUERY'|'REVISION_CONFLICT', message:string, readonly currentRevision?:number) { super(message) }
}
const invalid=(message:string)=>new QueryError('INVALID_QUERY',message)
type Filter = SavedQueryInput['filter']
type Bbox = NonNullable<SavedQueryInput['bbox']>
export interface SavedFeatureRow {featureId:string|number; geometryType:string|null; properties:Record<string,unknown>|null; geometry?:unknown}
export interface SavedFeaturePage {layerId:string;revision:number;total:number;offset:number;nextOffset:number|null;rows:SavedFeatureRow[]}
interface Geo {coordinates?:unknown; geometries?:Geo[]; type:string}

/** Input is already validated on commit. Ignore supplied GeoJSON bbox metadata,
 * dimensions after XY, empty collections and non-coordinate foreign members. */
function envelope(geometry:string): string|null {
  const g=JSON.parse(geometry) as Geo|null
  if (!g) return null
  const box:Bbox=[Infinity,Infinity,-Infinity,-Infinity]
  function coords(c:unknown):void {
    if(!Array.isArray(c)) return
    if (typeof c[0]==='number' && typeof c[1]==='number') {
      box[0]=Math.min(box[0],c[0]);box[1]=Math.min(box[1],c[1])
      box[2]=Math.max(box[2],c[0]);box[3]=Math.max(box[3],c[1])
    } else for(const child of c) coords(child)
  }
  function walk(node:Geo):void {
    if (node.type==='GeometryCollection') for(const child of node.geometries ?? []) walk(child)
    else coords(node.coordinates)
  }
  walk(g)
  return Number.isFinite(box[0]) ? JSON.stringify(box) : null
}
function conditions(bbox:Bbox|undefined, filter:Filter, spatialIndex:boolean) {
  const terms:string[]=[], args:SQLInputValue[]=[]
  if (bbox) {
    const [w,s,e,n]=bbox, bounds=[w,e,s,n]
    if(spatialIndex) {
      // SQLite R*Tree bounds are outward-rounded float32. It supplies candidates
      // ONLY; recheck the original double coordinates for exact envelope overlap.
      terms.push('f.rowid IN (SELECT id FROM temp.ol_q_bbox WHERE east>=? AND west<=? AND north>=? AND south<=?)')
      // Float32 subnormal coordinates may round inward (or all the way to 0)
      // even with R*Tree's usual outward rounding. Expand the candidate window
      // by a minimum normal float; the exact binary64 predicate is unchanged.
      const pad=2**-126
      args.push(w-pad,e+pad,s-pad,n+pad)
    }
    terms.push('f.east>=? AND f.west<=? AND f.north>=? AND f.south<=?')
    args.push(...bounds)
  }
  if (filter) {
    let expr='p.key=? COLLATE BINARY'
    args.push(filter.field)
    switch(filter.op) {
      case 'exists': break
      case 'eq':
        if (filter.value===null) expr+=" AND p.type='null'"
        else if (typeof filter.value==='boolean') expr+=" AND p.type='"+(filter.value?'true':'false')+"'"
        else if (typeof filter.value==='number') {expr+=" AND p.type IN ('integer','real') AND CAST(p.value AS REAL)=?";args.push(filter.value)}
        else {expr+=" AND p.type='text' AND p.value=? COLLATE BINARY";args.push(filter.value)}
        break
      case 'contains': expr+=" AND p.type='text' AND ol_q_contains(p.value,?)"; args.push(filter.value); break
      default: {
        const op={lt:'<',lte:'<=',gt:'>',gte:'>='}[filter.op]
        expr+=" AND p.type IN ('integer','real') AND CAST(p.value AS REAL)"+op+"?"
        args.push(filter.value)
      }
    }
    terms.push('EXISTS (SELECT 1 FROM json_each(f.props) p WHERE '+expr+')')
  }
  return {where:terms.length?' WHERE '+terms.join(' AND '):'',args}
}

/** On-demand connection-private index of ONE bounded committed vector layer.
 * Never writes the durable SQLite schema. Warm pages and aggregates skip the
 * snapshot entirely. Invalidated by the content hash (including undo/redo),
 * sid and layer ID, so camera-only commits can safely reuse the index. */
export class SessionQueryReader {
  private readonly spatialIndex:boolean
  constructor(private readonly db:DatabaseSync) {
    this.spatialIndex=Boolean(db.prepare("SELECT sqlite_compileoption_used('ENABLE_RTREE') ok").get()?.ok)
    db.function('ol_q_envelope',{deterministic:true},(json)=>envelope(String(json)))
    db.function('ol_q_contains',{deterministic:true},(s,v)=>typeof s==='string' && typeof v==='string' && s.toLowerCase().includes(v.toLowerCase())?1:0)
    db.function('ol_q_project',{deterministic:true},(raw,list)=>{
      const props=JSON.parse(String(raw)) as Record<string,unknown>|null
      const fields=JSON.parse(String(list)) as string[]
      return JSON.stringify(Object.fromEntries(fields.filter(k=>props && Object.hasOwn(props,k)).map(k=>[k,props![k]])))
    })
    db.exec(`
      CREATE TEMP TABLE ol_q_cache(sid TEXT, layer TEXT, hash TEXT) STRICT;
      CREATE TEMP TABLE ol_q_features(
        fid ANY NOT NULL, id_json TEXT NOT NULL, kind TEXT, props TEXT NOT NULL, geom TEXT NOT NULL, box TEXT,
        west REAL AS (json_extract(box,'$[0]')) STORED, south REAL AS (json_extract(box,'$[1]')) STORED,
        east REAL AS (json_extract(box,'$[2]')) STORED, north REAL AS (json_extract(box,'$[3]')) STORED
      ) STRICT;
      CREATE INDEX temp.ol_q_order ON ol_q_features(fid);
    `)
    if(this.spatialIndex) db.exec('CREATE VIRTUAL TABLE temp.ol_q_bbox USING rtree(id,west,east,south,north)')
    else db.exec('CREATE INDEX temp.ol_q_west ON ol_q_features(west)') // SQLite builds without R*Tree
  }

  private prepareLayer(sid:string, p:SavedQueryInput|SavedAggregateInput) {
    const state=this.db.prepare('SELECT revision,layers_hash FROM main.ol_session WHERE sid=?').get(sid)
    const revision=Number(state?.revision??0)
    if (p.expectedRevision!==undefined && p.expectedRevision!==revision)
      throw new QueryError('REVISION_CONFLICT','Map changed; restart the query at the current revision ('+revision+')',revision)
    if (!state) throw invalid('Committed vector layer not found')
    const hash=String(state.layers_hash)
    if (this.db.prepare('SELECT 1 FROM temp.ol_q_cache WHERE sid=? AND layer=? AND hash=?').get(sid,p.layerId,hash)) return revision
    const layerFrom=" FROM main.ol_session s,json_each(s.layers_json) l WHERE s.sid=? AND (l.value ->> '$.id')=?"
    const layer=this.db.prepare("SELECT l.value ->> '$.type' kind"+layerFrom).get(sid,p.layerId)
    if (!layer) throw invalid('Committed vector layer not found')
    if (layer.kind==='remote-vector') throw invalid('Remote WFS features are not stored in SQLite; use query_viewport_features with a connected Viewer')
    if (layer.kind==='raster') throw invalid('Saved feature queries require a vector layer')
    // The caller surrounds this entire operation with one deferred transaction:
    // on error both cache marker and its rows roll back together.
    this.db.exec('DELETE FROM temp.ol_q_cache; DELETE FROM temp.ol_q_features')
    if(this.spatialIndex) this.db.exec('DELETE FROM temp.ol_q_bbox')
    this.db.prepare(`WITH layer(doc) AS MATERIALIZED (SELECT jsonb(l.value) `+layerFrom+`)
      INSERT INTO temp.ol_q_features(fid,id_json,kind,props,geom,box)
      SELECT f.value ->> '$.id',f.value -> '$.id',f.value ->> '$.geometry.type',
             coalesce(f.value -> '$.properties','null'),f.value -> '$.geometry',ol_q_envelope(f.value -> '$.geometry')
      FROM layer,json_each(layer.doc,'$.data.features') f`).run(sid,p.layerId)
    if(this.spatialIndex) this.db.exec('INSERT INTO temp.ol_q_bbox SELECT rowid,west,east,south,north FROM temp.ol_q_features WHERE west IS NOT NULL')
    this.db.prepare('INSERT INTO temp.ol_q_cache VALUES(?,?,?)').run(sid,p.layerId,hash)
    return revision
  }

  query(sid:string, raw:unknown):SavedFeaturePage {
    const parsed=savedFeatureSchemas.query_saved_features.safeParse(raw)
    if(!parsed.success) throw invalid('Invalid saved feature query: '+parsed.error.issues[0]?.message)
    const p=parsed.data
    if(p.offset>0 && p.expectedRevision===undefined) throw invalid('Supply expectedRevision from the first page when offset is nonzero')
    const revision=this.prepareLayer(sid,p), {where,args}=conditions(p.bbox,p.filter,this.spatialIndex)
    const from=' FROM temp.ol_q_features f'+where
    const total=Number(this.db.prepare('SELECT count(*) n'+from).get(...args)?.n)
    const result:SavedFeaturePage={layerId:p.layerId,revision,total,offset:p.offset,nextOffset:null,rows:[]}
    if(p.offset>=total) return result
    const fields=p.fields, projection=fields===undefined?'f.props':fields.length?'ol_q_project(f.props,?)':"'{}'"
    const projArgs=fields?.length ? [JSON.stringify(fields)] : []
    const columns="'featureId',json(f.id_json),'geometryType',f.kind,'properties',json("+projection+")"+
      (p.includeGeometry?",'geometry',json(f.geom)":"")
    // Select rowids before projecting the requested page. No geometry/property
    // blob from a skipped row crosses into JS. Limit each returned row to a
    // sentinel byte beyond the cap even for a single enormous stored attribute.
    const q=this.db.prepare('WITH page AS MATERIALIZED (SELECT f.rowid id'+from+' ORDER BY f.fid LIMIT ? OFFSET ?) '+
      'SELECT substr(CAST(json_object('+columns+') AS BLOB),1,?) body '+
      'FROM page JOIN temp.ol_q_features f ON f.rowid=page.id ORDER BY f.fid')
    let bytes=Buffer.byteLength(JSON.stringify({...result,nextOffset:100_000}))
    for (const row of q.iterate(...args,p.limit,p.offset,...projArgs,MCP_LAYER_EXPORT_BYTES+1)) {
      const body=row.body as Uint8Array
      if(body.byteLength>MCP_LAYER_EXPORT_BYTES) {
        if (!result.rows.length) throw invalid('Feature exceeds the 1 MiB reply limit; request fewer fields or omit geometry')
        break
      }
      const value=JSON.parse(Buffer.from(body).toString('utf8')) as SavedFeatureRow
      const size=Buffer.byteLength(JSON.stringify(value))+1
      if (bytes+size>MCP_LAYER_EXPORT_BYTES) {
        if (!result.rows.length) throw invalid('Feature exceeds the 1 MiB reply limit; request fewer fields or omit geometry')
        break
      }
      bytes+=size;result.rows.push(value)
    }
    const end=p.offset+result.rows.length
    result.nextOffset=end<total?end:null
    return result
  }

  aggregate(sid:string, raw:unknown) {
    const parsed=savedFeatureSchemas.aggregate_saved_features.safeParse(raw)
    if (!parsed.success) throw invalid('Invalid saved feature aggregation: '+parsed.error.issues[0]?.message)
    const p=parsed.data,revision=this.prepareLayer(sid,p),{where,args}=conditions(p.bbox,p.filter,this.spatialIndex)
    // LEFT JOIN preserves missing vs JSON null; casting just JSON numeric types
    // to REAL prevents integer overflow and never treats strings/bools as numbers.
    const row=this.db.prepare(`WITH values_ AS (
        SELECT a.type kind,CASE WHEN a.type IN ('integer','real') THEN CAST(a.value AS REAL) END n
        FROM temp.ol_q_features f LEFT JOIN json_each(f.props) a ON a.key=? COLLATE BINARY `+where+`)
      SELECT count(*) matched,count(n) numeric,count(*) FILTER (WHERE kind IS NULL) missing,
        count(*) FILTER (WHERE kind='null') nulls,min(n) min,max(n) max,sum(n) sum,avg(n) mean FROM values_`).get(p.field,...args)!
    const matchedCount=Number(row.matched),numericCount=Number(row.numeric),missingCount=Number(row.missing),nullCount=Number(row.nulls)
    if(numericCount && [row.sum,row.mean].some(n=>typeof n!=='number'||!Number.isFinite(n))) throw invalid('Numeric aggregation exceeds finite number range')
    return {layerId:p.layerId,revision,field:p.field,matchedCount,numericCount,missingCount,nullCount,
      nonNumericCount:matchedCount-numericCount-missingCount-nullCount,
      min:row.min as number|null,max:row.max as number|null,sum:row.sum as number|null,mean:row.mean as number|null}
  }
}
