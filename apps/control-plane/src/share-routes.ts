import express,{type Express,type Request,type RequestHandler} from 'express';
import {
  ShareContractError,isShareProduct,isShareUuid,
  validateShareCreateRequest,validateShareIntrospectionRequest,validateShareUpdateRequest,
} from '@mcp-suite/share-contracts';
import {Fault} from './model.js';
import type {adapterAccess} from './adapter-access.js';
import type {Store} from './db.js';
import {listWindow} from './list-window.js';

const messages:Record<string,string>={
  product:'无效的产品',spaceId:'无效的 Space ID',workId:'无效的作品 ID',title:'标题长度须为 1–120',
  headRevision:'作品版本须为正整数',revision:'分享版本须为正整数',createdAt:'无效的创建时间',
  updatedAt:'无效的更新时间',snapshotRef:'无效的快照引用',snapshotDigest:'快照摘要须为 64 位十六进制',
  capabilities:'分享能力无效',expiresAt:'无效的过期时间',publicBase:'公开地址必须是不含凭据、查询和片段的 HTTP(S) 地址',
  token:'无效的分享令牌',fields:'没有可更新的字段',
};
function parse<T>(run:()=>T):T{
  try{return run();}
  catch(error){
    if(error instanceof ShareContractError)throw new Fault(400,messages[error.field]??'分享参数无效');
    throw error;
  }
}

export function mountShares(app:Express,store:Store,adapters:ReturnType<typeof adapterAccess>,configuredPublicBase?:string){
  const adapter:RequestHandler=(req,_res,next)=>{
    const product=req.body?.product;
    if(!isShareProduct(product))throw new Fault(400,'无效产品');
    adapters.authorize(product,req.get('authorization'),503);
    next();
  };
  app.post('/api/control/v1/shares',adapter,async(req,res)=>{
    const input=parse(()=>validateShareCreateRequest(req.body));
    const publicBase=input.publicBase??configuredPublicBase;
    if(!publicBase)throw new Fault(400,'未配置公开分享地址，请传入 publicBase 或设置 MCP_SHARE_PUBLIC_ORIGIN');
    res.status(201).json(await store.createShare(input,publicBase));
  });
  app.post('/api/control/v1/shares/introspect',adapter,async(req,res)=>{
    const input=parse(()=>validateShareIntrospectionRequest(req.body));
    const result=await store.resolveShareByToken(input.product,input.token);
    if(!result)throw new Fault(404,'分享链接不存在或无效');
    res.json(result);
  });

  const base='/api/admin/shares';
  app.param('shareId',(_req,_res,next,id)=>isShareUuid(id)?next():next(new Fault(400,'无效的分享 ID')));
  const idOf=(req:Request)=>{
    const id=req.params.shareId;
    if(typeof id!=='string')throw new Fault(400,'无效的分享 ID');
    return id;
  };
  app.get(base,async(req,res)=>res.json(await store.listShares(listWindow(req.query))));
  app.get(base+'/:shareId',async(req,res)=>{
    const share=await store.getShare(idOf(req));
    if(!share)throw new Fault(404,'分享链接不存在');
    res.json(share);
  });
  app.patch(base+'/:shareId',async(req,res)=>{
    const patch=parse(()=>validateShareUpdateRequest(req.body));
    res.json(await store.updateShare(idOf(req),patch));
  });
  app.post(base+'/:shareId/revoke',async(req,res)=>res.json(await store.revokeShare(idOf(req))));
  app.post(base+'/:shareId/restore',async(req,res)=>res.json(await store.restoreShare(idOf(req))));
  app.post(base+'/:shareId/rotate',async(req,res)=>res.json(await store.rotateShare(idOf(req))));
}
