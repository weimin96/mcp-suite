import express from 'express';
import {createHmac,timingSafeEqual} from 'node:crypto';
import {z} from 'zod';
import {encodeMeshBinary} from '@modra/shared';
import {ControlError} from '@mcp-suite/control-client';
import type {ShareCapability} from '@mcp-suite/share-contracts';
import type {ModraWorkerPool} from './remote-service.js';
import {ProductShareService,ShareRequestError} from './share-service.js';

const SHARE_SESSION_COOKIE='modra_share';
const SHARE_SESSION_TTL_MS=5*60*1000;
const tokenSchema=z.string().min(1).max(512);

type ShareSession={
  shareId:string;
  workId:string;
  spaceId:string;
  revision:number;
  snapshotRef:string;
  snapshotDigest:string;
  title:string;
  capabilities:ShareCapability[];
  expiresAt:number;
};
type ShareRouteOptions={sessionSecret:string};

function signature(secret:string,payload:string){
  return createHmac('sha256',secret).update(payload).digest('hex');
}
function safeEqual(left:string,right:string){
  const a=Buffer.from(left),b=Buffer.from(right);
  return a.length===b.length&&timingSafeEqual(a,b);
}
function readShareSession(cookie:string|undefined,secret:string):ShareSession|null{
  if(!cookie)return null;
  const match=/(?:^|;\s*)modra_share=([^;]+)/.exec(cookie);
  if(!match)return null;
  const [payload,provided]=match[1].split('.');
  if(!payload||!provided||!safeEqual(provided,signature(secret,payload)))return null;
  try{
    const value=JSON.parse(Buffer.from(payload,'base64url').toString('utf8')) as ShareSession;
    if(!value||typeof value.shareId!=='string'||typeof value.workId!=='string'||
      typeof value.spaceId!=='string'||!Number.isSafeInteger(value.revision)||
      typeof value.snapshotRef!=='string'||typeof value.snapshotDigest!=='string'||
      typeof value.title!=='string'||!Array.isArray(value.capabilities)||
      !Number.isSafeInteger(value.expiresAt))return null;
    return value;
  }catch{return null;}
}
function issueShareSession(req:express.Request,res:express.Response,session:ShareSession,secret:string){
  const payload=Buffer.from(JSON.stringify(session)).toString('base64url');
  res.cookie(SHARE_SESSION_COOKIE,payload+'.'+signature(secret,payload),{
    httpOnly:true,sameSite:'lax',path:'/api/share',
    secure:process.env.MODRA_SECURE_COOKIE==='true'||req.secure,
    maxAge:Math.max(0,session.expiresAt-Date.now())
  });
}

export function sendShareError(res:express.Response,error:unknown):boolean{
  if(error instanceof ShareRequestError){
    res.set('Cache-Control','no-store').status(error.status).json({error:error.message,code:error.code});
    return true;
  }
  if(error instanceof ControlError){
    const status=error.kind==='invalid-request'?400:
      error.kind==='not-configured'?503:error.kind==='user-credential'?403:503;
    res.set('Cache-Control','no-store').status(status).json({
      error:error.kind==='not-configured'?'分享服务未配置':'分享服务暂不可用',
      code:'share-unavailable'
    });
    return true;
  }
  return false;
}

/** Anonymous public share routes. The control plane remains the only authority
 * for token status; Modra only serves the fixed snapshot identified by an
 * active introspection and an HttpOnly share session cookie. */
