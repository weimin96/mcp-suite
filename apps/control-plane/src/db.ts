import {constants,closeSync,fstatSync,mkdirSync,openSync,realpathSync} from 'node:fs';
import {dirname,isAbsolute} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import type {ControlProduct,DefaultLayerTree,MapProduct,RuntimeHeartbeat} from '@mcp-suite/control-contracts';
import type {PluginDesiredState,PluginManifest} from '@mcp-suite/control-contracts/plugin-manifest';
import type {ShareCreateRequest,ShareProduct,ShareUpdateRequest} from '@mcp-suite/share-contracts';
import {CatalogRepository} from './default-layers.js';
import {Fault,type Key} from './model.js';
import {PluginRepository,type PluginRuntimeRecord} from './plugins.js';
import {pinRunnerTopology,readRunnerTopology,runnerRegistryIdentity,type RunnerTopology} from './plugin-runtime-topology.js';
import {runtimeVolumes} from './plugin-runtime-volumes.js';
import {ReleaseRepository} from './releases/repository.js';
import {PluginRuntimeRepository,type ObservationPhase} from './plugin-runtime-repository.js';
import {UpgradeOperation,upgradeStatus} from './plugin-upgrade-operation.js';
import {RegistryRepository} from './registry.js';
import {RuntimeObservationRepository} from './runtime-observations.js';
import {ShareRepository} from './shares.js';
import {CONTROL_APPLICATION_ID as APP_ID,migrateControlSchema,supportedControlSchema} from './control-schema.js';
import type {PluginPrecondition} from './plugin-preconditions.js';
import type {ListWindow} from './list-window.js';

type TransactionResult<T>=T extends PromiseLike<unknown>?never:T;

