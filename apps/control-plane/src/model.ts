import {createHash, randomBytes, randomUUID} from 'node:crypto';
import {controlProducts,type ControlProduct,type RuntimeCounters} from '@mcp-suite/control-contracts';

export {controlProducts,type ControlProduct};
export class Fault extends Error {
  readonly status:number;
  constructor(status:number,message:string){super(message);this.status=status;}
}
export const uuid=(v:unknown):v is string=>typeof v==='string'&&/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(v);
export const product=(v:unknown):v is ControlProduct=>controlProducts.includes(v as ControlProduct);
export function grantsOf(value:unknown):ControlProduct[]{
  if(!Array.isArray(value)||!value.length||value.length>controlProducts.length||new Set(value).size!==value.length||!value.every(product))throw new Fault(400,'无效的产品授权');
  return [...value];
}
export function nameOf(v:unknown):string{
  if(typeof v!=='string'||!v.trim()||v.trim().length>80)throw new Fault(400,'名称长度须为 1–80');
  return v.trim();
}
export type Key={id:string;name:string;keyHash:string;keyHint:string;spaceId:string;enabled:boolean;createdAt:string;grants:ControlProduct[]};
export const digest=(v:string)=>createHash('sha256').update(v).digest('hex');
export const validCredential=(raw:unknown,p:ControlProduct):raw is string=>typeof raw==='string'&&raw.length<=128&&
  (raw.startsWith('mcpctl_')||(p==='modra'&&raw.startsWith('modra_sk_')));
export function issue(name:string,grants:ControlProduct[],spaceId:string=randomUUID()){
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
    if(!row||!uuid(row.id)||!uuid(row.spaceId)||typeof row.keyHash!=='string'||!/^[0-9a-f]{64}$/.test(row.keyHash)||
      typeof row.name!=='string'||!row.name.trim()||row.name.length>80||typeof row.keyHint!=='string'||row.keyHint.length>96||
      (!row.keyHint.startsWith('modra_sk_')&&!row.keyHint.startsWith('mcpctl_'))||typeof row.enabled!=='boolean'||
      typeof row.createdAt!=='string'||!Number.isFinite(Date.parse(row.createdAt)))throw new Fault(400,'无效的注册表记录');
    const id=row.id.toLowerCase(); if(ids.has(id)||hashes.has(row.keyHash))throw new Fault(400,'注册表存在重复 ID 或摘要');
    hashes.add(row.keyHash);ids.add(id);
    const grants=value.version===1?['modra'] as ControlProduct[]:grantsOf(row.grants);
    if(row.keyHint.startsWith('modra_sk_')&&grants.some(p=>p!=='modra'))throw new Fault(400,'旧式 Key 不可授权地图产品');
    return {id,name:row.name,keyHash:row.keyHash,keyHint:row.keyHint,enabled:row.enabled,createdAt:row.createdAt,spaceId:row.spaceId.toLowerCase(),grants};
  });
}
export const metrics=['mcpSessions','viewerConnected','viewerReady','inFlightRequests'] as const;
export type Metrics=RuntimeCounters;
export type Beat=Metrics&{instanceId:string};
export function beatOf(body:Record<string,unknown>):Beat{
  if(typeof body.instanceId!=='string'||!/^[a-zA-Z0-9._:-]{1,128}$/.test(body.instanceId)||
    Object.keys(body).some(k=>!(k==='product'||k==='instanceId'||metrics.some(m=>m===k))))throw new Fault(400,'无效的实例信息');
  const values={} as Metrics;
  for(const m of metrics){
    const v=body[m];if(v!==null&&!(typeof v==='number'&&Number.isSafeInteger(v)&&v>=0&&v<=2147483647))throw new Fault(400,'无效的计数');
    values[m]=v as number|null;
  }
  if(values.viewerReady!==null&&values.viewerConnected!==null&&values.viewerReady>values.viewerConnected)throw new Fault(400,'就绪数不可大于连接数');
  return {...values,instanceId:body.instanceId};
}