export function installShareRoutes(app:express.Express,pool:ModraWorkerPool,shares:ProductShareService,options:ShareRouteOptions){
  const headers=(res:express.Response)=>res.set({
    'Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff'
  });
  app.post('/api/share/session',express.json({limit:'4kb'}),(req,res,next)=>{
    headers(res);
    (async()=>{
      const token=tokenSchema.parse(req.body?.token);
      const result=await shares.introspect(token);
      const service=pool.forSpace(result.share.spaceId);
      let snapshot;
      try{snapshot=await service.readShareSnapshot(result.share.workId,result.share.revision);}
      catch{throw new ShareRequestError(404,'分享快照不可用','share-snapshot');}
      if(snapshot.digest!==result.snapshotDigest||result.snapshotRef===null)
        throw new ShareRequestError(404,'分享快照摘要不一致','share-snapshot');
      const remaining=result.share.expiresAt===null?Number.POSITIVE_INFINITY:
        Date.parse(result.share.expiresAt);
      const session:ShareSession={
        shareId:result.share.id,workId:result.share.workId,spaceId:result.share.spaceId,
        revision:result.share.revision,snapshotRef:result.snapshotRef,
        snapshotDigest:result.snapshotDigest,title:result.share.title,
        capabilities:result.share.capabilities,
        expiresAt:Math.min(Date.now()+SHARE_SESSION_TTL_MS,remaining)
      };
      issueShareSession(req,res,session,options.sessionSecret);
      res.json({
        product:'modra',status:result.share.status,
        work:{workId:result.share.workId,title:result.share.title,revision:result.share.revision},
        capabilities:result.share.capabilities,revision:result.share.revision,title:result.share.title,
        expiresAt:result.share.expiresAt,snapshotRef:result.snapshotRef,
        snapshotDigest:result.snapshotDigest,snapshotPath:'/api/share/snapshot',
        meshPath:'/api/share/mesh.bin',sessionExpiresAt:new Date(session.expiresAt).toISOString()
      });
    })().catch(error=>{
      if(sendShareError(res,error))return;
      if(error instanceof z.ZodError){res.status(400).json({error:'分享链接无效',code:'share-token'});return;}
      next(error);
    });
  });
  const requireSession=(req:express.Request,res:express.Response):ShareSession|null=>{
    headers(res);
    const session=readShareSession(req.get('cookie'),options.sessionSecret);
    if(!session){res.status(401).json({error:'分享会话已失效',code:'share-session'});return null;}
    if(Date.now()>=session.expiresAt){res.status(410).json({error:'分享会话已过期',code:'share-expired'});return null;}
    return session;
  };
  app.get('/api/share/snapshot',(req,res,next)=>{
    const session=requireSession(req,res);
    if(!session)return;
    void (async()=>{
      const snapshot=await pool.forSpace(session.spaceId).readShareSnapshot(session.workId,session.revision);
      if(snapshot.digest!==session.snapshotDigest)
        throw new ShareRequestError(409,'分享快照摘要不一致','share-snapshot');
      res.json({
        product:'modra',work:{workId:session.workId,title:session.title,revision:session.revision},
        revision:session.revision,format:snapshot.projectFormat,project:snapshot.project,
        capabilities:session.capabilities,snapshotRef:session.snapshotRef,snapshotDigest:snapshot.digest
      });
    })().catch(error=>{if(!sendShareError(res,error))next(error);});
  });
  const meshFor=async(session:ShareSession)=>{
    const snapshot=await pool.forSpace(session.spaceId).readShareSnapshot(session.workId,session.revision);
    if(snapshot.digest!==session.snapshotDigest)
      throw new ShareRequestError(409,'分享快照摘要不一致','share-snapshot');
    return pool.forSpace(session.spaceId).shareMesh(session.workId,session.revision);
  };
  app.get('/api/share/mesh',(req,res,next)=>{
    const session=requireSession(req,res);
    if(!session)return;
    void meshFor(session).then(result=>res.json(result))
      .catch(error=>{if(!sendShareError(res,error))next(error);});
  });
  app.get('/api/share/mesh.bin',(req,res,next)=>{
    const session=requireSession(req,res);
    if(!session)return;
    void meshFor(session).then(result=>{
      res.set('Content-Type','application/octet-stream');
      res.send(Buffer.from(encodeMeshBinary(result.mesh)));
    }).catch(error=>{if(!sendShareError(res,error))next(error);});
  });
}
