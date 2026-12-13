import {ReleaseCatalog} from './releases/catalog.js';
import {shadowWithSamples} from './releases/shadow-regression.js';
import {pluginPrecondition} from './plugin-preconditions.js';
import {UpgradeService} from './plugin-upgrade-service.js';
import express, {type Express, type Request} from 'express';
import {gunzipSync} from 'node:zlib';
import {isPluginId} from '@mcp-suite/control-contracts/plugin-manifest';
import type {Store} from './db.js';
import {Fault} from './model.js';
import type {PluginRuntimeController} from './plugin-runtime.js';
import {catalogEntries,registryConfigured,registryVersion,readRegistryJson} from './plugin-registry.js';

import {stageOfflineBundle,readOfflineBundle} from './plugin-offline-bundle.js';
import {MAX_ENVELOPE,parsePluginReleasePackage} from './plugin-release-package.js';
export {unpackPluginArchive,parsePluginReleasePackage} from './plugin-release-package.js';

export function mountPluginReleases(app:Express,store:Store,controller:PluginRuntimeController){
  const base='/api/admin/plugins/:pluginId/releases';
  const releases=new ReleaseCatalog(store);
  const upgrades=new UpgradeService(store,controller);
  const application=app.locals.pluginApplicationGateway;
  if(application)controller.bindApplicationOrigin(id=>application.publicOrigin(id));
  const parser=express.json({limit:MAX_ENVELOPE,strict:true});
  const param=(req:Request,key:string)=>{const value=req.params[key];if(typeof value!=='string')throw new Fault(400,'无效的插件版本');return value;};
  const plugin=(req:Request)=>{const id=param(req,'pluginId');if(!isPluginId(id))throw new Fault(400,'无效的插件 ID');return id;};
  const importPackage=(payload:unknown,id?:string)=>{
    const pkg=parsePluginReleasePackage(payload);
    if(id&&pkg.manifest.id!==id)throw new Fault(409,'插件包身份与目标不一致');
    return releases.save(pkg,!id);
  };
  app.post('/api/admin/plugin-packages',parser,(req,res)=>{
    const result=importPackage(req.body?.package);
    res.status(result.created?201:200).json(result);
  });
  app.post('/api/admin/plugin-packages/archive',express.raw({type:'application/vnd.mcp-suite.plugin+gzip',limit:MAX_ENVELOPE,inflate:false}),(req,res)=>{
    if(!Buffer.isBuffer(req.body)||!req.body.length)throw new Fault(400,'需要 .mcpplug 签名压缩包');
    let payload:unknown;
    try{payload=JSON.parse(gunzipSync(req.body,{maxOutputLength:MAX_ENVELOPE}).toString('utf8'));}
    catch{throw new Fault(400,'签名压缩包格式无效或超过大小限制');}
    const result=importPackage(payload);
    res.status(result.created?201:200).json(result);
  });
  app.post('/api/admin/plugin-packages/offline',async(req,res)=>{
    if(req.get('content-type')!=='application/vnd.mcp-suite.offline')throw new Fault(415,'需要离线 .mcpoffline 插件包');
    if(!controller.offlineImportConfigured)throw new Fault(503,'未配置独立 Runner 离线导入');
    const cancel=new AbortController();
    res.once('close',()=>{if(!res.writableFinished)cancel.abort();});
    const signal=AbortSignal.any([cancel.signal,AbortSignal.timeout(30*60_000)]);
    const result=await stageOfflineBundle(req,process.env.MCP_CONTROL_OFFLINE_BUNDLE_DIR,signal,async(slot,file)=>{
      const {pkg,runtime}=await readOfflineBundle(file);
      // Preflight without modifying registry state. Recheck under transaction after load.
      const registration=releases.preflight(pkg);
      const image=await controller.importOfflineBundle(slot,signal);
      if(image.imageId!==runtime.image)throw new Fault(503,'Runner 导入的镜像身份不一致');
      signal.throwIfAborted();
      return {...releases.save(pkg,true,registration),imageId:image.imageId,daemonImageId:image.daemonImageId,alreadyPresent:image.alreadyPresent};
    });
    res.status(result.created?201:200).json(result);
  });
  app.get(base+'/overview',(req,res)=>res.json(releases.overview(plugin(req))));
  app.get(base+'/state',(req,res)=>res.json(releases.state(plugin(req))));
  app.get(base,(req,res)=>res.json(releases.versions(plugin(req))));
  app.post(base,parser,(req,res)=>{
    const result=importPackage(req.body,plugin(req));res.status(result.created?201:200).json(result);
  });
  const fetchPackage=async(id:string,version:string,expectedDigest?:string)=>{
    const registration=releases.registration(id);
    const payload=await readRegistryJson(encodeURIComponent(id)+'/'+encodeURIComponent(version),MAX_ENVELOPE);
    const pkg=parsePluginReleasePackage(payload);
    if(pkg.manifest.id!==id||pkg.manifest.version!==version||expectedDigest&&pkg.digest!==expectedDigest)throw new Fault(409,'签名包与目录条目不匹配');
    return releases.save(pkg,true,registration);
  };
  app.get('/api/admin/plugin-catalog',async(_req,res)=>{
    if(!registryConfigured()){res.json({configured:false,entries:[]});return;}
    const entries=catalogEntries(await readRegistryJson('index.json',1024*1024));
    const installed=new Map(store.listPlugins().map(r=>[r.manifest.id,r.manifest.version]));
    res.json({configured:true,entries:entries.map(entry=>({...entry,installedVersion:installed.get(entry.id)??null}))});
  });
  app.post('/api/admin/plugin-catalog/install',express.json({limit:'2kb',strict:true}),async(req,res)=>{
    const {id,version,digest:expected}=req.body??{};
    if(!isPluginId(id)||!registryVersion(version)||typeof expected!=='string'||!(/^[a-f0-9]{64}$/.test(expected)))throw new Fault(400,'插件目录请求无效');
    const result=await fetchPackage(id,version,expected);
    res.status(result.created?201:200).json(result);
  });
  app.post(base+'/:version/fetch',async(req,res)=>{
    const id=plugin(req),version=param(req,'version');
    if(!registryVersion(version))throw new Fault(400,'版本无效');
    const result=await fetchPackage(id,version);
    res.status(result.created?201:200).json(result);
  });
  const versionOf=(req:Request)=>{
    const version=param(req,'version');
    if(!registryVersion(version))throw new Fault(400,'版本无效');
    return version;
  };
  app.get(base+'/:version/package',(req,res)=>res.type('application/gzip').send(releases.archive(plugin(req),versionOf(req))));
  app.get([base+'/:version/data-plan',base+'/:version/upgrade-plan'],(req,res)=>{
    res.json(upgrades.preview(plugin(req),versionOf(req)));
  });
  app.post(base+'/:version/shadow',express.json({limit:'32kb',strict:true}),async(req,res)=>{
    if(req.body===undefined&&(req.get('transfer-encoding')||Number(req.get('content-length'))>0))
      throw new Fault(415,'样本回归需要 JSON');
    res.json(await shadowWithSamples(releases,upgrades,plugin(req),versionOf(req),pluginPrecondition(req),req.body));
  });
  app.post(base+'/activate',express.json({limit:'2kb',strict:true}),(req,res)=>{
    if(!registryVersion(req.body?.version))throw new Fault(400,'需要 version');
    res.json(upgrades.activate(plugin(req),req.body.version,pluginPrecondition(req)));
  });
  app.post(base+'/:version/activate',(req,res)=>res.json(upgrades.activate(plugin(req),versionOf(req),pluginPrecondition(req))));
  app.post(base+'/rollback',(req,res)=>res.json(upgrades.activate(plugin(req),undefined,pluginPrecondition(req))));
  app.get(base+'/upgrade',(req,res)=>res.json(upgrades.status(plugin(req))));
  app.post(base+'/upgrade',express.json({limit:'2kb',strict:true}),async(req,res)=>{
    const version=req.body?.version;
    if(!registryVersion(version)||req.body?.confirmBackwardCompatible!==true)throw new Fault(400,'需要目标版本与数据向后兼容确认');
    const outcome=await upgrades.upgrade(plugin(req),version,pluginPrecondition(req));
    res.status(outcome.statusCode).json(outcome.result);
  });
}
