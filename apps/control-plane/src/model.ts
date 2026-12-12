import {createHash, randomBytes, randomUUID} from 'node:crypto';
import {controlProducts,defaultLegacyGrants,isLegacyProductKey,supportsLegacyGrants,hasControlKeyPrefix,isControlProduct,isControlUuid,readRuntimeHeartbeat,type ControlProduct} from '@mcp-suite/control-contracts';

export {controlProducts,type ControlProduct};
export class Fault extends Error {
  readonly status:number;
  constructor(status:number,message:string){super(message);this.status=status;}
}
export function grantsOf(value:unknown):ControlProduct[]{
  if(!Array.isArray(value)||!value.length||value.length>controlProducts.length||new Set(value).size!==value.length||!value.every(isControlProduct))throw new Fault(400,'无效的产品授权');
  return [...value];
}
export function nameOf(v:unknown):string{
  if(typeof v!=='string'||!v.trim()||v.trim().length>80)throw new Fault(400,'名称长度须为 1–80');
  return v.trim();
}
export type Space={id:string;name:string;createdAt:string};
export type Key={id:string;name:string;keyHash:string;keyHint:string;spaceId:string;enabled:boolean;createdAt:string;grants:ControlProduct[]};
export const digest=(v:string)=>createHash('sha256').update(v).digest('hex');
export const validCredential=(raw:unknown,p:ControlProduct):raw is string=>hasControlKeyPrefix(raw,p)&&raw.length<=128;
export function issue(name:string,grants:ControlProduct[],spaceId:string){
  const key='mcpctl_'+randomBytes(32).toString('base64url');
  const record:Key={id:randomUUID(),name,grants,keyHash:digest(key),keyHint:'mcpctl_••••'+key.slice(-4),spaceId,enabled:true,createdAt:new Date().toISOString()};
  return {key,record};
}
export function summary({keyHash:_unused,...record}:Key){return record;}
export function importRegistry(raw:unknown):Key[]{
  const value=raw as {version?:number;keys?:Key[]}|null;
  if(!value||(value.version!==1&&value.version!==2)||!Array.isArray(value.keys))throw new Fault(400,'无效的注册表版本或结构');
  const ids=new Set<string>(),hashes=new Set<string>();
  return value.keys.map(row=>{
    if(!row||!isControlUuid(row.id)||!isControlUuid(row.spaceId)||typeof row.keyHash!=='string'||!/^[0-9a-f]{64}$/.test(row.keyHash)||
      typeof row.name!=='string'||!row.name.trim()||row.name.length>80||typeof row.keyHint!=='string'||row.keyHint.length>96||
      (!isLegacyProductKey(row.keyHint)&&!row.keyHint.startsWith('mcpctl_'))||typeof row.enabled!=='boolean'||
      typeof row.createdAt!=='string'||!Number.isFinite(Date.parse(row.createdAt)))throw new Fault(400,'无效的注册表记录');
    const id=row.id.toLowerCase(); if(ids.has(id)||hashes.has(row.keyHash))throw new Fault(400,'注册表存在重复 ID 或摘要');
    hashes.add(row.keyHash);ids.add(id);
    const grants=value.version===1?defaultLegacyGrants():grantsOf(row.grants);
    if(!supportsLegacyGrants(row.keyHint,grants))throw new Fault(400,'旧式 Key 不可授权地图产品');
    return {id,name:row.name,keyHash:row.keyHash,keyHint:row.keyHint,enabled:row.enabled,createdAt:row.createdAt,spaceId:row.spaceId.toLowerCase(),grants};
  });
}
export function beatOf(body:unknown){
  const parsed=readRuntimeHeartbeat(body);
  if('heartbeat' in parsed)return parsed.heartbeat;
  const faults={instance:'无效的实例信息',counter:'无效的计数',readiness:'就绪数不可大于连接数'};
  throw new Fault(400,faults[parsed.error]);
}