export function sqlitePath(env:NodeJS.ProcessEnv):string {
  if(env.MCP_CONTROL_DATABASE_URL)
    throw new Error('请用旧版本导出注册表，移除旧数据库 URL，设置 MCP_CONTROL_SQLITE_PATH 并导入快照');
  if(!env.MCP_CONTROL_SQLITE_PATH)throw new Error('未配置绝对文件路径 MCP_CONTROL_SQLITE_PATH');
  return env.MCP_CONTROL_SQLITE_PATH;
}
export function ensurePrivateDatabase(path:string,mustExist=false){
  const flags=constants.O_RDWR|constants.O_NOFOLLOW|(mustExist?0:constants.O_CREAT);
  const fd=openSync(path,flags,0o600);
  try{
    const stat=fstatSync(fd);
    if(!stat.isFile()||(process.platform!=='win32'&&(stat.mode&0o077)!==0))throw new Error('控制面存储须为仅所有者可读写的常规文件');
  }finally{closeSync(fd);}
}
export class Store {
  private conn?:DatabaseSync;
  constructor(private readonly path:string,private readonly options:{mustExist?:boolean}={}){
    if(!isAbsolute(path))throw new Error('MCP_CONTROL_SQLITE_PATH 必须是 SQLite 数据库文件的绝对路径');
  }
  private get db(){if(!this.conn)throw new Error('控制面数据库未打开');return this.conn;}
  async init(){
    if(this.conn)return;
    if(!this.options.mustExist)mkdirSync(dirname(this.path),{recursive:true,mode:0o700});
    // Precreate privately before SQLite creates journals, including on permissive user umasks.
    ensurePrivateDatabase(this.path, this.options.mustExist);
    const db=new DatabaseSync(this.path);
    this.conn=db;
    try{
      db.exec('PRAGMA busy_timeout=1000; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON');
      this.tx(()=>{
        const owner=db.prepare('PRAGMA application_id').get()?.application_id;
        const version=db.prepare('PRAGMA user_version').get()?.user_version;
        if(owner===APP_ID && supportedControlSchema(version)) {
          this.checkState();
        }else{
          if(this.options.mustExist||owner!==0||version!==0||db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get())
            throw new Error('不支持的控制面存储或版本');
          db.exec('PRAGMA application_id='+APP_ID);
        }
        migrateControlSchema(db,version);
      },'bootstrap');
      if(db.prepare('PRAGMA journal_mode=WAL').get()?.journal_mode!=='wal')throw new Error('SQLite WAL 不可用；请使用本机持久化磁盘');
      db.exec('PRAGMA query_only=ON');
    }catch(e){db.close();this.conn=undefined;throw e;}
  }
  async close(){this.conn?.close();this.conn=undefined;}
  private checkState(){
    const row=this.db.prepare('SELECT writes_frozen AS frozen FROM mcp_control_state WHERE singleton=1').get();
    if(!row||(row.frozen!==0&&row.frozen!==1))throw new Error('控制面存储元数据无效');
    return row.frozen;
  }
  async ready(){this.checkState();}
  // No await in this scope. BEGIN IMMEDIATE serializes mutations with the CLI and other connections.
  private tx<T>(fn:()=>T,mode:'read'|'write'|'bootstrap'='write'):T {
    const db=this.db;
    if(db.isTransaction)throw new Error('控制面不允许嵌套事务');
    // BEGIN is deferred, not read-only. Restrict the connection between
    // writes too: a prepared statement retained after a read must not be
    // able to bypass the freeze. This is a programming guard, not a sandbox.
    try{
      if(mode==='write')db.exec('PRAGMA query_only=OFF');
      db.exec(mode==='read'?'BEGIN':'BEGIN IMMEDIATE');
      const result=fn();
      db.exec('COMMIT');
      return result;
    }catch(e){
      if(db.isTransaction)try{db.exec('ROLLBACK');}catch{
        // Never reuse a connection in uncertain transaction state.
        this.conn=undefined;db.close();
      }
      throw e;
    }finally{
      if(mode==='write'&&this.conn===db)db.exec('PRAGMA query_only=ON');
    }
  }
  private write<T>(fn:()=>T){return this.tx(()=>{if(this.checkState()!==0)throw new Fault(409,'管理写入已冻结');return fn();});}
  private get catalogs(){return new CatalogRepository(this.db);}
  catalogState(product:MapProduct){return this.tx(()=>this.catalogs.state(product),'read');}
  catalogHistory(product:MapProduct,before?:number){return this.catalogs.history(product,before);}
  catalogRelease(product:MapProduct,revision?:number){return this.catalogs.release(product,revision);}
  catalogEpoch(){return this.tx(()=>this.catalogs.epoch(),'read');}
  // Rotating the catalog generation is a management write, so it obeys the same freeze as edits.
  rotateCatalogEpoch(){return this.write(()=>this.catalogs.rotateEpoch());}
  saveCatalog(product:MapProduct,expected:number,tree:DefaultLayerTree){return this.write(()=>this.catalogs.save(product,expected,tree));}
  publishCatalog(product:MapProduct,expected:number,restore?:number){return this.write(()=>this.catalogs.publish(product,expected,restore));}
  private get registry(){return new RegistryRepository(this.db);}
  async list(page?:ListWindow){return this.registry.list(page);}
  async listSpaces(page?:ListWindow){return this.registry.listSpaces(page);}
  async createSpace(name:string){return this.write(()=>this.registry.createSpace(name));}
  async create(name:string,grants:ControlProduct[],spaceId?:string){return this.write(()=>this.registry.create(name,grants,spaceId));}
  async rotate(id:string){return this.write(()=>this.registry.rotate(id));}
  async updateGrants(id:string,grants:ControlProduct[]){return this.write(()=>this.registry.updateGrants(id,grants));}
  async disable(id:string){return this.write(()=>this.registry.disable(id));}
  async authorize(product:ControlProduct,raw:unknown){return this.registry.authorize(product,raw);}
  async active(product:ControlProduct,id:string,spaceId:string){return this.registry.active(product,id,spaceId);}
  async migrate(keys:Key[]){this.write(()=>this.registry.import(keys));}
  async freezeAndExport(){
    return this.tx(()=>{
      this.checkState();
      if(UpgradeOperation.anyRunning(this.db))throw new Fault(409,'插件正在升级，暂不能冻结管理写入');
      this.db.exec('UPDATE mcp_control_state SET writes_frozen=1 WHERE singleton=1');
      return {version:2,keys:this.registry.rows()};
    });
  }
  async thaw(){this.tx(()=>{this.checkState();this.db.exec('UPDATE mcp_control_state SET writes_frozen=0 WHERE singleton=1');});}

