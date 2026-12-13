import {isMcpToolName,type ToolShape} from '@mcp-suite/control-contracts/plugin-release';
import {digest,Fault} from '../model.js';
import type {PluginPrecondition} from '../plugin-preconditions.js';
import type {ReadinessProof} from '../plugin-upgrade-readiness.js';
import type {UpgradeService} from '../plugin-upgrade-service.js';
import type {ReleaseCatalog} from './catalog.js';

type Sample={tool:string;fields:Set<string>};
type Pair=ReturnType<ReleaseCatalog['pair']>;
const hex=(value:unknown):value is string=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
function object(value:unknown,...keys:string[]):value is Record<string,unknown>{
  return !!value&&typeof value==='object'&&!Array.isArray(value)&&
    Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
}
function sampleSet(id:string,body:unknown) {
  if(!object(body,'baselineDigest','candidateDigest','samples')||!hex(body.baselineDigest)||!hex(body.candidateDigest)||
    !Array.isArray(body.samples)||!body.samples.length||body.samples.length>32)throw new Fault(400,'需要两版摘要和 1–32 条工具参数结构');
  const samples:Sample[]=body.samples.map(item=>{
    if(!object(item,'fields','tool')||!isMcpToolName(id,item.tool)||!Array.isArray(item.fields)||item.fields.length>64||
      item.fields.some(field=>typeof field!=='string'||!/^[$_\p{L}][$\p{L}\p{N}_.-]{0,127}$/u.test(field))||
      new Set(item.fields).size!==item.fields.length)throw new Fault(400,'样本只能包含工具名和不重复的字段名，不能提交参数值');
    return {tool:item.tool,fields:new Set(item.fields.map(digest))};
  });
  return {baselineDigest:body.baselineDigest,candidateDigest:body.candidateDigest,samples};
}

// Only field presence and schema fingerprints are compared. This cannot
// authorize execution, validate values or establish behavioral equivalence.
function checkSample({tool,fields}:Sample,before:Map<string,ToolShape>,after:Map<string,ToolShape>){
  const initial=before.get(tool),next=after.get(tool);
  if(!initial)return 'unknown_tool';
  if([...fields].some(key=>!initial.properties.has(key)))return 'unknown_field';
  if([...initial.required].some(key=>!fields.has(key)))return 'missing_baseline_field';
  if(!next)return 'removed_tool';
  if([...next.required].some(key=>!fields.has(key)))return 'missing_candidate_field';
  if(initial.rest!==next.rest)return 'changed_contract';
  if([...fields].some(key=>initial.properties.get(key)!==next.properties.get(key)))return 'changed_field';
}

function evaluate(pair:Pair,samples:Sample[],before:ReadinessProof,candidate:ReadinessProof){
  if(before.summary.version!==pair.baselineVersion||candidate.summary.version!==pair.candidateVersion||
    before.summary.runtimeRevision!==pair.runtimeRevision||candidate.summary.runtimeRevision!==pair.runtimeRevision)
    throw new Fault(412,'验证期间运行代际已变更');
  // A declared MCP identity is not attestation of a remote binary. Do not
  // green-light a pair that accidentally probes the same server version twice.
  const left=before.serverIdentity,right=candidate.serverIdentity;
  if(!left||!right||left.nameDigest!==right.nameDigest||left.versionDigest!==digest(pair.baselineVersion)||
    right.versionDigest!==digest(pair.candidateVersion))throw new Fault(409,'MCP 服务身份或版本与签名基线和候选不一致');
  const failures=samples.flatMap((sample,index)=>{
    const reason=checkSample(sample,before.tools,candidate.tools);
    return reason?[{index:index+1,reason}]:[];
  });
  return {...pair,count:samples.length,passed:samples.length-failures.length,failures};
}

export async function shadowWithSamples(catalog:ReleaseCatalog,upgrades:UpgradeService,id:string,
  version:string,expected:PluginPrecondition,body:unknown){
  if(body===undefined||object(body))return upgrades.shadow(id,version,expected);
  const {baselineDigest,candidateDigest,samples}=sampleSet(id,body);
  const snapshot=()=>{
    const pair=catalog.pair(id,version,expected);
    if(pair.baselineDigest!==baselineDigest||pair.candidateDigest!==candidateDigest)
      throw new Fault(409,'样本验证版本摘要不匹配，请重新检查版本');
    return pair;
  };
  const pair=snapshot();
  let regression:ReturnType<typeof evaluate>|undefined;
  const result=await upgrades.shadow(id,version,expected,(before,candidate)=>{
    const current=snapshot();
    if(current.runtimeRevision!==pair.runtimeRevision||current.baselineVersion!==pair.baselineVersion)
      throw new Fault(412,'样本验证期间插件基线已变更');
    regression=evaluate(pair,samples,before,candidate);
  });
  if(!regression)throw new Fault(503,'未取得样本回归结果');
  return {...result,compatible:result.compatible&&regression.failures.length===0,regression};
}
