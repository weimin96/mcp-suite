import {createHash,randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import {closeSync,existsSync,fsyncSync,mkdirSync,openSync,readFileSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {dirname,resolve} from 'node:path';

import {controlProducts,type ControlProduct} from '@mcp-suite/control-contracts';
const validGrants=(value:unknown):value is ControlProduct[]=>Array.isArray(value)&&
  value.length>0&&value.length<=controlProducts.length&&new Set(value).size===value.length&&
  value.every(grant=>controlProducts.includes(grant));
type ApiKeyRecord={
  grants:ControlProduct[];
  id:string;
  name:string;
  keyHash:string;
  keyHint:string;
  spaceId:string;
  enabled:boolean;
  createdAt:string;
};

export type ApiKeySummary=Omit<ApiKeyRecord,'keyHash'|'spaceId'>;
export type AuthenticatedApiKey=Pick<ApiKeyRecord,'id'|'spaceId'>;
export type ApiKeyCustomer={id:string;name:string;keyHint:string;enabled:boolean;createdAt:string;grants:ControlProduct[]};

const hashKey=(key:string)=>createHash('sha256').update(key).digest('hex');
const sameHash=(left:string,right:string)=>{
  const a=Buffer.from(left,'hex'),b=Buffer.from(right,'hex');
  return a.length===b.length&&timingSafeEqual(a,b);
};

export class ApiKeyRepository{
  private records:ApiKeyRecord[]=[];

  constructor(readonly file=resolve(process.cwd(),'../../data/api-keys.json')){
    mkdirSync(dirname(file),{recursive:true});
    if(!existsSync(file))this.write([]);
    else this.records=this.readFile();
  }

  private readFile():ApiKeyRecord[]{
    const value=JSON.parse(readFileSync(this.file,'utf8')) as {version?:number;keys?:ApiKeyRecord[]};
    if((value.version!==1&&value.version!==2)||!Array.isArray(value.keys))
      throw new Error('API Key 注册表格式无效，拒绝覆盖现有数据');
    for(const key of value.keys){
      if(!key||!/^[0-9a-f-]{36}$/.test(key.id)||!/^[0-9a-f-]{36}$/.test(key.spaceId)||
        typeof key.name!=='string'||typeof key.keyHash!=='string'||
        !/^[0-9a-f]{64}$/.test(key.keyHash)||typeof key.keyHint!=='string'||
        typeof key.enabled!=='boolean'||typeof key.createdAt!=='string'||
        (value.version===2&&!validGrants(key.grants)))
        throw new Error('API Key 注册表包含无效记录，拒绝继续');
    }
    return value.keys.map(key=>({...key,grants:value.version===1?['modra']:key.grants}));
  }

  private read(){return this.records;}

  private write(keys:ApiKeyRecord[]){
    const temp=this.file+'.'+randomUUID()+'.tmp';
    let descriptor:number|undefined;
    try{
      descriptor=openSync(temp,'wx',0o600);
      writeFileSync(descriptor,JSON.stringify({version:2,keys},null,2));
      fsyncSync(descriptor);
      closeSync(descriptor);descriptor=undefined;
      renameSync(temp,this.file);
      this.records=keys;
    }finally{
      if(descriptor!==undefined)closeSync(descriptor);
      if(existsSync(temp))rmSync(temp,{force:true});
    }
  }

  private issue(name:string,grants:ControlProduct[],spaceId?:string):{record:ApiKeyRecord;key:string}{
    const key='mcpctl_'+randomBytes(32).toString('base64url');
    const id=randomUUID();
    return {key,record:{id,name,keyHash:hashKey(key),
      grants:[...grants],keyHint:'mcpctl_••••'+key.slice(-4),spaceId:spaceId??randomUUID(),enabled:true,
      createdAt:new Date().toISOString()}};
  }

  list():ApiKeySummary[]{
    return this.read().map(({keyHash:_,spaceId:__,...summary})=>summary)
      .sort((a,b)=>a.createdAt.localeCompare(b.createdAt));
  }

  listCustomers():ApiKeyCustomer[]{
    const spaces=new Map<string,ApiKeyRecord[]>();
    for(const record of this.read()){
      const records=spaces.get(record.spaceId)??[];
      records.push(record);
      spaces.set(record.spaceId,records);
    }
    return [...spaces].map(([id,records])=>{
      const latest=[...records].sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
      const current=latest.find(record=>record.enabled)??latest[0];
      return {id,name:current.name,keyHint:current.keyHint,enabled:current.enabled,
        createdAt:current.createdAt,grants:current.grants};
    }).sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
  }

  customerSpace(id:string){
    return this.read().some(record=>record.spaceId===id)?id:null;
  }

  create(name:string,grants:ControlProduct[]=['modra']){
    if(!validGrants(grants))throw new Error('无效的产品授权');
    const normalized=name.trim();
    if(!normalized||normalized.length>80)throw new Error('API Key 名称长度必须为 1–80 个字符');
    const keys=this.read().map(item=>({...item}));
    const {record,key}=this.issue(normalized,grants);
    keys.push(record);
    this.write(keys);
    const {keyHash:_,spaceId:__,...summary}=record;
    return {key,record:summary};
  }

  rotate(id:string){
    const keys=this.read().map(item=>({...item}));
    const index=keys.findIndex(item=>item.id===id&&item.enabled);
    if(index<0)throw new Error('API Key 不存在或已禁用');
    const previous=keys[index];
    const {record,key}=this.issue(previous.name,previous.grants,previous.spaceId);
    keys[index]={...previous,enabled:false};
    keys.push(record);
    this.write(keys);
    const {keyHash:_,spaceId:__,...summary}=record;
    return {key,record:summary};
  }

  setGrants(id:string,grants:ControlProduct[]){
    if(!validGrants(grants))throw new Error('无效的产品授权');
    const record=this.read().find(item=>item.id===id&&item.enabled);
    if(!record)throw new Error('API Key 不存在或已禁用');
    if(record.keyHint.startsWith('modra_sk_')&&grants.some(g=>g!=='modra'))
      throw new Error('请先轮换旧式 Modra Key，再开启地图授权');
    const updated={...record,grants:[...grants]};
    this.write(this.records.map(item=>item.id===id?updated:item));
    const {keyHash:_,spaceId:__,...summary}=updated;
    return summary;
  }

  disable(id:string){
    const keys=this.read().map(item=>({...item}));
    const key=keys.find(item=>item.id===id);
    if(!key)throw new Error('API Key 不存在');
    if(key.enabled){key.enabled=false;this.write(keys);}
    return {id,enabled:false};
  }

  authenticate(raw:string,product:ControlProduct='modra'):AuthenticatedApiKey|null{
    if(raw.length>128||!(raw.startsWith('mcpctl_')||(product==='modra'&&raw.startsWith('modra_sk_'))))return null;
    const candidate=hashKey(raw);
    const record=this.read().find(item=>item.enabled&&item.grants.includes(product)&&sameHash(item.keyHash,candidate));
    return record?{id:record.id,spaceId:record.spaceId}:null;
  }

  isActive(id:string,product:ControlProduct='modra'){
    return this.read().some(item=>item.id===id&&item.enabled&&item.grants.includes(product));
  }

  matchesSession(id:string,spaceId:string){
    return this.records.some(r=>r.id===id&&r.spaceId===spaceId&&r.enabled&&r.grants.includes('modra'));
  }

  hasMapGrants(){return this.records.some(r=>r.grants.some(g=>g!=='modra'));}

  hasRecords(){return this.records.length>0;}

  hasEnabledKeys(){
    return this.read().some(item=>item.enabled);
  }
}
