import express from 'express';
import {isScopedPluginSecret,verifyScopedPluginIdentity,signScopedPluginIdentity,type ScopedPluginIdentity} from '@mcp-suite/control-contracts/plugin-identity';
import {isAbsolute,join} from 'node:path';

export function nativeConfig(env:NodeJS.ProcessEnv){
  if(env.MODRA_NATIVE_PLUGIN!=='1')return;
  const secret=env.MCP_UPSTREAM_TOKEN,root=env.MCP_RESOURCE_DATA_DIR;
  if(!isScopedPluginSecret(secret)||!root||!isAbsolute(root))throw Error('Native Modra requires scoped identity and platform storage');
  for(const key of ['MODRA_PROJECT_ROOT','MODRA_API_TOKEN','MODRA_ADMIN_TOKEN','MODRA_API_KEYS_FILE','MODRA_SESSION_SECRET','MODRA_SHARE_SESSION_SECRET','MODRA_PUBLIC_ORIGIN','MCP_CONTROL_URL','MCP_CONTROL_ADAPTER_TOKEN']){
    if(env[key]!==undefined)throw Error('Native Modra forbids legacy setting: '+key);
  }
  return {secret,projectRoot:join(root,'projects')};
}
export function installNativeRuntime(app:express.Express,secret:string){
  app.use(express.json({limit:'2mb'}));
  app.use((req,res,next)=>{
    if(req.path==='/api/health'&&req.method==='GET')return next();
    const mcp=req.path==='/mcp';
    const auth=req.get('authorization');
    const raw=mcp?(auth?.startsWith('Bearer ')?auth.slice(7):undefined):req.get('x-mcp-suite-viewer-scope');
    const proof=verifyScopedPluginIdentity(secret,raw,mcp?'request':'viewer-request');
    if(!proof||proof.pluginId!=='modra.mcp'){
      res.set('Cache-Control','no-store').status(401).json({error:'Native plugin identity required'});return;
    }
    // The gateway authenticates the browser origin and signs each request.
    // Never use a user-supplied Space, project ID, cookie or unsigned selector
    // as the storage principal. The same Key may access all its projects.
    if(!mcp&&req.get('origin')!==undefined&&req.get('origin')!=='http://'+req.get('host')){
      res.status(403).json({error:'非法请求来源'});return;
    }
    if(!mcp&&(req.path.startsWith('/api/')&&!/^\/api\/projects(?:\/|$)/.test(req.path)||
      req.path==='/share'||req.path.startsWith('/admin/')||
      /\/share\/?$/.test(req.path)&&req.method!=='GET')){
      res.status(404).json({error:'原生插件不提供此入口'});return;
    }
    res.locals.modraSpaceId=proof.keyId;
    res.locals.modraNativeIdentity=proof;
    next();
  });
}
export function nativeWorkbenchUrl(secret:string,identity:ScopedPluginIdentity){
  const proof=signScopedPluginIdentity(secret,{kind:'viewer',pluginId:identity.pluginId,keyId:identity.keyId,instance:identity.instance,sessionId:identity.sessionId,appOrigin:identity.appOrigin});
  return new URL('/__suite__/native/'+proof,identity.appOrigin).href;
}