  private get plugins(){return new PluginRepository(this.db);}
  acquirePluginRuntime(){
    // A separate SQLite lock keeps the catalog usable while Docker or HTTP awaits.
    // SQLite releases the exclusive lock on process exit, including an abrupt exit.
    const path=realpathSync(this.path)+'.plugin-runtime-lock';
    ensurePrivateDatabase(path);
    const lock=new DatabaseSync(path);
    try{lock.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE');}
    catch{lock.close();throw new Error('此控制面数据库已由其他插件运行控制器管理');}
    return ()=>lock.close();
  }
  pluginAccessRead<T>(fn:(db:DatabaseSync)=>TransactionResult<T>):T{return this.tx(()=>fn(this.db),'read');}
  pluginAccessWrite<T>(fn:(db:DatabaseSync)=>TransactionResult<T>):T{return this.write(()=>fn(this.db));}
  runnerTopology(){return this.pluginAccessRead(readRunnerTopology);}
  runnerRegistryIdentity(){return runnerRegistryIdentity(this.path);}
  bindRunnerTopology(expected?:RunnerTopology){
    // Called after the controller owns the exclusive lifecycle lease. A
    // pre-existing registration is also checked on ordinary/single startup.
    if(expected&&!this.runnerTopology())this.write(()=>pinRunnerTopology(this.db,expected));
    else this.pluginAccessRead(db=>pinRunnerTopology(db,expected));
  }
  pluginUpgrade(id:string){return this.pluginAccessRead(db=>upgradeStatus(db,id));}
  assertNoPluginUpgrade(id:string){
    if(this.pluginUpgrade(id)?.status==='running')throw new Fault(409,'插件正在升级');
  }
  interruptPluginUpgrades(){
    // Called under the exclusive runtime lock, before any enabled plugin is started.
    if(this.pluginAccessRead(UpgradeOperation.anyRunning))this.pluginAccessWrite(UpgradeOperation.interrupt);
  }
  notePluginContainer(id:string,owner:string,revision:number,daemon:string|null){
    return this.tx(()=>this.plugins.setContainerDaemon(id,owner,revision,daemon));
  }
  notePluginObservation(id:string,owner:string,revision:number,phase:ObservationPhase,failureCount:number,error?:string){
    return this.tx(()=>new PluginRuntimeRepository(this.db).note(id,owner,revision,phase,failureCount,error));
  }
  pluginRuntimeHistory(id:string,before:number,limit:number){
    return this.pluginAccessRead(db=>new PluginRuntimeRepository(db).history(id,before,limit));
  }
  containerOwners(){return this.pluginAccessRead(db=>new PluginRuntimeRepository(db).containerOwners());}
  pluginRuntimeSnapshot(){return this.pluginAccessRead(db=>new PluginRuntimeRepository(db).snapshot());}
  pluginEventsAfter(seq:number){return this.pluginAccessRead(db=>new PluginRuntimeRepository(db).eventsAfter(seq));}
  hasPluginRelease(id:string,version:string){return this.pluginAccessRead(db=>new ReleaseRepository(db).hasRelease(id,version));}
  resources(owner:string){return this.pluginAccessRead(db=>runtimeVolumes(db,owner));}
  restorePluginPortable(record:PluginRuntimeRecord,source:string,daemon:string,managedCount:number,createdAt:string){
    this.write(()=>this.plugins.restorePortable(record,source,daemon,managedCount,createdAt));
  }
  getPluginRuntime(id:string){return this.plugins.runtime(id);}
  listPluginRuntimes(window?:{limit:number;offset:number}){return this.plugins.runtimes(window);}
  restartPlugin(id:string,expected?:PluginPrecondition){return this.write(()=>this.plugins.restart(id,expected));}
  listPlugins(){return this.plugins.list();}
  getPlugin(id:string){return this.plugins.get(id);}
  registerPlugin(manifest:PluginManifest){return this.write(()=>this.plugins.register(manifest));}
  setPluginDesiredState(id:string,state:PluginDesiredState,expected?:PluginPrecondition){return this.write(()=>this.plugins.setDesiredState(id,state,expected));}
  unregisterPlugin(id:string,owner?:string,revision?:number,expected?:PluginPrecondition){return this.write(()=>this.plugins.unregister(id,owner,revision,expected));}

  private get observations(){return new RuntimeObservationRepository(this.db);}
  async heartbeat(product:ControlProduct,heartbeat:RuntimeHeartbeat){
    this.tx(()=>this.observations.record(product,heartbeat));
  }
  async monitor(configured:ReadonlySet<ControlProduct>){return this.observations.read(configured);}

  private get shares(){return new ShareRepository(this.db);}
  async listShares(page?:ListWindow){return this.tx(()=>this.shares.list(page),'read');}
  async getShare(id:string){return this.tx(()=>this.shares.get(id),'read');}
  async createShare(input:ShareCreateRequest,publicBase:string){return this.write(()=>this.shares.create(input,publicBase));}
  async updateShare(id:string,patch:ShareUpdateRequest){return this.write(()=>this.shares.update(id,patch));}
  async revokeShare(id:string){return this.write(()=>this.shares.revoke(id));}
  async restoreShare(id:string){return this.write(()=>this.shares.restore(id));}
  async rotateShare(id:string){return this.write(()=>this.shares.rotate(id));}
  async recordShareView(id:string){return this.tx(()=>this.shares.recordView(id));}
  async resolveShareByToken(product:ShareProduct,token:string){return this.tx(()=>this.shares.resolveByToken(product,token));}
}
