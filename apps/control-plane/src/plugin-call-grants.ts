import {randomBytes,randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import {isPluginId} from '@mcp-suite/control-contracts/plugin-manifest';
import {controlProducts,isControlUuid} from '@mcp-suite/control-contracts';
import {Fault,digest} from './model.js';
import type {PluginAccessStore} from './plugin-access.js';
const prefix='mcpcall_';
const columns='id,source_id AS sourceId,target_id AS targetId,key_hint AS keyHint,created_at AS createdAt,revoked_at AS revokedAt,expires_at AS expiresAt,tools_json AS toolsJson';
const legacy=new Set(controlProducts.map(p=>'product.'+p));
function principal(db:DatabaseSync,id:string){
  const row=db.prepare('SELECT runtime_owner AS owner,manifest,desired_state AS desiredState FROM mcp_plugins WHERE id=?').get(id);
  if(!row)throw new Fault(404,'插件不存在');
  return {owner:String(row.owner),manifest:JSON.parse(String(row.manifest)),desiredState:row.desiredState};
}
function liveGrant(db:DatabaseSync,hash:string,id?:string){
  return db.prepare(`SELECT g.id,g.source_id AS sourceId,g.target_id AS targetId,g.tools_json AS toolsJson
    FROM mcp_plugin_call_grants g JOIN mcp_plugins s ON s.id=g.source_id AND s.runtime_owner=g.source_owner
    JOIN mcp_plugins t ON t.id=g.target_id AND t.runtime_owner=g.target_owner
    WHERE g.key_hash=? AND g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at>?) AND (? IS NULL OR g.id=?)
    AND s.desired_state='enabled'
    AND NOT EXISTS(SELECT 1 FROM mcp_plugin_upgrades u WHERE u.plugin_id=s.id AND u.status='running')
    AND EXISTS(SELECT 1 FROM json_each(s.manifest,'$.permissions.calls') WHERE value=g.target_id)`)
    .get(hash,new Date().toISOString(),id??null,id??null);
}
export function issueCallGrant(store:PluginAccessStore,source:unknown,target:unknown,options:{tools?:unknown;ttlSeconds?:unknown}={}){
  const tools=options.tools;
  if(tools!==undefined&&(!Array.isArray(tools)||!tools.length||tools.length>64||!tools.every(v=>typeof v==='string'&&/^[A-Za-z0-9_.-]{1,128}$/.test(v))||new Set(tools).size!==tools.length))throw new Fault(400,'无效的工具授权范围');
  const ttl=options.ttlSeconds??86400;
  if(typeof ttl!=='number'||!Number.isInteger(ttl)||ttl<60||ttl>2592000)throw new Fault(400,'调用授权有效期须为 60–2592000 秒');
  const expiresAt=new Date(Date.now()+ttl*1000).toISOString();
  const toolsJson=tools===undefined?null:JSON.stringify([...tools as string[]].sort());
  if(!isPluginId(source)||!isPluginId(target)||source===target||legacy.has(target))throw new Fault(400,'无效的跨插件授权');
  return store.pluginAccessWrite(db=>{
    const s=principal(db,source),t=principal(db,target);
    if(!s.manifest.permissions?.calls?.includes(target)||!t.manifest.capabilities.includes('mcp'))throw new Fault(403,'源插件未声明调用权限或目标不支持 MCP');
    // Expired grants no longer reserve a source/target edge.
    db.prepare('UPDATE mcp_plugin_call_grants SET revoked_at=? WHERE revoked_at IS NULL AND expires_at IS NOT NULL AND expires_at<=?').run(new Date().toISOString(),new Date().toISOString());
    // A DAG avoids cyclic service calls consuming every upstream request slot.
    if(db.prepare(`WITH RECURSIVE reach(id) AS (SELECT ? UNION SELECT g.target_id FROM mcp_plugin_call_grants g JOIN reach r ON g.source_id=r.id WHERE g.revoked_at IS NULL) SELECT 1 FROM reach WHERE id=?`).get(target,source))throw new Fault(409,'跨插件授权会形成循环依赖');
    if(db.prepare('SELECT 1 FROM mcp_plugin_call_grants WHERE source_owner=? AND target_owner=? AND revoked_at IS NULL').get(s.owner,t.owner))throw new Fault(409,'授权已存在，请先撤销');
    const id=randomUUID(),key=prefix+randomBytes(32).toString('base64url'),createdAt=new Date().toISOString(),keyHint=prefix+'••••'+key.slice(-4);
    db.prepare('INSERT INTO mcp_plugin_call_grants(id,source_id,source_owner,target_id,target_owner,key_hash,key_hint,created_at,expires_at,tools_json) VALUES(?,?,?,?,?,?,?,?,?,?)').run(id,source,s.owner,target,t.owner,digest(key),keyHint,createdAt,expiresAt,toolsJson);
    return {key,record:{id,sourceId:source,targetId:target,keyHint,createdAt,revokedAt:null,expiresAt,tools:toolsJson?JSON.parse(toolsJson):null}};
  });
}
export function listCallGrants(store:PluginAccessStore){return store.pluginAccessRead(db=>db.prepare('SELECT '+columns+' FROM mcp_plugin_call_grants ORDER BY created_at,id').all().map(({toolsJson,...row})=>({...row,tools:typeof toolsJson==='string'?JSON.parse(toolsJson):null})));}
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
