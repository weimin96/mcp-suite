import {randomBytes,randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import {Fault,digest} from '../model.js';
import {PluginRepository} from '../plugins.js';
import {assertCallCapability,type CallPolicy} from '../policy/call-policy.js';
import type {Workload} from './workload.js';

export type ExchangeProof=
  | {kind:'enrollment';hash:string}
  | {kind:'workload';identity:Workload;target:string};

const grants=`FROM mcp_plugin_call_grants g
  JOIN mcp_plugins s ON s.id=g.source_id AND s.runtime_owner=g.source_owner
  JOIN mcp_plugins t ON t.id=g.target_id AND t.runtime_owner=g.target_owner`;
const active=`g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at>?)
  AND s.desired_state='enabled'
  AND (g.source_revision IS NULL OR g.source_revision=s.runtime_revision)
  AND NOT EXISTS(SELECT 1 FROM mcp_plugin_upgrades u WHERE u.plugin_id=s.id AND u.status='running')
  AND EXISTS(SELECT 1 FROM json_each(s.manifest,'$.permissions.calls') WHERE value=g.target_id)
  AND EXISTS(SELECT 1 FROM json_each(t.manifest,'$.capabilities') WHERE value='mcp')
  AND json_extract(t.manifest,'$.runtime.identity') IS NOT 'scoped-v2'`;
const leasable=`${active}
  AND ((g.binding='legacy' AND g.source_revision IS NOT NULL)
    OR (g.binding='workload' AND json_extract(s.manifest,'$.runtime.kind')='container'))
  AND t.desired_state='enabled'
  AND NOT EXISTS(SELECT 1 FROM mcp_plugin_upgrades u WHERE u.plugin_id=t.id AND u.status='running')`;

/** Transaction-scoped repository. Policy edges are immutable except for
 * revocation; credentials are always checked against the current edge. */
export class CallRepository {
  constructor(private readonly db:DatabaseSync){}

  create(policy:CallPolicy,canIssueIdentity:boolean) {
    const {source,target,mode,ttlSeconds,tools}=policy;
    const plugins=new PluginRepository(this.db);
    const s=plugins.runtime(source),t=plugins.runtime(target);
    assertCallCapability(policy,s.registration.manifest,t.registration.manifest);
    if(mode==='workload'&&!canIssueIdentity)throw new Fault(503,'工作负载身份签发未配置');
    if(mode==='lease'&&s.registration.desiredState!=='enabled')throw new Fault(409,'登记凭据需要源插件已启用');

    const createdAt=new Date().toISOString(),expiresAt=new Date(Date.now()+ttlSeconds*1000).toISOString();
    // Only externally provisioned enrollment credentials become stale here;
    // a workload policy is owned by the registration, not one generation.
    this.db.prepare(`UPDATE mcp_plugin_call_grants SET revoked_at=? WHERE revoked_at IS NULL AND
      ((expires_at IS NOT NULL AND expires_at<=?) OR (binding='legacy' AND source_revision IS NOT NULL AND NOT EXISTS(
      SELECT 1 FROM mcp_plugins s WHERE s.id=source_id AND s.runtime_owner=source_owner AND s.runtime_revision=source_revision)))`)
      .run(createdAt,createdAt);
    if(this.db.prepare(`WITH RECURSIVE reach(id) AS (
      SELECT ? UNION SELECT g.target_id FROM mcp_plugin_call_grants g JOIN reach r ON g.source_id=r.id WHERE g.revoked_at IS NULL)
      SELECT 1 FROM reach WHERE id=?`).get(target,source))throw new Fault(409,'跨插件授权会形成循环依赖');
    if(this.db.prepare('SELECT 1 FROM mcp_plugin_call_grants WHERE source_owner=? AND target_owner=? AND revoked_at IS NULL').get(s.owner,t.owner)) {
      throw new Fault(409,'授权已存在，请先撤销');
    }

    const id=randomUUID(),prefix=mode==='lease'?'mcpenroll_':'mcpcall_';
    const key=mode==='workload'?undefined:prefix+randomBytes(32).toString('base64url');
    const keyHint=key?prefix+'••••'+key.slice(-4):'工作负载身份';
    const sourceRevision=mode==='lease'?s.revision:null;
    // v12 stores a NOT NULL digest. Workload edges have no bearer material:
    // use the public policy ID as a domain-separated, non-credential marker.
    const keyHash=key?digest(key):digest('workload-policy:'+id);
    this.db.prepare(`INSERT INTO mcp_plugin_call_grants(
      id,source_id,source_owner,target_id,target_owner,key_hash,key_hint,created_at,expires_at,tools_json,source_revision,binding)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id,source,s.owner,target,t.owner,keyHash,keyHint,createdAt,expiresAt,tools?JSON.stringify(tools):null,sourceRevision,mode==='workload'?'workload':'legacy');
    const record={id,sourceId:source,targetId:target,keyHint,createdAt,revokedAt:null,expiresAt,tools,mode,sourceRevision};
    return key?{key,record}:{record};
  }

  list(){
    return this.db.prepare(`SELECT g.id,g.source_id AS sourceId,g.target_id AS targetId,g.key_hint AS keyHint,
      g.created_at AS createdAt,g.revoked_at AS revokedAt,g.expires_at AS expiresAt,g.tools_json AS toolsJson,
      g.source_revision AS sourceRevision,
      CASE WHEN g.binding='workload' THEN 'workload' WHEN g.source_revision IS NULL THEN 'direct' ELSE 'lease' END AS mode,
      (g.source_revision IS NOT NULL AND g.source_revision IS NOT s.runtime_revision) AS stale
      ${grants} ORDER BY g.created_at,g.id`).all().map(({toolsJson,stale,...row})=>({
        ...row,stale:stale===1,tools:typeof toolsJson==='string'?JSON.parse(toolsJson):null,
      }));
  }

  revoke(id:string){
    const now=new Date().toISOString();
    if(!this.db.prepare('UPDATE mcp_plugin_call_grants SET revoked_at=coalesce(revoked_at,?) WHERE id=?').run(now,id).changes)throw new Fault(404,'授权不存在');
    const leases=this.db.prepare('DELETE FROM mcp_plugin_call_leases WHERE grant_id=? RETURNING id').all(id);
    return leases.map(row=>String(row.id));
  }

  inspect(proof:ExchangeProof){
    const filter=proof.kind==='workload'
      ? "g.binding='workload' AND s.runtime_owner=? AND s.runtime_revision=? AND g.target_id=?"
      : "g.binding='legacy' AND g.source_revision IS NOT NULL AND g.key_hash=?";
    const args=proof.kind==='workload'?[proof.identity.owner,proof.identity.revision,proof.target]:[proof.hash];
    const row=this.db.prepare(`SELECT g.id,g.source_id AS sourceId,g.target_id AS targetId,s.runtime_revision AS sourceRevision,
      t.runtime_revision AS targetRevision,g.expires_at AS expiresAt ${grants} WHERE ${leasable} AND ${filter}`)
      .get(new Date().toISOString(),...args);
    if(!row)throw new Fault(401,'调用凭据无效或运行代际已变更');
    return {id:String(row.id),sourceId:String(row.sourceId),targetId:String(row.targetId),
      sourceRevision:Number(row.sourceRevision),targetRevision:Number(row.targetRevision),expiresAt:String(row.expiresAt)};
  }

  lease(proof:ExchangeProof,expected:ReturnType<CallRepository['inspect']>,ttlSeconds:number){
    const row=this.inspect(proof);
    if(row.id!==expected.id||row.sourceRevision!==expected.sourceRevision||row.targetRevision!==expected.targetRevision) {
      throw new Fault(409,'签发期间运行代际或授权关系已变更');
    }
    const now=new Date().toISOString(),expiresAt=new Date(Math.min(Date.now()+ttlSeconds*1000,Date.parse(row.expiresAt))).toISOString();
    if(Date.parse(expiresAt)-Date.now()<1000)throw new Fault(401,'授权即将过期');
    // Ordinary renewals use the expiry and grant indexes only. A global
    // validation sweep is needed solely when reclaiming the fleet-wide cap.
    this.db.prepare('DELETE FROM mcp_plugin_call_leases WHERE expires_at<=?').run(now);
    this.db.prepare('DELETE FROM mcp_plugin_call_leases WHERE grant_id=? AND (source_revision<>? OR target_revision<>?)')
      .run(row.id,row.sourceRevision,row.targetRevision);
    const atCapacity=()=>Number(this.db.prepare('SELECT count(*) AS n FROM mcp_plugin_call_leases').get()?.n)>=4096;
    if(atCapacity()){
      this.db.prepare(`DELETE FROM mcp_plugin_call_leases WHERE NOT EXISTS(
        SELECT 1 ${grants} WHERE g.id=mcp_plugin_call_leases.grant_id AND ${leasable}
        AND mcp_plugin_call_leases.source_revision=s.runtime_revision
        AND mcp_plugin_call_leases.target_revision=t.runtime_revision)`).run(now);
      if(atCapacity())throw new Fault(429,'调用租约数量已达上限');
    }
    if(Number(this.db.prepare('SELECT count(*) AS n FROM mcp_plugin_call_leases WHERE grant_id=?').get(row.id)?.n)>=8){
      throw new Fault(429,'调用租约数量已达上限');
    }
    const key='mcpcall_'+randomBytes(32).toString('base64url');
    this.db.prepare('INSERT INTO mcp_plugin_call_leases(id,grant_id,key_hash,source_revision,target_revision,created_at,expires_at) VALUES(?,?,?,?,?,?,?)')
      .run(randomUUID(),row.id,digest(key),row.sourceRevision,row.targetRevision,now,expiresAt);
    return {key,expiresAt,sourceId:row.sourceId,targetId:row.targetId};
  }

  live(hash:string,id?:string){
    const now=new Date().toISOString(),fields='g.source_id AS sourceId,g.target_id AS targetId,g.tools_json AS toolsJson';
    return this.db.prepare(`SELECT l.id,${fields} ${grants}
      JOIN mcp_plugin_call_leases l ON l.grant_id=g.id
      WHERE ${leasable} AND l.key_hash=? AND l.expires_at>? AND (? IS NULL OR l.id=?)
      AND l.source_revision=s.runtime_revision AND l.target_revision=t.runtime_revision`)
      .get(now,hash,now,id??null,id??null)??this.db.prepare(`SELECT g.id,${fields} ${grants}
      WHERE ${active} AND g.binding='legacy' AND g.source_revision IS NULL AND g.key_hash=? AND (? IS NULL OR g.id=?)`)
      .get(now,hash,id??null,id??null);
  }
}
