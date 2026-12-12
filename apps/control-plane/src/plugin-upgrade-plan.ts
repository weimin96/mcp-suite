import {isLegacyPlugin} from './compat/legacy-products.js';
import {PLUGIN_UPSTREAM_TOKEN_KEY,type PluginManifest,type PluginRegistration} from '@mcp-suite/control-contracts/plugin-manifest';
import {dataCompatibility} from './plugin-data-compatibility.js';
import {canonical} from './plugin-trust.js';
import {Fault} from './model.js';

export type Blocker = {code:string;message:string};
type Change = {kind:'added'|'removed'|'changed'|'renamed';key:string;to?:string};
export type PlanContext = {
  registration:PluginRegistration;
  target:PluginManifest;
  checkpointConfigured:boolean;
  externalResources:boolean;
  busy:boolean;
  stopped:boolean;
  verified:boolean;
  checkpoint?:boolean;
};

function fieldContract(fields:PluginManifest['config']){
  return (fields??[]).map(({label:_label,...field})=>field).sort((a,b)=>a.key.localeCompare(b.key));
}

function configPlan(before:PluginManifest,after:PluginManifest,block:(code:string,message:string)=>void){
  const source=fieldContract(before.config),target=fieldContract(after.config);
  const changes:Change[]=[];
  const rename=new Map<string,string>();
  if(canonical(source)===canonical(target))return {rename,changes};
  const forward=after.configMigration?.fromVersion===before.version?after.configMigration.rename:undefined;
  const backward=before.configMigration?.fromVersion===after.version?before.configMigration.rename:undefined;
  for(const [from,to] of Object.entries(forward??backward??{}))rename.set(forward?from:to,forward?to:from);
  const transformed=source.map(field=>({...field,key:rename.get(field.key)??field.key})).sort((a,b)=>a.key.localeCompare(b.key));
  const targetByKey=new Map(target.map(field=>[field.key,field]));
  for(const field of source){
    const key=field.key,to=rename.get(key)??key,next=targetByKey.get(to);
    if(to!==key)changes.push({kind:'renamed',key,to});
    if(!next)changes.push({kind:'removed',key});
    else if(canonical({...field,key:to})!==canonical(next))changes.push({kind:'changed',key});
    targetByKey.delete(to);
  }
  for(const key of targetByKey.keys())changes.push({kind:'added',key});
  if(!forward&&!backward)block('config_contract','配置结构不兼容，缺少签名的可逆迁移合同');
  else if([...rename.keys()].some(key=>!source.some(field=>field.key===key)))block('config_source','配置迁移来源键不存在');
  else if(new Set(transformed.map(field=>field.key)).size!==transformed.length||canonical(transformed)!==canonical(target))
    block('config_irreversible','配置迁移必须保持类型、默认值及约束，且可逆');
  return {rename,changes};
}

const permissions=(m:PluginManifest)=>({...m.permissions,calls:[...(m.permissions?.calls??[])].sort()});
const resources=(m:PluginManifest)=>({...m.resources,services:[...(m.resources?.services??[])].sort()});

/** Pure rules shared by preview, pre-stop admission and the fenced switch.
 * Only the internal result retains a Map; the public plan never includes
 * config values, tokens or a raw plugin manifest. */
