import {isPluginId,type PluginManifest} from '@mcp-suite/control-contracts/plugin-manifest';
import {legacyProduct} from '../compat/legacy-products.js';
import {Fault} from '../model.js';

export type CallOptions={mode?:unknown;tools?:unknown;ttlSeconds?:unknown};
export type CallPolicy={
  source:string;target:string;ttlSeconds:number;
} & (
  | {mode:'direct';tools:readonly string[]|null}
  | {mode:'lease'|'workload';tools:readonly string[]}
);

export function parseCallPolicy(source:unknown,target:unknown,options:CallOptions):CallPolicy{
  const mode=options.mode??'direct',ttlSeconds=options.ttlSeconds??86400;
  if(!isPluginId(source)||!isPluginId(target)||source===target||legacyProduct({manifest:{id:target}}))throw new Fault(400,'无效的跨插件授权');
  if(mode!=='direct'&&mode!=='lease'&&mode!=='workload')throw new Fault(400,'无效的调用凭据模式');
  if(typeof ttlSeconds!=='number'||!Number.isInteger(ttlSeconds)||ttlSeconds<60||ttlSeconds>2592000)throw new Fault(400,'调用授权有效期须为 60–2592000 秒');
  if(mode==='direct'&&options.tools===undefined)return {source,target,ttlSeconds,mode,tools:null};
  const tools=options.tools;
  if(!Array.isArray(tools)||!tools.length||tools.length>64||!Array.from(tools).every(v=>typeof v==='string'&&/^[A-Za-z0-9_.-]{1,128}$/.test(v))||new Set(tools).size!==tools.length)throw new Fault(400,'请明确指定有效的工具授权范围');
  return {source,target,ttlSeconds,mode,tools:[...tools].sort()};
}

export function assertCallCapability(policy:CallPolicy,source:PluginManifest,target:PluginManifest){
  if(!source.permissions?.calls?.includes(policy.target)||!target.capabilities.includes('mcp')||legacyProduct({manifest:target})) {
    throw new Fault(403,'源插件未声明调用权限或目标不支持 MCP 服务授权');
  }
  if(target.runtime.kind==='container'&&target.runtime.identity==='scoped-v2') {
    throw new Fault(409,'scoped-v2 目标需要用户空间身份，暂不支持跨插件服务授权');
  }
  if(policy.mode==='workload'&&source.runtime.kind!=='container')throw new Fault(400,'工作负载身份仅用于托管容器');
}
