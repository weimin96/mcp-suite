import express from 'express';
import {randomBytes} from 'node:crypto';
import {authorizeControlKey,ControlError,createRuntimeHeartbeat,introspectControlKey,type ControlConfig} from '@mcp-suite/control-client';
import {createSessionCookies,productOriginAllowed} from './http-auth.js';

type Grant={spaceId:string;keyId:string};
const recheckMs=5000;

// Share one bounded, nonoverlapping recheck per credential, not per open SSE connection.
// An unavailable authority closes the streams just like a revoked credential.
function streamLeases(config:ControlConfig){
  type Lease={responses:Set<express.Response>;timer?:NodeJS.Timeout};
  const leases=new Map<string,Lease>();
  return (grant:Grant,res:express.Response,expiresAt?:number)=>{
    const {keyId,spaceId}=grant;
    const name=keyId+':'+spaceId;
    let lease=leases.get(name);
    if(!lease){
      const fresh:Lease={responses:new Set()};
      const check=async()=>{
        let active=false;
        let failure:unknown;
        try{active=await introspectControlKey(config,'modra',keyId,spaceId);}
        catch(error){failure=error;/* Fail closed if the authority is unavailable. */}
        if(leases.get(name)!==fresh)return;
        if(active){fresh.timer=setTimeout(()=>void check(),recheckMs).unref();return;}
        if(failure instanceof ControlError&&failure.kind!=='user-credential')
          console.warn('Modra control recheck failed:',failure.message);
        leases.delete(name);
        for(const response of fresh.responses)response.end();
      };
      fresh.timer=setTimeout(()=>void check(),recheckMs).unref();
      leases.set(name,fresh);lease=fresh;
    }
    lease.responses.add(res);
    const expiry=expiresAt===undefined?undefined:setTimeout(()=>res.end(),Math.max(0,expiresAt-Date.now())).unref();
    res.once('close',()=>{
      clearTimeout(expiry);
      lease.responses.delete(res);
      if(!lease.responses.size&&leases.get(name)===lease){
        clearTimeout(lease.timer);leases.delete(name);
      }
    });
  };
}

export function installManagedRuntime(app:express.Express,config:ControlConfig){
  // A stale MODRA_ADMIN_TOKEN or MODRA_API_TOKEN must never become a tenant credential.
  const cookieSecret=process.env.MODRA_SESSION_SECRET;
  if(cookieSecret&&(cookieSecret.length<24||[config.adapterToken,process.env.MODRA_ADMIN_TOKEN,process.env.MODRA_API_TOKEN].includes(cookieSecret)))
    throw new Error('托管模式的 MODRA_SESSION_SECRET 必须是独立的强凭据');
  const cookies=createSessionCookies(cookieSecret||randomBytes(32).toString('hex'));
  const watch=streamLeases(config);
  const authorize=async(raw:unknown):Promise<Grant>=>{
    if(typeof raw!=='string')throw new ControlError(401,'Invalid credential');
    const result=await authorizeControlKey(config,'modra',raw);
    if(!result.keyId)throw new ControlError(503,'Control plane did not return a key ID');
    return {spaceId:result.spaceId,keyId:result.keyId};
  };
  const publicUrl=process.env.MCP_CONTROL_PUBLIC_URL;
  let publicBase:string|undefined;
  if(publicUrl){
    const url=new URL(publicUrl);
    if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.search||url.hash)
      throw new Error('MCP_CONTROL_PUBLIC_URL 必须是无凭据的 HTTP(S) 公开入口');
    publicBase=url.href.replace(/\/+$/,'');
  }
  // Never redirect a credential-bearing management API request to another origin.
  app.use(['/api/admin','/api/control'],(_req,res)=>res.status(410).json({error:'请使用独立管理中心'}));
  for(const page of ['keys','monitor']){
    app.get(['/admin/'+page,'/api/management/console/'+page],(_req,res)=>{
      res.set({'Cache-Control':'no-store','Referrer-Policy':'no-referrer'});
      if(!publicBase){res.status(410).type('text').send('请从独立管理中心访问此页面');return;}
      res.redirect(302,publicBase+'/admin/'+page);
    });
  }
  let inFlight=0;
  app.use(express.json({limit:'2mb'}));
  app.post('/api/login',async(req,res)=>{
    if(!productOriginAllowed(req,res))return;
    const grant=await authorize(req.body?.token);
    cookies.issue(req,res,{...grant,admin:false});
    res.set('Cache-Control','no-store').json({authenticated:true});
  });
  app.use(async(req,res,next)=>{
    if((!req.path.startsWith('/api/')&&req.path!=='/mcp')||req.path==='/api/health'||
      req.path.startsWith('/api/share/'))return next();
    if(!productOriginAllowed(req,res))return;
    const auth=req.get('authorization');
    let grant:Grant;
    let expiresAt:number|undefined;
    if(auth!==undefined){
      grant=await authorize(auth.startsWith('Bearer ')?auth.slice(7):null);
    }else{
      const session=req.path==='/mcp'?null:cookies.read(req.get('cookie'));
      if(!session||session.admin||!await introspectControlKey(config,'modra',session.keyId,session.spaceId)){
        res.set('Cache-Control','no-store').status(401).json({error:'需要认证'});return;
      }
      grant=session;expiresAt=session.expiresAt;
    }
    if(res.destroyed||res.writableEnded)return;
    if(req.path.endsWith('/events'))watch(grant,res,expiresAt);
    else{
      inFlight++;let counted=true;
      const done=()=>{if(counted){counted=false;inFlight--;}};
      res.once('close',done);res.once('finish',done);
    }
    res.locals.modraSpaceId=grant.spaceId;
    next();
  });
  // Modra's transport is stateless. SSE subscriptions are not Viewer instances or readiness ACKs.
  return ()=>createRuntimeHeartbeat(config,'modra',()=>({
    mcpSessions:0,viewerConnected:null,viewerReady:null,inFlightRequests:inFlight
  }),{onError:()=>console.warn('Modra control heartbeat failed')});
}
