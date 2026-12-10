import express,{type Express,type Request} from 'express';
import {CATALOG_EPOCH_HEADER,isMapProduct,MAX_DEFAULT_LAYER_BYTES,type MapProduct} from '@mcp-suite/control-contracts';
import {revisionOf,treeOf} from './default-layers.js';
import {Fault} from './model.js';
import type {adapterAccess} from './adapter-access.js';
import type {Store} from './db.js';

export function mountCatalogs(app:Express,store:Store,adapters:ReturnType<typeof adapterAccess>){
  const products=adapters.products.filter(isMapProduct);
  const mapProduct=(value:unknown):MapProduct=>{
    if(!isMapProduct(value))throw new Fault(404,'此地图产品未配置');
    return value;
  };
  const p=(req:Request)=>{
    const product=mapProduct(req.params.product);
    if(!products.includes(product))throw new Fault(404,'此地图产品未配置');
    return product;
  };
  const base='/api/admin/default-layers';
  const body=express.json({limit:MAX_DEFAULT_LAYER_BYTES+4096,strict:true});
  app.get(base,(_req,res)=>res.json({products}));
  // The catalog generation is database-wide, not per product: a full restore replaces every
  // product's releases at once. Rotate it after restoring an older snapshot so running
  // Runtimes stop treating the restored revisions as a rollback.
  app.post(base+'/epoch/rotate',(_req,res)=>res.json(store.rotateCatalogEpoch()));
  app.get(base+'/:product',(req,res)=>res.json(store.catalogState(p(req))));
  app.get(base+'/:product/history',(req,res)=>{
    const before=req.query.before;
    if(before!==undefined&&(typeof before!=='string'||!/^\d+$/.test(before)))throw new Fault(400,'无效的历史版本');
    res.json(store.catalogHistory(p(req),before===undefined?undefined:revisionOf(Number(before),1)));
  });
  app.get(base+'/:product/history/:revision',(req,res)=>{
    if(typeof req.params.revision!=='string'||!/^\d+$/.test(req.params.revision))throw new Fault(400,'无效的历史版本');
    const release=store.catalogRelease(p(req),revisionOf(Number(req.params.revision),1));
    if(!release)throw new Fault(404,'未找到此产品的历史版本');
    res.json(release);
  });
  app.put(base+'/:product/draft',body,(req,res)=>{
    const product=p(req);
    res.json(store.saveCatalog(product,revisionOf(req.body?.expectedRevision),treeOf(req.body?.tree,product)));
  });
  const small=express.json({limit:'2kb',strict:true});
  app.post(base+'/:product/publish',small,(req,res)=>res.json(store.publishCatalog(p(req),revisionOf(req.body?.expectedRevision))));
  app.post(base+'/:product/rollback',small,(req,res)=>res.json(store.publishCatalog(p(req),revisionOf(req.body?.expectedRevision),revisionOf(req.body?.revision,1))));
  app.get('/api/control/v1/default-layers/:product',(req,res)=>{
    const product=mapProduct(req.params.product);
    adapters.authorize(product,req.get('authorization'),404);
    // The generation travels in a header so the body stays exactly `{revision,tree}` for
    // already deployed Runtimes, which reject any other field count. A missing publication
    // (204) also reports it: that is catalog state, not an authority verdict. The 404 for an
    // unconfigured product and the 401/403 credential faults are raised above and carry none.
    const {epoch}=store.catalogEpoch();
    res.set(CATALOG_EPOCH_HEADER,epoch);
    const release=store.catalogRelease(product);
    if(!release){res.status(204).end();return;}
    res.json(release);
  });
}
