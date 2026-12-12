import type {Express,RequestHandler} from 'express';
import {
  controlProducts,defaultLegacyGrants,isControlProduct,isControlUuid,
  type ControlProduct,type ControlIntrospection,type HeartbeatAcknowledgement,
} from '@mcp-suite/control-contracts';
import {Fault,nameOf,grantsOf,beatOf} from '../model.js';
import {mountCatalogs} from '../default-layer-routes.js';
import {mountShares} from '../share-routes.js';
import {adapterAccess} from '../adapter-access.js';
import {listWindow} from '../list-window.js';
import type {PluginLicense} from '../plugin-license.js';
import type {Store} from '../db.js';

export function legacyTokens(env:NodeJS.ProcessEnv,admin:string,valid:(value:string|undefined)=>boolean){
  const tokens=new Map<ControlProduct,string>(),seen=new Set([admin]);
  for(const p of controlProducts){
    const k='MCP_CONTROL_'+p.toUpperCase()+'_TOKEN',v=env[k];
    if(v!==undefined){if(!valid(v)||seen.has(v))throw new Error(k+' 必须独立，至少 24 位');tokens.set(p,v);seen.add(v);}
  }
  return tokens;
}

/** Install after admin authentication and before generic JSON parsing:
 * catalogs have their own larger body limit, and origin checks must precede
 * all server-to-server v1 routes. */
export function mountLegacyCatalogs(app:Express,store:Store,tokens:ReadonlyMap<ControlProduct,string>){
  const adapters=adapterAccess(tokens);
  app.use('/api/control/v1',(req,_res,next)=>req.get('origin')?next(new Fault(403,'仅支持服务端调用')):next());
  app.get('/api/admin/products',(_req,res)=>res.json({products:adapters.products}));
  mountCatalogs(app,store,adapters);
  return adapters;
}

/** The remaining v1 endpoints share the existing 6 KiB parser. */
export function mountLegacyControl(app:Express,store:Store,adapters:ReturnType<typeof adapterAccess>,sharePublicBase?:string,license?:PluginLicense){
  mountShares(app,store,adapters,sharePublicBase);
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
  app.get('/api/admin/spaces',async(req,res)=>res.json(await store.listSpaces(listWindow(req.query))));
  app.post('/api/admin/spaces',async(req,res)=>res.status(201).json(await store.createSpace(nameOf(req.body?.name))));
  app.get('/api/admin/keys',async(req,res)=>res.json(await store.list(listWindow(req.query))));
  app.post('/api/admin/keys',async(req,res)=>{
    const spaceId:unknown=req.body?.spaceId;
    if(spaceId!==undefined&&!isControlUuid(spaceId))throw new Fault(400,'无效的 Space ID');
    res.status(201).json(await store.create(nameOf(req.body?.name),grantsOf(req.body?.grants??defaultLegacyGrants()),spaceId));
  });
  app.param('legacyKeyId',(_req,_res,next,id)=>isControlUuid(id)?next():next(new Fault(400,'无效的 Key ID')));
  app.post('/api/admin/keys/:legacyKeyId/rotate',async(req,res)=>res.json(await store.rotate(req.params.legacyKeyId)));
  app.patch('/api/admin/keys/:legacyKeyId/grants',async(req,res)=>res.json(await store.updateGrants(req.params.legacyKeyId,grantsOf(req.body?.grants))));
  app.delete('/api/admin/keys/:legacyKeyId',async(req,res)=>res.json(await store.disable(req.params.legacyKeyId)));
  const configured=new Set(adapters.products);
  app.get('/api/admin/monitor',async(_req,res)=>res.json(await store.monitor(configured)));
}
