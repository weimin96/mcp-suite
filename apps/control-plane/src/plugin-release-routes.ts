import {dataCompatibility} from './plugin-data-compatibility.js';
import express, {type Express, type Request} from 'express';
import {randomUUID} from 'node:crypto';
import {gunzipSync} from 'node:zlib';
import {isPluginId,validatePluginManifest,type PluginManifest} from '@mcp-suite/control-contracts/plugin-manifest';
import type {Store} from './db.js';
import {PluginRepository,nextPluginUpdate} from './plugins.js';
import type {DatabaseSync} from 'node:sqlite';
import {Fault} from './model.js';
import type {PluginRuntimeController} from './plugin-runtime.js';
import {canonical,verifyReleaseProof} from './plugin-trust.js';
import {catalogEntries,registryConfigured,registryVersion,readRegistryJson} from './plugin-registry.js';

import {stageOfflineBundle,readOfflineBundle} from './plugin-offline-bundle.js';
import {MAX_ENVELOPE,digest,unpackPluginArchive,parsePluginReleasePackage} from './plugin-release-package.js';
export {unpackPluginArchive,parsePluginReleasePackage} from './plugin-release-package.js';

function storePackage(db:DatabaseSync,pkg:ReturnType<typeof parsePluginReleasePackage>,install:boolean){
  const repo=new PluginRepository(db);
  const {id,version}=pkg.manifest;
  if(!db.prepare('SELECT 1 FROM mcp_plugins WHERE id=?').get(id)){
    if(!install)throw new Fault(404,'插件登记不存在');
    if(id.startsWith('product.')&&['product.modra','product.cesium','product.openlayers'].includes(id))throw new Fault(409,'内置产品须通过原产品迁移入口登记');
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
        if(!db.prepare('SELECT 1 FROM mcp_plugins WHERE id=?').get(id)&&['product.modra','product.cesium','product.openlayers'].includes(id))throw new Fault(409,'内置产品须通过原产品迁移入口登记');
      });
      const image=await controller.importOfflineBundle(slot,signal);
      if(image.imageId!==runtime.image)throw new Fault(503,'Runner 导入的镜像身份不一致');
      signal.throwIfAborted();
      const created=store.pluginAccessWrite(db=>storePackage(db,pkg,true));
      return {created,id,version,digest:pkg.digest,signer:pkg.signer,imageId:image.imageId,daemonImageId:image.daemonImageId,alreadyPresent:image.alreadyPresent};
    });
    res.status(result.created?201:200).json(result);
  });
  app.get(base+'/state',(req,res)=>{
    const id=plugin(req);
    const state=store.pluginAccessRead(db=>{
      const record=new PluginRepository(db).get(id);
      const release=db.prepare('SELECT current_version,previous_version,updated_at FROM mcp_plugin_release_state WHERE plugin_id=?').get(id);
      return {installedVersion:record.manifest.version,desiredState:record.desiredState,currentVersion:release?.current_version??null,previousVersion:release?.previous_version??null,updatedAt:release?.updated_at??null};
    });
    res.json(state);
  });
  app.get(base,(req,res)=>{
    const id=plugin(req);store.getPlugin(id);
    res.json(store.pluginAccessRead(db=>db.prepare('SELECT version,digest,signer,created_at AS createdAt FROM mcp_plugin_releases WHERE plugin_id=? ORDER BY created_at DESC').all(id)));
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
  // Signed manifests are revalidated at both preflight and the stopped switch boundary.
  function loadRelease(db:DatabaseSync,id:string,version:string){
    const item=db.prepare('SELECT manifest,package,digest,signer,signature,public_key AS publicKey FROM mcp_plugin_releases WHERE plugin_id=? AND version=?').get(id,version);
    if(!item)throw new Fault(404,'插件版本不存在');
    const pkg=Buffer.from(item.package as Uint8Array);
    if(digest(pkg)!==item.digest)throw new Fault(503,'已存储插件包摘要校验失败');
    let manifest:PluginManifest;
    try{manifest=validatePluginManifest(JSON.parse(unpackPluginArchive(pkg).get('package/plugin-manifest.json')!.toString('utf8')));}
    catch{throw new Fault(503,'已存储插件包清单无效');}
    if(manifest.id!==id||manifest.version!==version||canonical(manifest)!==canonical(JSON.parse(item.manifest as string)))throw new Fault(503,'插件包清单与已签名版本不一致');
    let trusted:unknown;
    try{trusted=JSON.parse(process.env.MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS??'[]');}
    catch{throw new Fault(503,'可信公钥配置无效');}
    if(!Array.isArray(trusted)||!trusted.some(k=>typeof k==='string'&&digest(Buffer.from(k,'base64'))===item.signer))throw new Fault(403,'插件签名者不再受信任');
    if(controller.requiresSigned&&(typeof item.signature!=='string'||typeof item.publicKey!=='string'))throw new Fault(403,'版本缺少签名证明，请重新导入签名包');
    if(typeof item.signature==='string'&&typeof item.publicKey==='string')verifyReleaseProof({manifest,digest:String(item.digest),signer:String(item.signer),signature:item.signature,publicKey:item.publicKey});
    return manifest;
  }
  function compatible(current:PluginManifest,manifest:PluginManifest){
    if(canonical(current.resources??{})!==canonical(manifest.resources??{})||current.runtime.kind!==manifest.runtime.kind)throw new Fault(409,'版本资源或运行时不兼容');
    if(['product.modra','product.cesium','product.openlayers'].includes(current.id)&&canonical(current.runtime)!==canonical(manifest.runtime))throw new Fault(409,'内置产品运行地址由部署方维护');
    if(current.runtime.kind==='container'&&manifest.runtime.kind==='container'&&current.runtime.identity!==manifest.runtime.identity)throw new Fault(409,'运行身份合同变更需要重新登记');
    if(canonical(current.permissions??{})!==canonical(manifest.permissions??{}))throw new Fault(409,'权限合同变更需要重新登记与授权');
    if(current.runtime.kind==='container'&&manifest.runtime.kind==='container'&&current.runtime.engine!==manifest.runtime.engine)throw new Fault(409,'运行引擎不兼容');
    const contract=(fields:PluginManifest['config'])=>(fields??[]).map(({label:_label,...f})=>f).sort((a,b)=>a.key.localeCompare(b.key));
    const before=contract(current.config),after=contract(manifest.config);
    if(canonical(before)===canonical(after))return new Map<string,string>();
    const forward=manifest.configMigration?.fromVersion===current.version?manifest.configMigration.rename:undefined;
    const backward=current.configMigration?.fromVersion===manifest.version?current.configMigration.rename:undefined;
    if(!forward&&!backward)throw new Fault(409,'配置结构不兼容，缺少签名的可逆迁移合同');
    const rename=new Map<string,string>(forward?Object.entries(forward):Object.entries(backward!).map(([from,to])=>[to,from]));
    const beforeKeys=new Set(before.map(f=>f.key));
    if([...rename.keys()].some(key=>!beforeKeys.has(key)))throw new Fault(409,'配置迁移来源键不存在');
    const transformed=before.map(f=>({...f,key:rename.get(f.key)??f.key})).sort((a,b)=>a.key.localeCompare(b.key));
    if(new Set(transformed.map(f=>f.key)).size!==transformed.length||canonical(transformed)!==canonical(after))throw new Fault(409,'配置迁移必须保持类型、默认值及约束，且可逆');
    return rename;
  }
  function verifyCurrent(db:DatabaseSync,current:PluginManifest){
    if(canonical(loadRelease(db,current.id,current.version))!==canonical(current))throw new Fault(409,'当前版本与签名包不一致，不能安全回滚');
  }
  function checkpointPossible(db:DatabaseSync,current:PluginManifest){
    if(current.runtime.kind!=='container'||!controller.upgradeCheckpointConfigured||(!current.resources?.storage&&!current.resources?.services?.length))return false;
    const owner=new PluginRepository(db).runtime(current.id).owner;
    return !db.prepare("SELECT 1 FROM mcp_plugin_resources WHERE runtime_owner=? AND mode='external'").get(owner);
  }
  function assertDataSwitch(db:DatabaseSync,current:PluginManifest,target:PluginManifest){
    const plan=dataCompatibility(current,target);
    if(plan.status==='unknown')throw new Fault(409,'数据结构版本合同不完整，须先建立可信基线');
    if(plan.status==='migration_required')throw new Fault(409,'数据结构不兼容，须使用插件专用迁移与恢复流程');
    if(plan.requiresCheckpoint&&!checkpointPossible(db,current))throw new Fault(409,'数据结构变更需要可备份的托管数据卷及恢复点配置；外部资源须使用专用迁移流程');
    return plan;
  }
  app.get(base+'/:version/data-plan',(req,res)=>{
    const id=plugin(req),version=param(req,'version');
    if(!registryVersion(version))throw new Fault(400,'版本无效');
    res.json(store.pluginAccessRead(db=>{
      const current=new PluginRepository(db).runtime(id).registration.manifest,target=loadRelease(db,id,version);
      verifyCurrent(db,current);
      const plan=dataCompatibility(current,target);
      return {...plan,currentVersion:current.version,targetVersion:target.version,automaticAllowed:(plan.status==='legacy'||plan.status==='compatible')&&(!plan.requiresCheckpoint||checkpointPossible(db,current))};
    }));
  });
  function activate(id:string,requested?:string,operationId?:string){
    const before=store.getPluginRuntime(id);
    const status=controller.get(id);
    if(before.registration.desiredState!=='disabled'||before.containerDaemon||!['stopped','not_managed'].includes(status.observedState))throw new Fault(409,'请先停用插件并等待停止后再切换版本');
    return store.pluginAccessWrite(db=>{
      const repo=new PluginRepository(db),fresh=repo.runtime(id);
      const operation=db.prepare("SELECT operation_id FROM mcp_plugin_upgrades WHERE plugin_id=? AND status='running'").get(id);
      if(operationId===undefined?Boolean(operation):operation?.operation_id!==operationId)throw new Fault(409,'插件升级操作已变更');
      if(fresh.owner!==before.owner||fresh.revision!==before.revision||fresh.containerDaemon||fresh.registration.desiredState!=='disabled')throw new Fault(409,'插件状态已变更');
      const current=fresh.registration.manifest;
      const state=db.prepare('SELECT current_version,previous_version FROM mcp_plugin_release_state WHERE plugin_id=?').get(id);
      const version=requested??state?.previous_version;
      if(typeof version!=='string')throw new Fault(409,'没有可回滚的插件版本');
      const manifest=loadRelease(db,id,version);
      const rename=compatible(current,manifest);
      const dataPlan=assertDataSwitch(db,current,manifest);
      if(dataPlan.requiresCheckpoint){
        const proof=db.prepare("SELECT checkpoint FROM mcp_plugin_upgrades WHERE plugin_id=? AND operation_id=? AND status='running'").get(id,operationId??'');
        if(!proof?.checkpoint)throw new Fault(409,'变更数据写入版本需要自动升级的冷备份恢复点');
      }
      if(current.version===version){if(canonical(current)!==canonical(manifest))throw new Fault(409,'当前版本内容不同');return {id,version,desiredState:'disabled'};}
      verifyCurrent(db,current);
      controller.config.migrateKeys(db,id,fresh.owner,rename);
      const now=nextPluginUpdate(fresh.registration.updatedAt);
      db.prepare('UPDATE mcp_plugins SET manifest=?,runtime_revision=runtime_revision+1,updated_at=? WHERE id=?').run(JSON.stringify(manifest),now,id);
      db.prepare('INSERT INTO mcp_plugin_release_state(plugin_id,current_version,previous_version,updated_at) VALUES(?,?,?,?) ON CONFLICT(plugin_id) DO UPDATE SET current_version=excluded.current_version,previous_version=excluded.previous_version,updated_at=excluded.updated_at').run(id,version,current.version,now);
      return {id,version,desiredState:'disabled'};
    });
  }
  app.post(base+'/activate',express.json({limit:'2kb',strict:true}),(req,res)=>{
    if(typeof req.body?.version!=='string')throw new Fault(400,'需要 version');
    res.json(activate(plugin(req),req.body.version));
  });
  app.post(base+'/:version/activate',(req,res)=>res.json(activate(plugin(req),param(req,'version'))));
  app.post(base+'/rollback',(req,res)=>res.json(activate(plugin(req))));
  app.get(base+'/upgrade', (req,res)=>{const id=plugin(req);store.getPlugin(id);res.json(store.pluginUpgrade(id));});
  app.post(base+'/upgrade',express.json({limit:'2kb',strict:true}),async(req,res)=>{
    const id=plugin(req),version=req.body?.version;
    if(!registryVersion(version)||req.body?.confirmBackwardCompatible!==true)throw new Fault(400,'需要目标版本与数据向后兼容确认');
    const operationId=randomUUID();
    const initial=controller.get(id);
    if(initial.desiredState!=='enabled'||initial.observedState!=='ready')throw new Fault(409,'自动升级要求当前插件正在健康运行');
    const from=store.pluginAccessWrite(db=>{
      const {owner,registration}=new PluginRepository(db).runtime(id);
      if(db.prepare("SELECT 1 FROM mcp_plugin_upgrades WHERE plugin_id=? AND status='running'").get(id))throw new Fault(409,'插件正在升级');
      if(registration.desiredState!=='enabled'||registration.manifest.version===version)throw new Fault(409,'目标版本或运行状态无效');
      verifyCurrent(db,registration.manifest);
      const target=loadRelease(db,id,version);
      compatible(registration.manifest,target);
      assertDataSwitch(db,registration.manifest,target);
      db.prepare(`INSERT INTO mcp_plugin_upgrades(plugin_id,operation_id,runtime_owner,from_version,to_version,status,phase,error,updated_at)
        VALUES(?,?,?,?,?,'running','stopping',NULL,?) ON CONFLICT(plugin_id) DO UPDATE SET operation_id=excluded.operation_id,runtime_owner=excluded.runtime_owner,from_version=excluded.from_version,to_version=excluded.to_version,status='running',phase='stopping',error=NULL,checkpoint=NULL,updated_at=excluded.updated_at`)
        .run(id,operationId,owner,registration.manifest.version,version,new Date().toISOString());
      return registration.manifest.version;
    });
    const phase=(value:string,status='running',error:string|null=null)=>store.pluginAccessWrite(db=>{
      const result=db.prepare("UPDATE mcp_plugin_upgrades SET phase=?,status=?,error=?,updated_at=? WHERE plugin_id=? AND operation_id=? AND status='running'").run(value,status,error,new Date().toISOString(),id,operationId);
      if(result.changes!==1)throw new Fault(409,'插件升级操作已变更');
    });
    const stop=async()=>{
      controller.setDesiredState(id,'disabled',operationId);
      await controller.waitForState(id,'stopped');
    };
    const start=async()=>{
      controller.setDesiredState(id,'enabled',operationId);
      await controller.waitForState(id,'ready');
    };
    const reason=(e:unknown)=>e instanceof Fault?e.message:'插件升级操作失败';
    try{
      await stop();
      const checkpoint=await controller.checkpointUpgrade(id,operationId);
      if(checkpoint?.directory)store.pluginAccessWrite(db=>{
        if(db.prepare("UPDATE mcp_plugin_upgrades SET checkpoint=? WHERE plugin_id=? AND operation_id=? AND status='running'").run(checkpoint.directory,id,operationId).changes!==1)throw new Fault(409,'升级操作已变更');
        db.prepare("INSERT INTO mcp_plugin_events(plugin_id,event,detail) VALUES(?,?,?)").run(id,'upgrade_checkpoint',operationId);
      });
      phase('switching');
      activate(id,version,operationId);
      phase('starting');
      await start();
      phase('completed','succeeded');
      res.json(store.pluginUpgrade(id));
    }catch(error){
      const failure=reason(error);
      try{
        phase('rolling_back','running',failure);
        await stop();
        if(store.getPlugin(id).manifest.version!==from)activate(id,from,operationId);
        await start();
        phase('completed','rolled_back',failure);
      }catch(rollbackError){
        // Do not route an unverified target after compensation fails.
        controller.setDesiredState(id,'disabled',operationId);
        phase('completed','failed',failure+'；回滚失败：'+reason(rollbackError));
      }
      res.status(503).json(store.pluginUpgrade(id));
    }
  });
}
