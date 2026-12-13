import express, {type ErrorRequestHandler} from 'express';
import {fileURLToPath} from 'node:url';
import {legacyTokens,mountLegacyCatalogs,mountLegacyControl} from './compat/legacy-control-routes.js';
import {validateSharePublicBase} from '@mcp-suite/share-contracts';
import {Fault} from './model.js';
import {applicationGateway} from './plugin-application-gateway.js';
import {mountPluginGateway} from './plugin-gateway.js';
import type {GatewayTraces} from './plugin-gateway-trace.js';
import {mountWorkspace} from './workspace-routes.js';
import {discoveryModel} from './workspace-semantic.js';
import {PluginRuntimeController} from './plugin-runtime.js';
import {mountPlugins} from './plugin-routes.js';
import {mountPluginResources} from './plugin-resource-routes.js';
import {mountPluginLicense,type PluginLicense} from './plugin-license.js';
import {mountPluginReleases} from './plugin-release-routes.js';
import {authenticated} from './adapter-access.js';
import type {Store} from './db.js';

export function config(env:NodeJS.ProcessEnv){
  const valid=(v:string|undefined)=>typeof v==='string'&&/^[!-~]{24,4096}$/.test(v);
  const admin=env.MCP_CONTROL_ADMIN_TOKEN;
  if(!valid(admin))throw new Error('请配置独立的 MCP_CONTROL_ADMIN_TOKEN（至少 24 位）');
  const tokens=legacyTokens(env,admin!,valid);
  let sharePublicBase:string|undefined;
  if(env.MCP_SHARE_PUBLIC_ORIGIN!==undefined){
    try{sharePublicBase=validateSharePublicBase(env.MCP_SHARE_PUBLIC_ORIGIN);}
    catch{throw new Error('MCP_SHARE_PUBLIC_ORIGIN 必须是不含凭据、查询和片段的 HTTP(S) 地址');}
  }
  const discovery=discoveryModel(env);
  return {admin:admin!,tokens,sharePublicBase,...(discovery&&{discovery})};
}
export function makeApp(store:Store,secrets:ReturnType<typeof config>,controller=new PluginRuntimeController(store),license?:PluginLicense,traces?:GatewayTraces){
  const app=express();app.disable('x-powered-by');
  const appGateway=applicationGateway(store,controller,license,process.env,new Set([secrets.admin,...secrets.tokens.values()]));
  if(appGateway){app.locals.pluginApplicationGateway=appGateway;app.use(appGateway.middleware);}
  app.use((_req,res,next)=>{
    res.set({'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY','Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'"});next();
  });
  app.get('/healthz',(_req,res)=>res.json({ok:true}));
  app.get('/readyz',async(_req,res)=>{await store.ready();res.json({ok:true});});
  app.use('/api/admin',(req,_res,next)=>authenticated(req.get('authorization'),secrets.admin)?next():next(new Fault(401,'管理凭据无效')));
  // Read-only inspection stays available during a release operation.
  app.use('/api/admin/plugins/:pluginId',(req,_res,next)=>{
    try{if(!['GET','HEAD','OPTIONS'].includes(req.method))store.assertNoPluginUpgrade(String(req.params.pluginId));next();}
    catch(error){next(error);}
  });
  const adapters=mountLegacyCatalogs(app,store,secrets.tokens);
  if(license)mountPluginLicense(app,license,()=>controller.refreshLicense());
  mountPlugins(app,store,controller,license);
  mountPluginResources(app,store,controller);
  mountPluginReleases(app,store,controller);
  const gateway=mountPluginGateway(app,store,controller,secrets,license,appGateway,traces);
  mountWorkspace(app,{store,gateway,license,discovery:secrets.discovery},secrets.admin);
  app.use('/api',express.json({limit:'6kb',strict:true}));
  mountLegacyControl(app,store,adapters,secrets.sharePublicBase,license);
  const pub=fileURLToPath(new URL('../public/',import.meta.url));
  app.get(['/','/admin','/admin/keys','/admin/monitor','/admin/default-layers','/admin/shares','/admin/plugins'],(_req,res)=>res.sendFile('react-admin/index.html',{root:pub}));
  // Opaque-origin sandbox shell: never serves arbitrary plugin HTML in the admin origin.
  app.get('/plugin-app-frame',(_req,res)=>res.set({
    'X-Frame-Options':'SAMEORIGIN',
    'Content-Security-Policy':"default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; frame-src 'self' about:; img-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'; sandbox allow-scripts",
  }).sendFile('plugin-app-frame.html',{root:pub}));
  app.use('/assets',express.static(pub,{index:false,redirect:false,fallthrough:false}));
  app.use((_req,res)=>res.status(404).json({error:'未找到'}));
  const end:ErrorRequestHandler=(e,_req,res,_next)=>{
    const status=e instanceof Fault?e.status:e?.type==='entity.too.large'?413:e?.type==='entity.parse.failed'?400:e?.status===404?404:503;
    res.status(status).json({error:e instanceof Fault?e.message:status===503?'控制面暂不可用':'请求无效'});
  };app.use(end);return app;
}
