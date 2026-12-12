import {constants,closeSync,fstatSync,mkdirSync,openSync,readFileSync,realpathSync} from 'node:fs';
import {dirname,isAbsolute} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import type {ControlProduct,DefaultLayerTree,MapProduct,RuntimeHeartbeat} from '@mcp-suite/control-contracts';
import type {PluginDesiredState,PluginManifest} from '@mcp-suite/control-contracts/plugin-manifest';
import type {ShareCreateRequest,ShareProduct,ShareUpdateRequest} from '@mcp-suite/share-contracts';
import {CatalogRepository} from './default-layers.js';
import {Fault,type Key} from './model.js';
import {PluginRepository} from './plugins.js';
import {RegistryRepository} from './registry.js';
import {RuntimeObservationRepository} from './runtime-observations.js';
import {ShareRepository} from './shares.js';

import {CONTROL_APPLICATION_ID as APP_ID,CONTROL_SCHEMA_VERSION,supportedControlSchema} from './control-schema.js';
import type {PluginPrecondition} from './plugin-preconditions.js';
export function sqlitePath(env:NodeJS.ProcessEnv):string {
  if(env.MCP_CONTROL_DATABASE_URL)
    throw new Error('请用旧版本导出注册表，移除旧数据库 URL，设置 MCP_CONTROL_SQLITE_PATH 并导入快照');
  if(!env.MCP_CONTROL_SQLITE_PATH)throw new Error('未配置绝对文件路径 MCP_CONTROL_SQLITE_PATH');
  return env.MCP_CONTROL_SQLITE_PATH;
}
function ensurePrivateDatabase(path:string,mustExist=false){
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
          if(version===CONTROL_SCHEMA_VERSION)return;
        }else{
          if(this.options.mustExist||owner!==0||version!==0||db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get())
            throw new Error('不支持的控制面存储或版本');
          db.exec(readFileSync(new URL('../sql/001-registry.sql',import.meta.url),'utf8'));
          db.exec('PRAGMA application_id='+APP_ID);
        }
        // Ordered, non-idempotent migrations: run only the steps this database has not seen.
        if(version<2)db.exec(readFileSync(new URL('../sql/002-default-layers.sql',import.meta.url),'utf8'));
        if(version<3)db.exec(readFileSync(new URL('../sql/003-spaces.sql',import.meta.url),'utf8'));
        if(version<4)db.exec(readFileSync(new URL('../sql/004-catalog-epoch.sql',import.meta.url),'utf8'));
        if(version<5)db.exec(readFileSync(new URL('../sql/005-shares.sql',import.meta.url),'utf8'));
        if(version<6)db.exec(readFileSync(new URL('../sql/006-plugins.sql',import.meta.url),'utf8'));
        if(version<7)db.exec(readFileSync(new URL('../sql/007-plugin-runtime.sql',import.meta.url),'utf8'));
        if(version<8)db.exec(readFileSync(new URL('../sql/008-plugin-access.sql',import.meta.url),'utf8'));
        if(version<9)db.exec(readFileSync(new URL('../sql/009-plugin-resources.sql',import.meta.url),'utf8'));
        if(version<10)db.exec(readFileSync(new URL('../sql/010-plugin-releases.sql',import.meta.url),'utf8'));
        if(version<11)db.exec(readFileSync(new URL('../sql/011-plugin-upgrades.sql',import.meta.url),'utf8'));
        if(version<12)db.exec(readFileSync(new URL('../sql/012-plugin-calls.sql',import.meta.url),'utf8'));
        if(version<13)db.exec(readFileSync(new URL('../sql/013-plugin-release-proof.sql',import.meta.url),'utf8'));
        if(version<14)db.exec(readFileSync(new URL('../sql/014-plugin-runtime-history.sql',import.meta.url),'utf8'));
        if(version<15)db.exec(readFileSync(new URL('../sql/015-plugin-resource-pool.sql',import.meta.url),'utf8'));
        if(version<16)db.exec(readFileSync(new URL('../sql/016-plugin-call-leases.sql',import.meta.url),'utf8'));
        if(version<17)db.exec(readFileSync(new URL('../sql/017-plugin-archive-verification.sql',import.meta.url),'utf8'));
        if(version<18)db.exec(readFileSync(new URL('../sql/018-plugin-key-space.sql',import.meta.url),'utf8'));
        if(version<19)db.exec(readFileSync(new URL('../sql/019-plugin-management.sql',import.meta.url),'utf8'));
        db.exec('PRAGMA user_version='+CONTROL_SCHEMA_VERSION);
      });
      if(db.prepare('PRAGMA journal_mode=WAL').get()?.journal_mode!=='wal')throw new Error('SQLite WAL 不可用；请使用本机持久化磁盘');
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
  private tx<T>(fn:()=>T,readOnly=false):T {
    const db=this.db;db.exec(readOnly?'BEGIN':'BEGIN IMMEDIATE');
    try{const result=fn();db.exec('COMMIT');return result;}catch(e){
      try{db.exec('ROLLBACK');}catch{
        // Some SQLite I/O errors abort a transaction automatically. Never reuse a connection of uncertain state.
        this.conn=undefined;db.close();
      }
      throw e;
    }
  }
  private write<T>(fn:()=>T){return this.tx(()=>{if(this.checkState()!==0)throw new Fault(409,'管理写入已冻结');return fn();});}
  private get catalogs(){return new CatalogRepository(this.db);}
  catalogState(product:MapProduct){return this.tx(()=>this.catalogs.state(product),true);}
  catalogHistory(product:MapProduct,before?:number){return this.catalogs.history(product,before);}
  catalogRelease(product:MapProduct,revision?:number){return this.catalogs.release(product,revision);}
  catalogEpoch(){return this.tx(()=>this.catalogs.epoch(),true);}
  // Rotating the catalog generation is a management write, so it obeys the same freeze as edits.
  rotateCatalogEpoch(){return this.write(()=>this.catalogs.rotateEpoch());}
  saveCatalog(product:MapProduct,expected:number,tree:DefaultLayerTree){return this.write(()=>this.catalogs.save(product,expected,tree));}
  publishCatalog(product:MapProduct,expected:number,restore?:number){return this.write(()=>this.catalogs.publish(product,expected,restore));}
  private get registry(){return new RegistryRepository(this.db);}
  async list(){return this.registry.list();}
  async listSpaces(){return this.registry.listSpaces();}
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
      if(this.db.prepare("SELECT 1 FROM mcp_plugin_upgrades WHERE status='running' LIMIT 1").get())throw new Fault(409,'插件正在升级，暂不能冻结管理写入');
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
  pluginAccessRead<T>(fn:(db:DatabaseSync)=>T):T{return this.tx(()=>fn(this.db),true);}
  pluginAccessWrite<T>(fn:(db:DatabaseSync)=>T):T{return this.write(()=>fn(this.db));}
  pluginUpgrade(id:string){
    return this.pluginAccessRead(db=>db.prepare('SELECT operation_id AS operationId,from_version AS fromVersion,to_version AS toVersion,status,phase,error,checkpoint,updated_at AS updatedAt FROM mcp_plugin_upgrades WHERE plugin_id=?').get(id)??null);
  }
  assertNoPluginUpgrade(id:string){
    if(this.pluginUpgrade(id)?.status==='running')throw new Fault(409,'插件正在升级');
  }
  interruptPluginUpgrades(){
    // Called under the exclusive runtime lock, before any enabled plugin is started.
    if(!this.pluginAccessRead(db=>db.prepare("SELECT 1 FROM mcp_plugin_upgrades WHERE status='running' LIMIT 1").get()))return;
    this.pluginAccessWrite(db=>{
      db.exec(`UPDATE mcp_plugins SET desired_state='disabled',runtime_revision=runtime_revision+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
        WHERE EXISTS(SELECT 1 FROM mcp_plugin_upgrades u WHERE u.plugin_id=mcp_plugins.id AND u.runtime_owner=mcp_plugins.runtime_owner AND u.status='running');
        UPDATE mcp_plugin_upgrades SET status='interrupted',phase='completed',error='控制面在升级期间中断，插件已停用；请确认数据兼容性后手动回滚或启用',updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE status='running';`);
    });
  }
  notePluginContainer(id:string,owner:string,revision:number,daemon:string|null){
    return this.tx(()=>this.plugins.setContainerDaemon(id,owner,revision,daemon));
  }
  notePluginObservation(id:string,owner:string,revision:number,phase:'starting'|'checking'|'stopping'|'ready'|'stopped'|'error',failureCount:number,error?:string){
    return this.tx(()=>{
      const current=this.db.prepare('SELECT 1 FROM mcp_plugins WHERE id=? AND runtime_owner=? AND runtime_revision=?').get(id,owner,revision);
      if(!current)return false;
      const previous=this.db.prepare('SELECT runtime_owner,runtime_revision,phase,error FROM mcp_plugin_runtime_observation WHERE plugin_id=?').get(id);
      const now=new Date().toISOString();
      this.db.prepare(`INSERT INTO mcp_plugin_runtime_observation(plugin_id,runtime_owner,runtime_revision,phase,failure_count,updated_at,error)
        VALUES(?,?,?,?,?,?,?) ON CONFLICT(plugin_id) DO UPDATE SET runtime_owner=excluded.runtime_owner,runtime_revision=excluded.runtime_revision,phase=excluded.phase,failure_count=excluded.failure_count,updated_at=excluded.updated_at,error=excluded.error`).run(id,owner,revision,phase,failureCount,now,error??null);
      if(!previous||previous.runtime_owner!==owner||previous.runtime_revision!==revision||previous.phase!==phase||previous.error!==(error??null))
        this.db.prepare('INSERT INTO mcp_plugin_events(plugin_id,runtime_owner,runtime_revision,event,detail) VALUES(?,?,?,?,?)').run(id,owner,revision,'runtime_'+phase,error??null);
      return true;
    });
  }
  pluginRuntimeHistory(id:string,before:number,limit:number){
    return this.pluginAccessRead(db=>({observation:db.prepare('SELECT runtime_owner AS owner,runtime_revision AS revision,phase,failure_count AS failures,updated_at AS updatedAt,error FROM mcp_plugin_runtime_observation WHERE plugin_id=?').get(id)??null,
      events:db.prepare('SELECT seq,event,runtime_owner AS owner,runtime_revision AS revision,detail,occurred_at AS occurredAt FROM mcp_plugin_events WHERE plugin_id=? AND seq<? ORDER BY seq DESC LIMIT ?').all(id,before,limit)}));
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
  async listShares(){return this.tx(()=>this.shares.list(),true);}
  async getShare(id:string){return this.tx(()=>this.shares.get(id),true);}
  async createShare(input:ShareCreateRequest,publicBase:string){return this.write(()=>this.shares.create(input,publicBase));}
  async updateShare(id:string,patch:ShareUpdateRequest){return this.write(()=>this.shares.update(id,patch));}
  async revokeShare(id:string){return this.write(()=>this.shares.revoke(id));}
  async restoreShare(id:string){return this.write(()=>this.shares.restore(id));}
  async rotateShare(id:string){return this.write(()=>this.shares.rotate(id));}
  async recordShareView(id:string){return this.tx(()=>this.shares.recordView(id));}
  async resolveShareByToken(product:ShareProduct,token:string){return this.tx(()=>this.shares.resolveByToken(product,token));}
}
