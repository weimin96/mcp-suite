import express, {type RequestHandler, type ErrorRequestHandler} from 'express';
import {fileURLToPath} from 'node:url';
import {controlProducts,isControlProduct,isControlUuid,type ControlProduct,type ControlIntrospection,type HeartbeatAcknowledgement} from '@mcp-suite/control-contracts';
import {validateSharePublicBase} from '@mcp-suite/share-contracts';
import {Fault, nameOf, grantsOf, beatOf} from './model.js';
import {mountCatalogs} from './default-layer-routes.js';
import {applicationGateway} from './plugin-application-gateway.js';
import {mountPluginGateway} from './plugin-gateway.js';
import {PluginRuntimeController} from './plugin-runtime.js';
import {mountPlugins} from './plugin-routes.js';
import {mountPluginResources} from './plugin-resource-routes.js';
import {mountPluginLicense,type PluginLicense} from './plugin-license.js';
import {mountPluginReleases} from './plugin-release-routes.js';
import {mountShares} from './share-routes.js';
import {adapterAccess,authenticated} from './adapter-access.js';
import type {Store} from './db.js';

export function config(env:NodeJS.ProcessEnv){
  const valid=(v:string|undefined)=>typeof v==='string'&&/^[!-~]{24,4096}$/.test(v);
  const admin=env.MCP_CONTROL_ADMIN_TOKEN;
  if(!valid(admin))throw new Error('请配置独立的 MCP_CONTROL_ADMIN_TOKEN（至少 24 位）');
  const tokens=new Map<ControlProduct,string>(),seen=new Set([admin]);
  for(const p of controlProducts){
    const k='MCP_CONTROL_'+p.toUpperCase()+'_TOKEN',v=env[k];
    if(v!==undefined){if(!valid(v)||seen.has(v))throw new Error(k+' 必须独立，至少 24 位');tokens.set(p,v);seen.add(v);}
  }
  let sharePublicBase:string|undefined;
  if(env.MCP_SHARE_PUBLIC_ORIGIN!==undefined){
    try{sharePublicBase=validateSharePublicBase(env.MCP_SHARE_PUBLIC_ORIGIN);}
    catch{throw new Error('MCP_SHARE_PUBLIC_ORIGIN 必须是不含凭据、查询和片段的 HTTP(S) 地址');}
  }
  return {admin:admin!,tokens,sharePublicBase};
}
export function makeApp(store:Store,secrets:ReturnType<typeof config>,controller=new PluginRuntimeController(store),license?:PluginLicense){
  const app=express();app.disable('x-powered-by');
  const appGateway=applicationGateway(store,controller,license,process.env,new Set([secrets.admin,...secrets.tokens.values()]));
  if(appGateway){app.locals.pluginApplicationGateway=appGateway;app.use(appGateway.middleware);}
  const adapters=adapterAccess(secrets.tokens);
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
  app.use('/api/control/v1',(req,_res,next)=>req.get('origin')?next(new Fault(403,'仅支持服务端调用')):next());
  app.get('/api/admin/products',(_req,res)=>res.json({products:adapters.products}));
  mountCatalogs(app,store,adapters);
  if(license)mountPluginLicense(app,license,()=>controller.refreshLicense());
  mountPlugins(app,store,controller,license);
  mountPluginResources(app,store,controller);
  mountPluginReleases(app,store,controller);
  mountPluginGateway(app,store,controller,secrets,license,appGateway);
  app.use('/api',express.json({limit:'6kb',strict:true}));
  mountShares(app,store,adapters,secrets.sharePublicBase);
  const adapter:RequestHandler=(req,res,next)=>{
    const p=req.body?.product;
    if(!isControlProduct(p))throw new Fault(400,'无效产品');
    adapters.authorize(p,req.get('authorization'),503);
    res.locals.product=p;next();
  };
  app.post('/api/control/v1/authorize',adapter,async(req,res)=>{
    license?.assertAllowed('product.'+res.locals.product);
    const key=await store.authorize(res.locals.product,req.body.apiKey);if(!key)throw new Fault(403,'授权未通过');res.json(key);
  });
  app.post('/api/control/v1/introspect',adapter,async(req,res)=>{
    const {keyId,spaceId}=req.body;
    if(!isControlUuid(keyId)||!isControlUuid(spaceId))throw new Fault(400,'无效的 Key 或 Space ID');
    license?.assertAllowed('product.'+res.locals.product);
    if(!await store.active(res.locals.product,keyId,spaceId))throw new Fault(403,'授权未通过');res.json({active:true} satisfies ControlIntrospection);
  });
  app.post('/api/control/v1/heartbeat',adapter,async(req,res)=>{
    await store.heartbeat(res.locals.product,beatOf(req.body));res.json({ok:true} satisfies HeartbeatAcknowledgement);
  });
  app.get('/api/admin/spaces',async(_req,res)=>res.json(await store.listSpaces()));
  app.post('/api/admin/spaces',async(req,res)=>res.status(201).json(await store.createSpace(nameOf(req.body?.name))));
  app.get('/api/admin/keys',async(_req,res)=>res.json(await store.list()));
  app.post('/api/admin/keys',async(req,res)=>{
    const spaceId:unknown=req.body?.spaceId;
    if(spaceId!==undefined&&!isControlUuid(spaceId))throw new Fault(400,'无效的 Space ID');
    res.status(201).json(await store.create(nameOf(req.body?.name),grantsOf(req.body?.grants??['modra']),spaceId));
  });
  app.param('id',(_req,_res,next,id)=>isControlUuid(id)?next():next(new Fault(400,'无效的 Key ID')));
  app.post('/api/admin/keys/:id/rotate',async(req,res)=>res.json(await store.rotate(req.params.id)));
  app.patch('/api/admin/keys/:id/grants',async(req,res)=>res.json(await store.updateGrants(req.params.id,grantsOf(req.body?.grants))));
  app.delete('/api/admin/keys/:id',async(req,res)=>res.json(await store.disable(req.params.id)));
  const configured=new Set(adapters.products);
  app.get('/api/admin/monitor',async(_req,res)=>res.json(await store.monitor(configured)));
  const pub=fileURLToPath(new URL('../public/',import.meta.url));
  app.get(['/','/admin','/admin/keys','/admin/monitor','/admin/default-layers','/admin/shares','/admin/plugins'],(_req,res)=>res.sendFile('index.html',{root:pub}));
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
