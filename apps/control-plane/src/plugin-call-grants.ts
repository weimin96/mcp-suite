import {isControlUuid} from '@mcp-suite/control-contracts';
import {isPluginId} from '@mcp-suite/control-contracts/plugin-manifest';
import type {PluginAccessStore} from './plugin-access.js';
import {CallRepository,type ExchangeProof} from './identity/call-repository.js';
import type {WorkloadIdentities} from './identity/workload.js';
import {parseCallPolicy,type CallOptions} from './policy/call-policy.js';
import {assertPluginEdit,type PluginPrecondition} from './plugin-preconditions.js';
import {Fault,digest} from './model.js';

type Changes={source:PluginPrecondition;target:PluginPrecondition;identityAvailable:boolean};

/** Policy edges are tied to both registration owners. Never grant authority
 * to a replacement plugin just because it reused the previous ID. */
export function issueCallGrant(store:PluginAccessStore,source:unknown,target:unknown,options:CallOptions,changes:Changes){
  const policy=parseCallPolicy(source,target,options);
  return store.pluginAccessWrite(db=>{
    assertPluginEdit(db,policy.source,changes.source);
    assertPluginEdit(db,policy.target,changes.target);
    return new CallRepository(db).create(policy,changes.identityAvailable);
  });
}

export function listCallGrants(store:PluginAccessStore){
  return store.pluginAccessRead(db=>new CallRepository(db).list());
}

export function revokeCallGrant(store:PluginAccessStore,id:unknown,invalidate:(id:string)=>void){
  if(!isControlUuid(id))throw new Fault(400,'无效的调用授权 ID');
  const leases=store.pluginAccessWrite(db=>new CallRepository(db).revoke(id));
  for(const credential of [id,...leases])invalidate(credential);
  return {id,revoked:true};
}

function exchangeProof(header:string|undefined,target:unknown,identities?:WorkloadIdentities):ExchangeProof{
  const raw=/^Bearer ([a-zA-Z0-9._-]{1,140})$/i.exec(header??'')?.[1];
  if(raw?.startsWith('mcpwork_')&&identities){
    const identity=identities.authenticate(raw);
    if(!isPluginId(target))throw new Fault(400,'工作负载领取租约须指定目标插件');
    return {kind:'workload',identity,target};
  }
  if(!raw||!/^mcpenroll_[A-Za-z0-9_-]{43}$/.test(raw))throw new Fault(401,'登记凭据无效');
  return {kind:'enrollment',hash:digest(raw)};
}

/** Never hold a SQLite transaction while waiting on the two readiness checks.
 * Re-check the full relation and both generations before committing a lease. */
export async function issueCallLease(store:PluginAccessStore,header:string|undefined,target:unknown,ttl:unknown,
  identities:WorkloadIdentities|undefined,assertReady:(id:string)=>Promise<void>){
  const proof=exchangeProof(header,target,identities);
  const seconds=ttl===undefined?300:ttl;
  if(typeof seconds!=='number'||!Number.isInteger(seconds)||seconds<30||seconds>300)throw new Fault(400,'调用租约有效期须为 30–300 秒');
  const expected=store.pluginAccessRead(db=>new CallRepository(db).inspect(proof));
  if(target!==undefined&&expected.targetId!==target)throw new Fault(403,'调用目标不匹配');
  await assertReady(expected.sourceId);
  await assertReady(expected.targetId);
  return store.pluginAccessWrite(db=>new CallRepository(db).lease(proof,expected,seconds));
}

export function callCredential(store:PluginAccessStore,raw:string){
  if(!/^mcpcall_[A-Za-z0-9_-]{43}$/.test(raw))return;
  const hash=digest(raw);
  return store.pluginAccessRead(db=>{
    const row=new CallRepository(db).live(hash);
    if(!row)return;
    return {kind:'plugin' as const,id:String(row.id),hash,sourceId:String(row.sourceId),grants:new Set([String(row.targetId)]),
      tools:typeof row.toolsJson==='string'?new Set<string>(JSON.parse(row.toolsJson)):undefined};
  });
}

export function checkCallGrant(store:PluginAccessStore,credential:{id:string;hash:string;sourceId:string},target:string){
  return store.pluginAccessRead(db=>{
    const row=new CallRepository(db).live(credential.hash,credential.id);
    return row?.sourceId===credential.sourceId&&row?.targetId===target;
  });
}
