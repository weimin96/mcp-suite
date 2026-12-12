import {isLegacyPlugin} from './compat/legacy-products.js';
import {pluginPrecondition} from './plugin-preconditions.js';
import {UpgradeService} from './plugin-upgrade-service.js';
import {currentUpgrade} from './plugin-upgrade-operation.js';
import express, {type Express, type Request} from 'express';
import {gunzipSync} from 'node:zlib';
import {isPluginId} from '@mcp-suite/control-contracts/plugin-manifest';
import type {Store} from './db.js';
import {PluginRepository} from './plugins.js';
import type {DatabaseSync} from 'node:sqlite';
import {Fault} from './model.js';
import type {PluginRuntimeController} from './plugin-runtime.js';
import {canonical} from './plugin-trust.js';
import {catalogEntries,registryConfigured,registryVersion,readRegistryJson} from './plugin-registry.js';

import {stageOfflineBundle,readOfflineBundle} from './plugin-offline-bundle.js';
import {MAX_ENVELOPE,digest,parsePluginReleasePackage} from './plugin-release-package.js';
export {unpackPluginArchive,parsePluginReleasePackage} from './plugin-release-package.js';

function storePackage(db:DatabaseSync,pkg:ReturnType<typeof parsePluginReleasePackage>,install:boolean){
  const repo=new PluginRepository(db);
  const {id,version}=pkg.manifest;
  if(!db.prepare('SELECT 1 FROM mcp_plugins WHERE id=?').get(id)){
    if(!install)throw new Fault(404,'插件登记不存在');
    if(isLegacyPlugin(id))throw new Fault(409,'内置产品须通过原产品迁移入口登记');
    repo.register(pkg.manifest);
  }
  const existing=db.prepare('SELECT digest,signer FROM mcp_plugin_releases WHERE plugin_id=? AND version=?').get(id,version);
  if(existing){
    if(existing.digest!==pkg.digest||existing.signer!==pkg.signer)throw new Fault(409,'该版本已存在且内容或签名者不同');
    // A historical verified import did not retain its signature. Only a
    // verified reimport of the exact same bytes and signer can repair proof.
    db.prepare('UPDATE mcp_plugin_releases SET signature=?,public_key=? WHERE plugin_id=? AND version=?').run(pkg.signature,pkg.publicKey,id,version);
    return false;
  }
  const now=new Date().toISOString();
  db.prepare('INSERT INTO mcp_plugin_releases(plugin_id,version,manifest,digest,signer,package,created_at,signature,public_key) VALUES(?,?,?,?,?,?,?,?,?)').run(id,version,JSON.stringify(pkg.manifest),pkg.digest,pkg.signer,pkg.archive,now,pkg.signature,pkg.publicKey);
  const current=repo.get(id).manifest;
  if(canonical(current)===canonical(pkg.manifest)){
    db.prepare('INSERT INTO mcp_plugin_release_state(plugin_id,current_version,previous_version,updated_at) VALUES(?,?,NULL,?) ON CONFLICT(plugin_id) DO NOTHING').run(id,version,now);
  }
  return true;
}

