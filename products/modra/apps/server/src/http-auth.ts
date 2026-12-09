import type express from 'express';
import {createHmac,timingSafeEqual} from 'node:crypto';
export const authorizePath='/api/control/v1/authorize';
export const asAsync=(fn:(req:express.Request,res:express.Response)=>unknown)=>
  (req:express.Request,res:express.Response,next:express.NextFunction)=>{
    Promise.resolve().then(()=>fn(req,res)).catch(next);
  };
export const equals=(a:string,b:string)=>{
  const left=Buffer.from(a);const right=Buffer.from(b);
  return left.length===right.length && timingSafeEqual(left,right);
};
export type SessionPrincipal={spaceId:string;keyId:string;admin:boolean;expiresAt:number};
export function createSessionCookies(sessionSecret:string){
  const sign=(value:string)=>createHmac('sha256',sessionSecret).update(value).digest('hex');
  const issueSession=(principal:Omit<SessionPrincipal,'expiresAt'>)=>{
    const payload=Buffer.from(JSON.stringify({...principal,
      expiresAt:Date.now()+86400000})).toString('base64url');
    return payload+'.'+sign(payload);
  };
  const readSession=(cookie:string|undefined):SessionPrincipal|null=>{
    if(!cookie)return null;
    const match=/(?:^|;\s*)modra_session=([^;]+)/.exec(cookie);
    if(!match)return null;
    const [payload,signature]=match[1].split('.');
    if(!payload||!equals(signature??'',sign(payload)))return null;
    try{
      const value=JSON.parse(Buffer.from(payload,'base64url').toString('utf8')) as SessionPrincipal;
      if(!value||typeof value.spaceId!=='string'||typeof value.keyId!=='string'||
        typeof value.admin!=='boolean'||!Number.isSafeInteger(value.expiresAt)||
        value.expiresAt<=Date.now())return null;
      return value;
    }catch{return null;}
  };
  return {read:readSession,issue:(req:express.Request,res:express.Response,principal:Omit<SessionPrincipal,'expiresAt'>)=>{
    res.cookie('modra_session',issueSession(principal),{httpOnly:true,sameSite:'strict',
      secure:process.env.MODRA_SECURE_COOKIE==='true'||req.secure,path:'/',maxAge:86400000});
  }};
}

export function productOriginAllowed(req:express.Request,res:express.Response){
  const origin=req.get('origin');
  if(origin){
    try{
      const url=new URL(origin);
      if(!['localhost','127.0.0.1','::1'].includes(url.hostname)&&url.host!==req.get('host')){
        res.status(403).json({error:'非法请求来源'});return false;
      }
    }catch {res.status(403).json({error:'非法请求来源'});return false;}
  }
  return true;
}
