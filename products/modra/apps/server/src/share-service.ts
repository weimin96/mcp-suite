import type {Request} from 'express';
import {
  createShareLink,ControlError,introspectShareLink,
  type ControlConfig,type ShareCreatedResult,type ShareIntrospectionResult
} from '@mcp-suite/control-client';
import {validateSharePublicBase,type ShareCapability} from '@mcp-suite/share-contracts';
import type {ScopedModraService} from './worker-commands.js';
import {shareSnapshotRef} from './share-snapshots.js';

export const defaultWorkShareCapabilities:readonly ShareCapability[]=['view','interact'];
const uuidPattern=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const localHosts=new Set(['localhost','127.0.0.1','::1']);
const publicBase=(value:string)=>{
  try{return validateSharePublicBase(value);}
  catch{throw new ShareRequestError(400,'公开分享地址无效');}
};

export class ShareRequestError extends Error{
  readonly status:number;
  readonly code:string;
  constructor(status:number,message:string,code='invalid-share-request'){
    super(message);this.name='ShareRequestError';this.status=status;this.code=code;
  }
}

export type ShareCreateInput={
  revision?:number;
  title?:string;
  expiresAt?:string|null;
};
export type ShareCreateOutput=ShareCreatedResult&{
  workId:string;
  revision:number;
  snapshotRef:string;
  snapshotDigest:string;
};

/** Read the browser-visible origin without trusting an arbitrary forwarded
 * host. The configured Modra origin always wins; a same-origin/local request
 * may otherwise supply its own origin for developer and LAN deployments. */
export function sharePublicBaseFor(req:Request,configured?:string):string{
  if(configured)return configured;
  const origin=req.get('origin');
  if(origin){
    let url:URL;
    try{url=new URL(origin);}catch{throw new ShareRequestError(400,'请求来源无效');}
    if(!['http:','https:'].includes(url.protocol)||url.username||url.password||
      url.search||url.hash||!url.hostname)
      throw new ShareRequestError(400,'请求来源无效');
    if(!localHosts.has(url.hostname)&&url.host!==req.get('host'))
      throw new ShareRequestError(403,'请求来源与分享服务不一致');
    return publicBase(origin);
  }
  const host=req.get('host');
  if(!host||!/^[A-Za-z0-9.[\]:-]+$/.test(host))
    throw new ShareRequestError(400,'缺少可用的公开访问地址');
  return publicBase(`${req.protocol==='https'?'https':'http'}://${host}`);
}

function controlError(error:ControlError){
  if(error.kind==='not-configured')return new ShareRequestError(503,'分享服务未配置','share-not-configured');
  if(error.kind==='runtime-credential')return new ShareRequestError(503,'分享服务凭据无效','share-credential');
  if(error.kind==='unavailable')return new ShareRequestError(503,'分享服务暂不可用','share-unavailable');
  if(error.kind==='user-credential')return new ShareRequestError(403,'分享授权未通过','share-forbidden');
  return new ShareRequestError(400,'分享请求无效','share-invalid');
}

/** Product-side share boundary: snapshots and Work metadata stay in Modra;
 * only the metadata reference and digest go to the control plane. */
export class ProductShareService{
  constructor(private readonly control:ControlConfig|null,private readonly publicBase?:string){}
  get configured(){return this.control!==null;}
  async create(service:ScopedModraService,projectId:string,input:ShareCreateInput,req:Request):Promise<ShareCreateOutput>{
    if(!this.control)throw new ShareRequestError(503,'分享服务未配置','share-not-configured');
    if(!uuidPattern.test(service.spaceId))
      throw new ShareRequestError(503,'公开分享需要独立控制面的资源空间','share-standalone');
    if(!uuidPattern.test(projectId))throw new ShareRequestError(400,'无效的作品 ID');
    const head=await service.get(projectId);
    const revision=input.revision??head.revision;
    if(!Number.isSafeInteger(revision)||revision<1)
      throw new ShareRequestError(400,'分享版本必须是正整数');
    if(revision>head.revision)throw new ShareRequestError(400,'分享版本高于作品当前版本');
    const title=(input.title??head.name).trim();
    if(!title||title.length>120)throw new ShareRequestError(400,'分享标题长度须为 1–120');
    let expiresAt:string|null=null;
    if(input.expiresAt!==undefined&&input.expiresAt!==null){
      const parsed=Date.parse(input.expiresAt);
      if(!Number.isFinite(parsed))throw new ShareRequestError(400,'无效的分享过期时间');
      expiresAt=new Date(parsed).toISOString();
    }
    const publicBase=sharePublicBaseFor(req,this.publicBase);
    const snapshot=await service.createShareSnapshot(projectId,revision);
    try{
      const result=await createShareLink(this.control,'modra',{
        product:'modra',spaceId:service.spaceId,
        work:{workId:projectId,title:head.name,headRevision:head.revision,
          createdAt:head.createdAt,updatedAt:head.updatedAt},
        snapshotRef:snapshot.snapshotRef,snapshotDigest:snapshot.snapshotDigest,
        title,revision,capabilities:[...defaultWorkShareCapabilities],expiresAt,publicBase
      });
      return {...result,workId:projectId,revision,
        snapshotRef:snapshot.snapshotRef,snapshotDigest:snapshot.snapshotDigest};
    }catch(error){
      if(error instanceof ControlError)throw controlError(error);
      throw error;
    }
  }
  async introspect(token:string):Promise<ShareIntrospectionResult>{
    if(!this.control)throw new ShareRequestError(503,'分享服务未配置','share-not-configured');
    try{
      const result=await introspectShareLink(this.control,'modra',token);
      if(result.share.status==='revoked')
        throw new ShareRequestError(410,'分享链接已撤销','share-revoked');
      if(result.share.status==='expired')
        throw new ShareRequestError(410,'分享链接已过期','share-expired');
      if(!result.snapshotRef||!result.snapshotDigest)
        throw new ShareRequestError(410,'分享链接不可用','share-inactive');
      const expected=shareSnapshotRef(result.share.workId,result.share.revision);
      if(result.snapshotRef!==expected)
        throw new ShareRequestError(503,'分享快照引用无效','share-snapshot');
      return result;
    }catch(error){
      if(error instanceof ShareRequestError)throw error;
      if(error instanceof ControlError){
        if(error.kind==='not-configured')
          throw new ShareRequestError(404,'分享链接不存在或已失效','share-not-found');
        throw controlError(error);
      }
      throw error;
    }
  }
}
