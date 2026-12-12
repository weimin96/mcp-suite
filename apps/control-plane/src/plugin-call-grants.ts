import {randomBytes,randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import {isPluginId} from '@mcp-suite/control-contracts/plugin-manifest';
import {controlProducts,isControlUuid} from '@mcp-suite/control-contracts';
import {Fault,digest} from './model.js';
import type {PluginAccessStore} from './plugin-access.js';
const prefix='mcpcall_';
const columns='id,source_id AS sourceId,target_id AS targetId,key_hint AS keyHint,created_at AS createdAt,revoked_at AS revokedAt,expires_at AS expiresAt,tools_json AS toolsJson,source_revision AS sourceRevision';
const legacy=new Set(controlProducts.map(p=>'product.'+p));
const activeFrom=`FROM mcp_plugin_call_grants g
  JOIN mcp_plugins s ON s.id=g.source_id AND s.runtime_owner=g.source_owner
  JOIN mcp_plugins t ON t.id=g.target_id AND t.runtime_owner=g.target_owner`;
const activeWhere=`g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at>?)
    AND s.desired_state='enabled'
    AND (g.source_revision IS NULL OR g.source_revision=s.runtime_revision)
    AND NOT EXISTS(SELECT 1 FROM mcp_plugin_upgrades u WHERE u.plugin_id=s.id AND u.status='running')
    AND EXISTS(SELECT 1 FROM json_each(s.manifest,'$.permissions.calls') WHERE value=g.target_id)`;
function principal(db:DatabaseSync,id:string){
  const row=db.prepare('SELECT runtime_owner AS owner,runtime_revision AS revision,manifest,desired_state AS desiredState FROM mcp_plugins WHERE id=?').get(id);
  if(!row)throw new Fault(404,'插件不存在');
  return {owner:String(row.owner),revision:Number(row.revision),manifest:JSON.parse(String(row.manifest)),desiredState:row.desiredState};
}
function liveGrant(db:DatabaseSync,hash:string,id?:string){
  const now=new Date().toISOString();
  const fields='g.source_id AS sourceId,g.target_id AS targetId,g.tools_json AS toolsJson';
  return db.prepare(`SELECT l.id,${fields} ${activeFrom}
    JOIN mcp_plugin_call_leases l ON l.grant_id=g.id
    WHERE ${activeWhere} AND g.source_revision IS NOT NULL
    AND l.key_hash=? AND l.expires_at>? AND (? IS NULL OR l.id=?)
    AND l.source_revision=s.runtime_revision AND l.target_revision=t.runtime_revision
    AND t.desired_state='enabled'
    AND NOT EXISTS(SELECT 1 FROM mcp_plugin_upgrades u WHERE u.plugin_id=t.id AND u.status='running')`)
    .get(now,hash,now,id??null,id??null)??db.prepare(`SELECT g.id,${fields} ${activeFrom}
    WHERE ${activeWhere} AND g.source_revision IS NULL AND g.key_hash=? AND (? IS NULL OR g.id=?)`)
    .get(now,hash,id??null,id??null);
}
function enrollment(db:DatabaseSync,hash:string){
  const row=db.prepare(`SELECT g.id,g.source_id AS sourceId,g.target_id AS targetId,g.source_revision AS sourceRevision,
    t.runtime_revision AS targetRevision,g.expires_at AS expiresAt ${activeFrom}
    WHERE ${activeWhere} AND g.source_revision IS NOT NULL AND g.key_hash=?
    AND t.desired_state='enabled'
    AND NOT EXISTS(SELECT 1 FROM mcp_plugin_upgrades u WHERE u.plugin_id=t.id AND u.status='running')`).get(new Date().toISOString(),hash);
  if(!row)throw new Fault(401,'登记凭据无效或运行代际已变更');
  return {id:String(row.id),sourceId:String(row.sourceId),targetId:String(row.targetId),sourceRevision:Number(row.sourceRevision),targetRevision:Number(row.targetRevision),expiresAt:String(row.expiresAt)};
}
function enrollmentHash(header:string|undefined){
  const raw=/^Bearer (mcpenroll_[A-Za-z0-9_-]{43})$/i.exec(header??'')?.[1];
  if(!raw)throw new Fault(401,'登记凭据无效');
  return digest(raw);
}
export function inspectCallEnrollment(store:PluginAccessStore,header:string|undefined){
  const hash=enrollmentHash(header);
  return store.pluginAccessRead(db=>enrollment(db,hash));
}
export function exchangeCallEnrollment(store:PluginAccessStore,header:string|undefined,expected:ReturnType<typeof inspectCallEnrollment>,ttl:unknown){
  if(ttl===undefined)ttl=300;
  if(typeof ttl!=='number'||!Number.isInteger(ttl)||ttl<30||ttl>300)throw new Fault(400,'调用租约有效期须为 30–300 秒');
  const hash=enrollmentHash(header);
  return store.pluginAccessWrite(db=>{
    const row=enrollment(db,hash);
    if(row.id!==expected.id||row.sourceRevision!==expected.sourceRevision||row.targetRevision!==expected.targetRevision)throw new Fault(409,'签发期间运行代际已变更');
    const now=new Date().toISOString(),expiresAt=new Date(Math.min(Date.now()+Number(ttl)*1000,Date.parse(row.expiresAt))).toISOString();
    if(Date.parse(expiresAt)-Date.now()<1000)throw new Fault(401,'登记凭据即将过期');
    db.prepare(`DELETE FROM mcp_plugin_call_leases WHERE expires_at<=? OR NOT EXISTS(
      SELECT 1 ${activeFrom} WHERE g.id=mcp_plugin_call_leases.grant_id
      AND ${activeWhere} AND g.source_revision IS NOT NULL
      AND mcp_plugin_call_leases.source_revision=s.runtime_revision
      AND mcp_plugin_call_leases.target_revision=t.runtime_revision
      AND t.desired_state='enabled')`).run(now,now);
    if(Number(db.prepare('SELECT count(*) AS n FROM mcp_plugin_call_leases WHERE grant_id=?').get(row.id)?.n)>=8||
      Number(db.prepare('SELECT count(*) AS n FROM mcp_plugin_call_leases').get()?.n)>=4096)throw new Fault(429,'调用租约数量已达上限');
    const key=prefix+randomBytes(32).toString('base64url'),id=randomUUID();
    db.prepare('INSERT INTO mcp_plugin_call_leases(id,grant_id,key_hash,source_revision,target_revision,created_at,expires_at) VALUES(?,?,?,?,?,?,?)').run(id,row.id,digest(key),row.sourceRevision,row.targetRevision,now,expiresAt);
    return {key,expiresAt,sourceId:row.sourceId,targetId:row.targetId};
  });
}
export function issueCallGrant(store:PluginAccessStore,source:unknown,target:unknown,options:{tools?:unknown;ttlSeconds?:unknown;mode?:unknown}={}){
  const tools=options.tools,mode=options.mode??'direct';
  if(mode!=='direct'&&mode!=='lease')throw new Fault(400,'无效的调用凭据模式');
  if(tools!==undefined&&(!Array.isArray(tools)||!tools.length||tools.length>64||!tools.every(v=>typeof v==='string'&&/^[A-Za-z0-9_.-]{1,128}$/.test(v))||new Set(tools).size!==tools.length))throw new Fault(400,'无效的工具授权范围');
  if(mode==='lease'&&tools===undefined)throw new Fault(400,'租约模式必须明确授权工具');
  const ttl=options.ttlSeconds??86400;
  if(typeof ttl!=='number'||!Number.isInteger(ttl)||ttl<60||ttl>2592000)throw new Fault(400,'调用授权有效期须为 60–2592000 秒');
  const expiresAt=new Date(Date.now()+ttl*1000).toISOString();
  const toolsJson=tools===undefined?null:JSON.stringify([...tools as string[]].sort());
  if(!isPluginId(source)||!isPluginId(target)||source===target||legacy.has(target))throw new Fault(400,'无效的跨插件授权');
  return store.pluginAccessWrite(db=>{
    const s=principal(db,source),t=principal(db,target);
    if(!s.manifest.permissions?.calls?.includes(target)||!t.manifest.capabilities.includes('mcp'))throw new Fault(403,'源插件未声明调用权限或目标不支持 MCP');
    if(mode==='lease'&&s.desiredState!=='enabled')throw new Fault(409,'登记凭据需要源插件已启用');
    // Expired or superseded enrollments no longer reserve a source/target edge.
    const now=new Date().toISOString();
    db.prepare(`UPDATE mcp_plugin_call_grants SET revoked_at=? WHERE revoked_at IS NULL AND
      ((expires_at IS NOT NULL AND expires_at<=?) OR (source_revision IS NOT NULL AND NOT EXISTS(
      SELECT 1 FROM mcp_plugins s WHERE s.id=source_id AND s.runtime_owner=source_owner AND s.runtime_revision=source_revision)))`).run(now,now);
    if(db.prepare(`WITH RECURSIVE reach(id) AS (SELECT ? UNION SELECT g.target_id FROM mcp_plugin_call_grants g JOIN reach r ON g.source_id=r.id WHERE g.revoked_at IS NULL) SELECT 1 FROM reach WHERE id=?`).get(target,source))throw new Fault(409,'跨插件授权会形成循环依赖');
    if(db.prepare('SELECT 1 FROM mcp_plugin_call_grants WHERE source_owner=? AND target_owner=? AND revoked_at IS NULL').get(s.owner,t.owner))throw new Fault(409,'授权已存在，请先撤销');
    const id=randomUUID(),keyPrefix=mode==='lease'?'mcpenroll_':prefix,key=keyPrefix+randomBytes(32).toString('base64url'),createdAt=now,keyHint=keyPrefix+'••••'+key.slice(-4);
    const sourceRevision=mode==='lease'?s.revision:null;
    db.prepare('INSERT INTO mcp_plugin_call_grants(id,source_id,source_owner,target_id,target_owner,key_hash,key_hint,created_at,expires_at,tools_json,source_revision) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(id,source,s.owner,target,t.owner,digest(key),keyHint,createdAt,expiresAt,toolsJson,sourceRevision);
    return {key,record:{id,sourceId:source,targetId:target,keyHint,createdAt,revokedAt:null,expiresAt,tools:toolsJson?JSON.parse(toolsJson):null,mode,sourceRevision}};
  });
}
export function listCallGrants(store:PluginAccessStore){return store.pluginAccessRead(db=>{
  const revisions=new Map(db.prepare('SELECT id,runtime_revision AS revision FROM mcp_plugins').all().map(r=>[r.id,r.revision]));
  return db.prepare('SELECT '+columns+' FROM mcp_plugin_call_grants ORDER BY created_at,id').all().map(({toolsJson,...row})=>({...row,mode:row.sourceRevision===null?'direct':'lease',stale:row.sourceRevision!==null&&revisions.get(row.sourceId)!==row.sourceRevision,tools:typeof toolsJson==='string'?JSON.parse(toolsJson):null}));
});}
export function revokeCallGrant(store:PluginAccessStore,id:unknown){
  if(!isControlUuid(id))throw new Fault(400,'无效的调用授权 ID');
  return store.pluginAccessWrite(db=>{
    if(!db.prepare('UPDATE mcp_plugin_call_grants SET revoked_at=coalesce(revoked_at,?) WHERE id=?').run(new Date().toISOString(),id).changes)throw new Fault(404,'授权不存在');
    return {id,revoked:true};
  });
}
export function callCredential(store:PluginAccessStore,raw:string){
  if(!raw.startsWith(prefix))return;
  const hash=digest(raw);
  return store.pluginAccessRead(db=>{
    const row=liveGrant(db,hash);
    if(!row)return;
    return {kind:'plugin' as const,id:String(row.id),hash,sourceId:String(row.sourceId),grants:new Set([String(row.targetId)]),tools:typeof row.toolsJson==='string'?new Set<string>(JSON.parse(row.toolsJson)):undefined};
  });
}
export function checkCallGrant(store:PluginAccessStore,credential:{id:string;hash:string;sourceId:string},target:string){
  return store.pluginAccessRead(db=>{
    const row=liveGrant(db,credential.hash,credential.id);
    return row?.sourceId===credential.sourceId&&row?.targetId===target;
  });
}