export function buildUpgradePlan(ctx:PlanContext){
  const {registration,target}=ctx,current=registration.manifest;
  const shared:Blocker[]=[],capabilityChanges:Change[]=[];
  const block=(code:string,message:string)=>{shared.push({code,message});};
  const data=dataCompatibility(current,target);
  const {rename,changes:configChanges}=configPlan(current,target,block);
  const runtime=current.runtime,next=target.runtime;
  const checkpointAvailable=ctx.checkpointConfigured&&runtime.kind==='container'&&!ctx.externalResources&&
    Boolean(current.resources?.storage||current.resources?.services?.length);
  let requiresReauthorization=false;
  if(ctx.busy)block('busy','插件正在升级');
  if(current.id!==target.id)block('plugin_id','目标插件身份不一致');
  if(canonical(resources(current))!==canonical(resources(target)))block('resources','版本资源不兼容');
  if(runtime.kind!==next.kind)block('runtime','版本运行时不兼容');
  if(isLegacyPlugin(current.id)&&canonical(runtime)!==canonical(next))
    block('deployment_owned','内置产品运行地址由部署方维护');
  if(runtime.kind==='container'&&next.kind==='container'){
    if(runtime.identity!==next.identity){requiresReauthorization=true;block('identity','运行身份合同变更需要重新登记');}
    if(runtime.engine!==next.engine)block('engine','运行引擎不兼容');
    if(!next.port)block('port','容器运行时须声明 runtime.port');
  }
  if(current.config?.some(field=>field.key===PLUGIN_UPSTREAM_TOKEN_KEY)&&runtime.kind==='remote'&&next.kind==='remote'&&
    new URL(runtime.url).origin!==new URL(next.url).origin){
    requiresReauthorization=true;block('credential_origin','上游凭据的接收来源变更需要重新登记与授权');
  }
  if(canonical(permissions(current))!==canonical(permissions(target))){
    requiresReauthorization=true;block('permissions','权限合同变更需要重新登记与授权');
    capabilityChanges.push({kind:'changed',key:'permissions'});
  }
  for(const key of current.capabilities)if(!target.capabilities.includes(key))capabilityChanges.push({kind:'removed',key});
  for(const key of target.capabilities)if(!current.capabilities.includes(key))capabilityChanges.push({kind:'added',key});
  for(const key of ['artifacts','readiness'] as const)if(canonical(current[key]??null)!==canonical(target[key]??null))
    capabilityChanges.push({kind:!current[key]?'added':!target[key]?'removed':'changed',key});
  if(data.status==='unknown')block('unknown_data','数据结构版本合同不完整，须先建立可信基线');
  else if(data.status==='migration_required')block('data_migration','数据结构不兼容，须使用插件专用迁移与恢复流程');
  else if(data.requiresCheckpoint&&!checkpointAvailable)
    block('checkpoint_unavailable','数据结构变更需要可备份的托管数据卷及恢复点配置；外部资源须使用专用迁移流程');
  const blockers=[...shared],manualBlockers=[...shared];
  if(current.version===target.version)blockers.push({code:'already_active',message:'目标版本已启用'});
  if(registration.desiredState!=='enabled'||registration.observedState!=='ready')
    blockers.push({code:'not_ready',message:'自动升级要求当前插件正在健康运行'});
  else if(!ctx.verified)blockers.push({code:'proof_required',message:'插件缺少当前运行代际的就绪验证'});
  if(capabilityChanges.some(change=>change.kind==='removed'&&change.key!=='readiness'))
    blockers.push({code:'removed_capability',message:'移除已声明能力需要停用后手动切换'});
  if(!ctx.stopped)manualBlockers.push({code:'not_stopped',message:'请先停用插件并等待停止后再切换版本'});
  if(data.requiresCheckpoint&&!ctx.checkpoint)
    manualBlockers.push({code:'checkpoint_required',message:'变更数据写入版本需要自动升级的冷备份恢复点'});
  const allowed=blockers.length===0;
  const plan={...data,owner:registration.owner,configRevision:registration.configRevision,fromVersion:current.version,toVersion:target.version,
    currentVersion:current.version,targetVersion:target.version,
    allowed,automaticAllowed:allowed,manualAllowed:manualBlockers.length===0,
    requiresReauthorization,checkpointAvailable,configChanges,capabilityChanges,blockers,manualBlockers,
    shadowAllowed:allowed&&runtime.kind==='remote'&&next.kind==='remote'&&new URL(runtime.url).origin===new URL(next.url).origin&&
      (!next.healthUrl||new URL(next.healthUrl).origin===new URL(runtime.url).origin)&&
      (!next.appUrl||new URL(next.appUrl).origin===new URL(runtime.appUrl??runtime.url).origin)};
  return {plan,rename,shouldCheckpoint:ctx.checkpointConfigured&&runtime.kind==='container'&&!ctx.externalResources};
}
export type UpgradePlan = ReturnType<typeof buildUpgradePlan>['plan'];

export function requirePlan(plan:UpgradePlan,mode:'automatic'|'manual'|'shadow'){
  const blockers=mode==='manual'?plan.manualBlockers:plan.blockers;
  if(blockers.length)throw new Fault(409,blockers.map(blocker=>blocker.message).join('；'));
  if(mode==='shadow'&&!plan.shadowAllowed)throw new Fault(409,'影子验证仅支持同源远程候选；不共用运行中容器的数据卷');
}