export function mountPluginReleases(app:Express,store:Store,controller:PluginRuntimeController){
  const base='/api/admin/plugins/:pluginId/releases';
  const upgrades=new UpgradeService(store,controller);
  const application=app.locals.pluginApplicationGateway;
  if(application)controller.bindApplicationOrigin(id=>application.publicOrigin(id));
  const parser=express.json({limit:MAX_ENVELOPE,strict:true});
  const param=(req:Request,key:string)=>{const value=req.params[key];if(typeof value!=='string')throw new Fault(400,'无效的插件版本');return value;};
  const plugin=(req:Request)=>{const id=param(req,'pluginId');if(!isPluginId(id))throw new Fault(400,'无效的插件 ID');return id;};
  const importPackage=(payload:unknown,id?:string,version?:string,install=false)=>{
    const pkg=parsePluginReleasePackage(payload);
    if((id&&pkg.manifest.id!==id)||(version&&pkg.manifest.version!==version))throw new Fault(409,'插件包身份与目标不一致');
    const created=store.pluginAccessWrite(db=>storePackage(db,pkg,install));
    return {created,id:pkg.manifest.id,version:pkg.manifest.version,digest:pkg.digest,signer:pkg.signer};
  };
  app.post('/api/admin/plugin-packages',parser,(req,res)=>{
    const result=importPackage(req.body?.package,undefined,undefined,true);
    res.status(result.created?201:200).json(result);
  });
  app.post('/api/admin/plugin-packages/archive',express.raw({type:'application/vnd.mcp-suite.plugin+gzip',limit:MAX_ENVELOPE,inflate:false}),(req,res)=>{
    if(!Buffer.isBuffer(req.body)||!req.body.length)throw new Fault(400,'需要 .mcpplug 签名压缩包');
    let payload:unknown;
    try{payload=JSON.parse(gunzipSync(req.body,{maxOutputLength:MAX_ENVELOPE}).toString('utf8'));}
    catch{throw new Fault(400,'签名压缩包格式无效或超过大小限制');}
    const result=importPackage(payload,undefined,undefined,true);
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
      const {id,version}=pkg.manifest;
      // Preflight without modifying registry state. Recheck under transaction after load.
      store.pluginAccessRead(db=>{
        const old=db.prepare('SELECT digest,signer FROM mcp_plugin_releases WHERE plugin_id=? AND version=?').get(id,version);
        if(old&&(old.digest!==pkg.digest||old.signer!==pkg.signer))throw new Fault(409,'该版本已存在且内容或签名者不同');
        if(!db.prepare('SELECT 1 FROM mcp_plugins WHERE id=?').get(id)&&isLegacyPlugin(id))throw new Fault(409,'内置产品须通过原产品迁移入口登记');
      });
      const image=await controller.importOfflineBundle(slot,signal);
      if(image.imageId!==runtime.image)throw new Fault(503,'Runner 导入的镜像身份不一致');
      signal.throwIfAborted();
      const created=store.pluginAccessWrite(db=>storePackage(db,pkg,true));
      return {created,id,version,digest:pkg.digest,signer:pkg.signer,imageId:image.imageId,daemonImageId:image.daemonImageId,alreadyPresent:image.alreadyPresent};
    });
    res.status(result.created?201:200).json(result);
  });
  const versions=(db:DatabaseSync,id:string)=>db.prepare(
    'SELECT version,digest,signer,created_at AS createdAt FROM mcp_plugin_releases WHERE plugin_id=? ORDER BY created_at DESC'
  ).all(id);
  const releaseState=(db:DatabaseSync,id:string)=>{
    const record=new PluginRepository(db).get(id);
    const release=db.prepare('SELECT current_version,previous_version,updated_at FROM mcp_plugin_release_state WHERE plugin_id=?').get(id);
    return {owner:record.owner,configRevision:record.configRevision,installedVersion:record.manifest.version,
      desiredState:record.desiredState,currentVersion:release?.current_version??null,
      previousVersion:release?.previous_version??null,updatedAt:release?.updated_at??null};
  };
  app.get(base+'/overview',(req,res)=>{
    const id=plugin(req);
    res.json(store.pluginAccessRead(db=>({...releaseState(db,id),releases:versions(db,id),operation:currentUpgrade(db,id)})));
  });
  app.get(base+'/state',(req,res)=>res.json(store.pluginAccessRead(db=>releaseState(db,plugin(req)))));
  app.get(base,(req,res)=>{
    const id=plugin(req);
    res.json(store.pluginAccessRead(db=>{new PluginRepository(db).get(id);return versions(db,id);}));
  });
  app.post(base,parser,(req,res)=>{
    const result=importPackage(req.body,plugin(req));res.status(result.created?201:200).json(result);
  });
  const fetchPackage=async(id:string,version:string,expectedDigest?:string)=>{
    const payload=await readRegistryJson(encodeURIComponent(id)+'/'+encodeURIComponent(version),MAX_ENVELOPE);
    const pkg=parsePluginReleasePackage(payload);
    if(pkg.manifest.id!==id||pkg.manifest.version!==version||expectedDigest&&pkg.digest!==expectedDigest)throw new Fault(409,'签名包与目录条目不匹配');
    const created=store.pluginAccessWrite(db=>storePackage(db,pkg,true));
    return {created,id,version,digest:pkg.digest,signer:pkg.signer};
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
  app.get(base+'/:version/package',(req,res)=>{
    const id=plugin(req),version=param(req,'version');
    const row=store.pluginAccessRead(db=>db.prepare('SELECT package,digest FROM mcp_plugin_releases WHERE plugin_id=? AND version=?').get(id,version));
    if(!row)throw new Fault(404,'插件版本不存在');
    const data=Buffer.from(row.package as Uint8Array);if(digest(data)!==row.digest)throw new Fault(503,'已存储插件包摘要校验失败');
    res.type('application/gzip').send(data);
  });
  const versionOf=(req:Request)=>{
    const version=param(req,'version');
    if(!registryVersion(version))throw new Fault(400,'版本无效');
    return version;
  };
  app.get([base+'/:version/data-plan',base+'/:version/upgrade-plan'],(req,res)=>{
    res.json(upgrades.preview(plugin(req),versionOf(req)));
  });
  app.post(base+'/:version/shadow',async(req,res)=>{
    res.json(await upgrades.shadow(plugin(req),versionOf(req),pluginPrecondition(req)));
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
