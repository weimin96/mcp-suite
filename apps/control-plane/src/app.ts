import express, {type RequestHandler, type ErrorRequestHandler} from 'express';
import {fileURLToPath} from 'node:url';
import {createHash,timingSafeEqual} from 'node:crypto';
import {Fault, nameOf, grantsOf, controlProducts, product, uuid, beatOf, type ControlProduct} from './model.js';
import {mountCatalogs} from './default-layer-routes.js';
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
  return {admin:admin!,tokens};
}
const authenticated=(supplied:string|undefined,secret:string)=>!!supplied&&timingSafeEqual(
  createHash('sha256').update(supplied).digest(),createHash('sha256').update('Bearer '+secret).digest());
export function makeApp(store:Store,secrets:ReturnType<typeof config>){
  const app=express();app.disable('x-powered-by');
  app.use((_req,res,next)=>{
    res.set({'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY','Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'"});next();
  });
  app.get('/healthz',(_req,res)=>res.json({ok:true}));
  app.get('/readyz',async(_req,res)=>{await store.ready();res.json({ok:true});});
  app.use('/api/admin',(req,_res,next)=>authenticated(req.get('authorization'),secrets.admin)?next():next(new Fault(401,'管理凭据无效')));
  app.use('/api/control/v1',(req,_res,next)=>req.get('origin')?next(new Fault(403,'仅支持服务端调用')):next());
  mountCatalogs(app,store,secrets.tokens,authenticated);
  app.use('/api',express.json({limit:'6kb',strict:true}));
  const adapter:RequestHandler=(req,res,next)=>{
    const p=req.body?.product;
    if(!product(p))throw new Fault(400,'无效产品');
    const token=secrets.tokens.get(p);if(!token)throw new Fault(503,'此产品未配置');
    if(!authenticated(req.get('authorization'),token))throw new Fault(401,'Runtime 凭据无效');
    res.locals.product=p;next();
  };
  app.post('/api/control/v1/authorize',adapter,async(req,res)=>{
    const key=await store.authorize(res.locals.product,req.body.apiKey);if(!key)throw new Fault(403,'授权未通过');res.json(key);
  });
  app.post('/api/control/v1/introspect',adapter,async(req,res)=>{
    const {keyId,spaceId}=req.body;
    if(!uuid(keyId)||!uuid(spaceId))throw new Fault(400,'无效的 Key 或 Space ID');
    if(!await store.active(res.locals.product,keyId,spaceId))throw new Fault(403,'授权未通过');res.json({active:true});
  });
  app.post('/api/control/v1/heartbeat',adapter,async(req,res)=>{
    await store.heartbeat(res.locals.product,beatOf(req.body));res.json({ok:true});
  });
  app.get('/api/admin/keys',async(_req,res)=>res.json(await store.list()));
  app.post('/api/admin/keys',async(req,res)=>res.status(201).json(await store.create(nameOf(req.body?.name),grantsOf(req.body?.grants??['modra']))));
  app.param('id',(_req,_res,next,id)=>uuid(id)?next():next(new Fault(400,'无效的 Key ID')));
  app.post('/api/admin/keys/:id/rotate',async(req,res)=>res.json(await store.rotate(req.params.id)));
  app.patch('/api/admin/keys/:id/grants',async(req,res)=>res.json(await store.updateGrants(req.params.id,grantsOf(req.body?.grants))));
  app.delete('/api/admin/keys/:id',async(req,res)=>res.json(await store.disable(req.params.id)));
  app.get('/api/admin/monitor',async(_req,res)=>res.json(await store.monitor(new Set(secrets.tokens.keys()))));
  const pub=fileURLToPath(new URL('../public/',import.meta.url));
  app.get(['/','/admin','/admin/keys','/admin/monitor','/admin/default-layers'],(_req,res)=>res.sendFile('index.html',{root:pub}));
  app.use('/assets',express.static(pub,{index:false,redirect:false,fallthrough:false}));
  app.use((_req,res)=>res.status(404).json({error:'未找到'}));
  const end:ErrorRequestHandler=(e,_req,res,_next)=>{
    const status=e instanceof Fault?e.status:e?.type==='entity.too.large'?413:e?.type==='entity.parse.failed'?400:e?.status===404?404:503;
    res.status(status).json({error:e instanceof Fault?e.message:status===503?'控制面暂不可用':'请求无效'});
  };app.use(end);return app;
}
