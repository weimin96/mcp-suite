// Offline, non-destructive staging of named works. No credentials or live
// sessions are copied. The operator owns the stopped source snapshot and the
// later deployment decision; this tool never opens a Docker volume or changes
// a control-plane registration.
import {createHash} from 'node:crypto';
import {constants,existsSync,lstatSync,realpathSync,readdirSync,mkdirSync,openSync,closeSync,readSync,writeFileSync,readFileSync,copyFileSync,chmodSync,unlinkSync} from 'node:fs';
import {join,resolve,dirname,isAbsolute,relative,sep} from 'node:path';
import {pathToFileURL} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {SessionStore} from '../products/openlayers-mcp/apps/runtime/src/session-store.ts';
import {parseSessionSnapshot} from '../products/openlayers-mcp/packages/map-core/src/session-snapshot.ts';
import {WorkStore} from '../products/cesium-mcp/packages/cesium-mcp-runtime/src/work-store.ts';
import {MemoryAssetStore} from '../products/cesium-mcp/packages/cesium-mcp-runtime/src/asset-store.ts';
import {ProjectRepository} from '../products/modra/apps/server/src/repository.ts';
import {NativeInstanceRepository} from '../products/modra/apps/server/src/native-instance-repository.ts';

type Product='modra'|'cesium'|'openlayers';
type Mapping={sourceSpaceId:string;targetKeyId:string};
type Config={product:Product;sourceControl:string;targetControl:string;sourceData:string;mappings:Mapping[]};
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const maxFiles=200_000,maxBytes=100*1024**3,maxVersions=100_000;
const fail=(message:string):never=>{throw Error(message)};
const hash=(v:string|Buffer)=>createHash('sha256').update(v).digest('hex');
function absolute(value:unknown){
 if(typeof value!=='string'||!isAbsolute(value))return fail('必须提供绝对路径');
 return resolve(value);
}
function object(value:unknown,keys:string[]){
 if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).sort().join(',')!==[...keys].sort().join(','))return fail('迁移配置字段不正确');
 return value as Record<string,unknown>;
}
function configOf(input:unknown):Config{
 const c=object(input,['product','sourceControl','targetControl','sourceData','mappings']);
 if(!['modra','cesium','openlayers'].includes(String(c.product))||!Array.isArray(c.mappings)||!c.mappings.length||c.mappings.length>1000)fail('产品或迁移映射不合法');
 const from=new Set<string>(),to=new Set<string>();
 const mappings=(c.mappings as unknown[]).map(v=>{
  const m=object(v,['sourceSpaceId','targetKeyId']);
  const {sourceSpaceId,targetKeyId}=m;
  if(typeof sourceSpaceId!=='string'||!uuid.test(sourceSpaceId)||typeof targetKeyId!=='string'||!uuid.test(targetKeyId)||from.has(sourceSpaceId)||to.has(targetKeyId))return fail('每个来源 Space 和目标 Key 必须显式一对一映射');
  from.add(sourceSpaceId);to.add(targetKeyId);
  return {sourceSpaceId,targetKeyId};
 });
 return {product:c.product as Product,sourceControl:absolute(c.sourceControl),targetControl:absolute(c.targetControl),sourceData:absolute(c.sourceData),mappings};
}
function regular(path:string,privateFile=false){
 const s=lstatSync(path);
 if(!s.isFile()||s.nlink!==1||s.isSymbolicLink()||(privateFile&&process.platform!=='win32'&&(s.mode&0o077)))fail('来源必须是独立常规文件，SQLite 快照必须为私有文件');
 return s;
}
function directory(path:string){
 const s=lstatSync(path);
 if(!s.isDirectory()||s.isSymbolicLink())fail('拒绝非目录或符号链接');
 return realpathSync(path);
}
function childDir(root:string,...parts:string[]){
 let p=root;
 for(const part of parts){p=join(p,part);if(!existsSync(p))return undefined;directory(p);}
 return p;
}
function json(path:string){
 if(regular(path).size>64*1024**2)fail('JSON 元数据超过迁移上限');
 return JSON.parse(readFileSync(path,'utf8'));
}
function fileHash(path:string){
 const before=regular(path),fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW),h=createHash('sha256');
 try{
  const chunk=Buffer.alloc(256*1024);let n=0;
  for(;;){const count=readSync(fd,chunk,0,chunk.length,null);if(!count)break;n+=count;h.update(chunk.subarray(0,count));}
  const after=regular(path);
  if(n!==before.size||before.ino!==after.ino||before.mtimeMs!==after.mtimeMs||before.ctimeMs!==after.ctimeMs)fail('来源文件在读取期间变化，请重新制作停机快照');
  return {sha256:h.digest('hex'),bytes:n};
 }finally{closeSync(fd);}
}
function sqlite(path:string,application:number,min:number,max:number){
 regular(path,true);
 for(const suffix of ['-wal','-shm','-journal'])if(existsSync(path+suffix))fail('必须使用独立 SQLite 快照，不能使用活动数据库');
 const db=new DatabaseSync(path,{readOnly:true});
 try{
  db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA busy_timeout=3000; BEGIN');
  const version=Number(db.prepare('PRAGMA user_version').get()?.user_version);
  if(db.prepare('PRAGMA application_id').get()?.application_id!==application||version<min||version>max)fail('数据库产品标识或版本不支持');
  if(db.prepare('PRAGMA quick_check').get()?.quick_check!=='ok'||db.prepare('PRAGMA foreign_key_check').get())fail('SQLite 快照完整性检查失败');
  return db;
 }catch(e){db.close();throw e;}
}
function metadata(c:Config){
 const old=sqlite(c.sourceControl,0x4d435053,5,17);
 let next:DatabaseSync|undefined;
 try{
  const target=next=sqlite(c.targetControl,0x4d435053,8,17);
  const pluginId=c.product+'.mcp';
  const registration=target.prepare("SELECT desired_state AS state,runtime_owner AS owner,runtime_revision AS revision,json_extract(manifest,'$.version') AS version,json_extract(manifest,'$.runtime.kind') AS kind,json_extract(manifest,'$.runtime.identity') AS identity FROM mcp_plugins WHERE id=?").get(pluginId);
  if(!registration||registration.state!=='disabled'||registration.kind!=='container'||registration.identity!=='scoped-v1')fail('目标必须为已登记、停用的 scoped-v1 原生插件');
  const spaces=old.prepare(`SELECT s.id AS spaceId,
   (SELECT count(*) FROM mcp_control_keys k WHERE k.space_id=s.id AND k.enabled=1 AND EXISTS(SELECT 1 FROM json_each(k.grants) WHERE value=?)) AS activeKeys,
   (SELECT count(*) FROM mcp_control_keys k WHERE k.space_id=s.id AND k.enabled=0 AND EXISTS(SELECT 1 FROM json_each(k.grants) WHERE value=?)) AS disabledKeys,
   (SELECT count(*) FROM mcp_share_links l WHERE l.space_id=s.id AND l.product=? AND l.status='active') AS activeShareRecords
   FROM mcp_control_spaces s ORDER BY s.id`).all(c.product,c.product,c.product);
  const mapped=c.mappings.map(m=>{
   const space=spaces.find(s=>s.spaceId===m.sourceSpaceId);
   if(!space||Number(space.activeKeys)<1)fail('来源 Space 不存在或没有启用的对应产品授权');
   if(!target.prepare('SELECT 1 FROM mcp_plugin_keys k JOIN mcp_plugin_key_grants g ON g.key_id=k.id WHERE k.id=? AND k.revoked_at IS NULL AND g.plugin_id=?').get(m.targetKeyId,pluginId))fail('目标 Key 不存在、已撤销或没有对应插件授权');
   return {...m,activeKeys:Number(space!.activeKeys),disabledKeys:Number(space!.disabledKeys),activeShareRecords:Number(space!.activeShareRecords)};
  });
  return {pluginId,registration,mappings:mapped,unmappedAuthorizedSpaces:spaces.filter(s=>Number(s.activeKeys)>0&&!c.mappings.some(m=>m.sourceSpaceId===s.spaceId)).map(s=>String(s.spaceId))};
 }finally{old.close();next?.close();}
}
function ids(root:string|undefined){
 if(!root)return [];
 return readdirSync(root,{withFileTypes:true}).filter(e=>uuid.test(e.name)).map(e=>{
  if(!e.isDirectory()||e.isSymbolicLink())fail('业务目录结构异常');
  return e.name;
 }).sort();
}
function inventory(c:Config){
 if(c.product==='openlayers'){
  const db=sqlite(c.sourceData,0x4f4c4d50,1,1);
  try{
   const count=(sql:string,...params:string[])=>Number(db.prepare(sql).get(...params)?.n??0);
   return {mappings:c.mappings.map(m=>({...m,works:count('SELECT count(*) AS n FROM ol_work WHERE space_id=?',m.sourceSpaceId),
    versions:count('SELECT count(*) AS n FROM ol_work_version v JOIN ol_work w ON w.work_id=v.work_id WHERE w.space_id=?',m.sourceSpaceId)})),
    excludedLiveSessions:count('SELECT count(*) AS n FROM ol_session')};
  }finally{db.close();}
 }
 const root=directory(c.sourceData);
 return {mappings:c.mappings.map(m=>{
  const path=c.product==='modra'?childDir(root,'spaces',m.sourceSpaceId,'projects'):childDir(root,'works','spaces',m.sourceSpaceId);
  return {...m,works:ids(path).length};
 }),excludedLiveSessions:c.product==='cesium'?'not migrated':undefined};
}
export function plan(input:unknown){
 const c=configOf(input);
 return {format:'native-plugin-migration-plan-v1',product:c.product,...metadata(c),inventory:inventory(c),
  scope:'Saved works and Modra project histories only. Live map sessions, analysis workflows, old API keys, anonymous shares and default-layer catalogs are excluded.'};
}
type FileEntry={path:string;bytes:number;sha256:string};
function collect(root:string,allowed:(p:string)=>boolean,limit={files:0,bytes:0},base=root,depth=0):FileEntry[]{
 if(depth>12)fail('业务目录嵌套超过上限');
 const out:FileEntry[]=[];
 for(const entry of readdirSync(root,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){
  const path=join(root,entry.name),rel=relative(base,path).split(sep).join('/');
  if(entry.isDirectory()&&!entry.isSymbolicLink()){directory(path);out.push(...collect(path,allowed,limit,base,depth+1));continue;}
  if(!allowed(rel))fail('发现未知业务文件格式，拒绝复制: '+rel);
  if(++limit.files>maxFiles||(limit.bytes+=regular(path).size)>maxBytes)fail('迁移数据超过文件数或字节数上限');
  out.push({path:rel,...fileHash(path)});
 }
 return out;
}
function copyTree(source:string,dest:string,allowed:(p:string)=>boolean,limit:{files:number;bytes:number}){
 const files=collect(source,allowed,limit);
 mkdirSync(dest,{recursive:true,mode:0o700});
 for(const entry of files){
  const from=join(source,entry.path),to=join(dest,entry.path);
  mkdirSync(dirname(to),{recursive:true,mode:0o700});
  regular(from);copyFileSync(from,to,constants.COPYFILE_EXCL);chmodSync(to,0o600);
  const actual=fileHash(to);
  if(actual.sha256!==entry.sha256||actual.bytes!==entry.bytes)fail('暂存文件摘要不匹配');
 }
 // Detect writes or new files during staging. This is not a substitute for
 // an operator-created stopped snapshot.
 if(JSON.stringify(collect(source,allowed))!==JSON.stringify(files))fail('来源业务快照在迁移期间变化');
}
const modraFile=(p:string)=>/^(?:project\.json|primary-format\.json|versions\/[1-9]\d*(?:\.meta|\.v2)?\.json|native-instances\/(?:current\.json|versions\/[1-9]\d*(?:\.meta)?\.json)|ifc\/[a-f0-9]{64}\.(?:ifc|json|meta\.json))$/.test(p);
const cesiumFile=(p:string)=>/^(?:work\.json|versions\/[1-9]\d*\/(?:snapshot\.json|version\.json|assets\/asset_[a-f0-9-]{36}\/(?:source\.bin|asset\.json|data\.geojson)))$/.test(p);
function revision(n:unknown){
 if(!Number.isSafeInteger(n)||Number(n)<1||Number(n)>maxVersions)fail('作品修订号不支持');
 return Number(n);
}
function stageModra(c:Config,data:string){
 const root=directory(c.sourceData),limit={files:0,bytes:0};let works=0,versions=0;
 for(const m of c.mappings){
  const source=childDir(root,'spaces',m.sourceSpaceId,'projects');
  const target=join(data,'spaces',m.targetKeyId,'projects');
  mkdirSync(target,{recursive:true,mode:0o700});
  const sourceIds=ids(source);
  for(const id of sourceIds)copyTree(join(source!,id),join(target,id),modraFile,limit);
  if(JSON.stringify(ids(source))!==JSON.stringify(sourceIds))fail('来源项目列表发生变化');
  const repo=new ProjectRepository(target),native=new NativeInstanceRepository(repo);
  const projects=repo.list();
  if(projects.length!==sourceIds.length)fail('Modra 项目头缺失');
  for(const p of projects){
   if(!uuid.test(p.id)||!sourceIds.includes(p.id))fail('Modra 项目 ID 不一致');
   const head=revision(p.revision);
   for(let v=1;v<=head;v++){
    const value=repo.getVersion(p.id,v);
    if(value.id!==p.id||value.revision!==v)fail('Modra 历史版本不一致');
    for(const ref of value.ifcReferences??[])repo.readIfcReferenceSource(p.id,ref.digest,ref.byteLength);
    if(++versions>maxVersions)fail('作品版本总数超过迁移上限');
   }
   const branch=native.readOptional(p.id);
   if(repo.primaryMode(p.id)==='v2'&&(!branch||branch.sourceRevision!==head))fail('Modra v2 权威分支不一致');
   if(branch)for(let v=1;v<=revision(branch.document.metadata.revision);v++){native.readVersion(p.id,v);if(++versions>maxVersions)fail('作品版本总数超过迁移上限');}
   works++;
  }
 }
 return {works,versions};
}
function stageCesium(c:Config,data:string){
 const root=directory(c.sourceData),limit={files:0,bytes:0};
 const store=new WorkStore({directory:join(data,'works'),assetStore:new MemoryAssetStore()});
 let works=0,versions=0;
 for(const m of c.mappings){
  const source=childDir(root,'works','spaces',m.sourceSpaceId);
  const sourceIds=ids(source);
  for(const id of sourceIds){
   const dest=join(data,'works','spaces',m.targetKeyId,id);
   copyTree(join(source!,id),dest,cesiumFile,limit);
   const meta=json(join(dest,'work.json'));
   if(meta.spaceId!==m.sourceSpaceId||meta.workId!==id||meta.product!=='cesium')fail('Cesium 作品归属不一致');
   const head=revision(meta.headRevision);
   const versionDirs=readdirSync(join(dest,'versions'),{withFileTypes:true});
   if(versionDirs.length!==head||versionDirs.some(e=>!e.isDirectory()||!(/^[1-9]\d*$/.test(e.name))||Number(e.name)>head))fail('Cesium 作品包含未提交或缺失的版本，须先核对来源快照');
   writeFileSync(join(dest,'work.json'),JSON.stringify({...meta,spaceId:m.targetKeyId}),{mode:0o600});
   for(let v=1;v<=head;v++){
    const versionPath=join(dest,'versions',String(v),'version.json'),value=json(versionPath);
    if(value.workId!==id||value.revision!==v||value.parentRevision!==(v===1?undefined:v-1)||value.snapshotRef!==`cesium-work/${m.sourceSpaceId}/${id}/v${v}`)fail('Cesium 版本引用不一致');
    writeFileSync(versionPath,JSON.stringify({...value,snapshotRef:`cesium-work/${m.targetKeyId}/${id}/v${v}`}),{mode:0o600});
    const detail=store.get(id,v,m.targetKeyId);
    for(const a of detail.snapshot.assets){
     if(!/^asset_[a-f0-9-]{36}$/.test(a.asset.assetId))fail('Cesium 资产 ID 无效');
     const dir=join(dest,'versions',String(v),'assets',a.asset.assetId);
     if(fileHash(join(dir,'source.bin')).sha256!==a.sourceSha256||a.geoJsonSha256&&fileHash(join(dir,'data.geojson')).sha256!==a.geoJsonSha256)fail('Cesium 作品资产摘要不匹配');
     if(!store.readAsset(detail,a.asset.assetId))fail('Cesium 作品资产不可读取');
    }
    if(++versions>maxVersions)fail('作品版本总数超过迁移上限');
   }
   works++;
  }
  if(JSON.stringify(ids(source))!==JSON.stringify(sourceIds))fail('来源作品列表发生变化');
 }
 return {works,versions};
}
function stageOpenLayers(c:Config,data:string){
 const file=join(data,'openlayers.sqlite');
 const sourceDigest=fileHash(c.sourceData);
 const source=sqlite(c.sourceData,0x4f4c4d50,1,1);
 // Construct the real product schema, then insert only selected immutable works.
 let db:DatabaseSync|undefined;
 let works=0,versions=0;
 try{
  const fresh=new SessionStore(file);fresh.close();
  db=new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE');
  const insertWork=db.prepare('INSERT INTO ol_work(work_id,title,space_id,source_sid,head_revision,created_at,updated_at) VALUES(?,?,?,?,?,?,?)');
  const insertVersion=db.prepare('INSERT INTO ol_work_version(work_id,revision,snapshot_json,digest,source,created_at,parent_revision) VALUES(?,?,?,?,?,?,?)');
  for(const m of c.mappings){
   for(const w of source.prepare('SELECT work_id,title,source_sid,head_revision,created_at,updated_at FROM ol_work WHERE space_id=? ORDER BY work_id').iterate(m.sourceSpaceId)){
    const id=String(w.work_id),head=revision(w.head_revision);
    if(!uuid.test(id))fail('OpenLayers 作品 ID 无效');
    insertWork.run(w.work_id,w.title,m.targetKeyId,w.source_sid,head,w.created_at,w.updated_at);
    let v=0;
    for(const row of source.prepare('SELECT revision,snapshot_json,digest,source,created_at,parent_revision FROM ol_work_version WHERE work_id=? ORDER BY revision').iterate(id)){
     v++;
     if(row.revision!==v||typeof row.snapshot_json!=='string'||hash(row.snapshot_json)!==row.digest||row.parent_revision!==(v===1?null:v-1))fail('OpenLayers 历史版本或摘要不一致');
     parseSessionSnapshot(JSON.parse(String(row.snapshot_json)));
     insertVersion.run(id,row.revision,row.snapshot_json,row.digest,row.source,row.created_at,row.parent_revision);
     if(++versions>maxVersions)fail('OpenLayers 作品版本超过迁移上限');
    }
    if(v!==head)fail('OpenLayers 作品头不一致');
    works++;
   }
  }
  db.exec('COMMIT');
  if(db.prepare('PRAGMA quick_check').get()?.quick_check!=='ok'||db.prepare('PRAGMA foreign_key_check').get())fail('暂存 SQLite 校验失败');
 }finally{db?.close();source.close();}
 if(JSON.stringify(fileHash(c.sourceData))!==JSON.stringify(sourceDigest))fail('来源 SQLite 快照发生变化');
 const verify=new SessionStore(file);
 try{
  for(const m of c.mappings)for(const w of verify.listWorks(m.targetKeyId))for(const v of w.versions)if(!verify.readWorkVersion(w.work.workId,v.revision,m.targetKeyId))fail('OpenLayers 暂存作品不可读取');
 }finally{verify.close();}
 return {works,versions};
}
function stagedFiles(data:string){return collect(data,p=>!p.endsWith('-wal')&&!p.endsWith('-shm')&&!p.endsWith('-journal'));}
export function stage(input:unknown,destination:string){
 const c=configOf(input),preflight=plan(c),registryFingerprints=[fileHash(c.sourceControl),fileHash(c.targetControl)],dest=absolute(destination),parent=directory(dirname(dest)),final=join(parent,resolve(dest).split(sep).at(-1)!);
 // A stage may not be inside any source tree; it must be a new private directory.
 const dataRoot=c.product==='openlayers'?realpathSync(c.sourceData):directory(c.sourceData);
 if(final===dataRoot||final.startsWith(dataRoot+sep))fail('暂存路径不能位于来源数据树中');
 mkdirSync(final,{mode:0o700});
 const marker=join(final,'INCOMPLETE');writeFileSync(marker,'Not ready for use\n',{mode:0o600,flag:'wx'});
 const data=join(final,'data');mkdirSync(data,{mode:0o700});
 const result=c.product==='modra'?stageModra(c,data):c.product==='cesium'?stageCesium(c,data):stageOpenLayers(c,data);
 const expected=preflight.inventory.mappings.reduce((sum,m)=>sum+m.works,0);
 if(result.works!==expected)fail('暂存作品数与预检不一致');
 if(JSON.stringify([fileHash(c.sourceControl),fileHash(c.targetControl)])!==JSON.stringify(registryFingerprints))fail('来源或目标注册表快照发生变化');
 if(JSON.stringify(metadata(c))!==JSON.stringify({pluginId:preflight.pluginId,registration:preflight.registration,mappings:preflight.mappings,unmappedAuthorizedSpaces:preflight.unmappedAuthorizedSpaces}))fail('注册表快照发生变化');
 const report={...preflight,format:'native-plugin-migration-stage-v1',registryFingerprints,result,files:stagedFiles(data)};
 writeFileSync(join(final,'migration-report.json'),JSON.stringify(report,null,2)+'\n',{mode:0o600,flag:'wx'});
 unlinkSync(marker);
 return {product:c.product,directory:final,...result,files:report.files.length};
}
export function verifyStage(path:string,freshConfig?:unknown){
 const dir=directory(absolute(path));
 if(existsSync(join(dir,'INCOMPLETE')))fail('暂存未完成');
 const report=json(join(dir,'migration-report.json'));
 if(report.format!=='native-plugin-migration-stage-v1'||!Array.isArray(report.files)||JSON.stringify(stagedFiles(childDir(dir,'data')??fail('暂存数据缺失')))!==JSON.stringify(report.files))fail('暂存文件或清单摘要不匹配');
 if(freshConfig!==undefined){
  const fresh=configOf(freshConfig),current=metadata(fresh);
  if(fresh.product!==report.product||JSON.stringify(current.registration)!==JSON.stringify(report.registration)||
     JSON.stringify(current.mappings.map(({sourceSpaceId,targetKeyId})=>({sourceSpaceId,targetKeyId})))!==JSON.stringify(report.mappings.map(({sourceSpaceId,targetKeyId}:Mapping)=>({sourceSpaceId,targetKeyId}))))fail('迁移映射或目标登记已变更，须重新预检暂存');
 }
 return {product:report.product,...report.result,files:report.files.length,registryRechecked:freshConfig!==undefined};
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
 try{
  const [command,path,dest,...extra]=process.argv.slice(2);
  if(extra.length||!path||!['plan','stage','verify'].includes(command)||command==='stage'&&!dest||command==='plan'&&dest)fail('用法：native-plugin-migration.mts plan <配置 JSON> | stage <配置 JSON> <新目录> | verify <暂存目录> [最新配置 JSON]');
  const result=command==='verify'?verifyStage(path,dest?json(absolute(dest)):undefined):command==='plan'?plan(json(absolute(path))):stage(json(absolute(path)),dest!);
  console.log(JSON.stringify(result,null,2));
 }catch(error){console.error(error instanceof Error?error.message:'迁移失败');process.exitCode=1;}
}
