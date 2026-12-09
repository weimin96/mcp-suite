import {constants,closeSync,fstatSync,mkdirSync,openSync,readFileSync} from 'node:fs';
import {dirname,isAbsolute} from 'node:path';
import {DatabaseSync,type SQLOutputValue} from 'node:sqlite';
import {Fault,controlProducts,digest,grantsOf,issue,validCredential,metrics,summary,type Key,type ControlProduct,type Beat,type Metrics} from './model.js';

import {CatalogRepository} from './default-layers.js';
import type {MapProduct,DefaultLayerTree} from '@mcp-suite/control-contracts';

const APP_ID=0x4d435053; // MCPS. Do not initialize or migrate an unrelated SQLite database.
const columns='id,name,key_hash AS keyHash,key_hint AS keyHint,space_id AS spaceId,grants,enabled,created_at AS createdAt';
type Row=Record<string,SQLOutputValue>;
function keyRow(r:Row):Key {
  return {id:String(r.id),name:String(r.name),keyHash:String(r.keyHash),keyHint:String(r.keyHint),
    spaceId:String(r.spaceId),grants:grantsOf(JSON.parse(String(r.grants))),enabled:r.enabled===1,createdAt:String(r.createdAt)};
}
export function sqlitePath(env:NodeJS.ProcessEnv):string {
  if(env.MCP_CONTROL_DATABASE_URL)
    throw new Error('请用旧版本导出注册表，移除旧数据库 URL，设置 MCP_CONTROL_SQLITE_PATH 并导入快照');
  if(!env.MCP_CONTROL_SQLITE_PATH)throw new Error('未配置绝对文件路径 MCP_CONTROL_SQLITE_PATH');
  return env.MCP_CONTROL_SQLITE_PATH;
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
    const flags=constants.O_RDWR|constants.O_NOFOLLOW|(this.options.mustExist?0:constants.O_CREAT);
    const fd=openSync(this.path,flags,0o600);
    try{
      const stat=fstatSync(fd);
      if(!stat.isFile()||(process.platform!=='win32'&&(stat.mode&0o077)!==0))throw new Error('控制面存储须为仅所有者可读写的常规文件');
    }finally{closeSync(fd);}
    const db=new DatabaseSync(this.path);
    this.conn=db;
    try{
      db.exec('PRAGMA busy_timeout=1000; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON');
      this.tx(()=>{
        const owner=db.prepare('PRAGMA application_id').get()?.application_id;
        const version=db.prepare('PRAGMA user_version').get()?.user_version;
        if(owner===APP_ID && (version===1||version===2)) {
          this.checkState();
          if(version===2)return;
        }else{
          if(this.options.mustExist||owner!==0||version!==0||db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get())
            throw new Error('不支持的控制面存储或版本');
          db.exec(readFileSync(new URL('../sql/001-registry.sql',import.meta.url),'utf8'));
          db.exec('PRAGMA application_id='+APP_ID);
        }
        db.exec(readFileSync(new URL('../sql/002-default-layers.sql',import.meta.url),'utf8'));
        db.exec('PRAGMA user_version=2');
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
  saveCatalog(product:MapProduct,expected:number,tree:DefaultLayerTree){return this.write(()=>this.catalogs.save(product,expected,tree));}
  publishCatalog(product:MapProduct,expected:number,restore?:number){return this.write(()=>this.catalogs.publish(product,expected,restore));}
  private insert(k:Key){
    this.db.prepare('INSERT INTO mcp_control_keys(id,name,key_hash,key_hint,space_id,grants,enabled,created_at) VALUES(?,?,?,?,?,?,?,?)')
      .run(k.id,k.name,k.keyHash,k.keyHint,k.spaceId,JSON.stringify(grantsOf(k.grants)),Number(k.enabled),new Date(k.createdAt).toISOString());
  }
  private rows(){return this.db.prepare('SELECT '+columns+' FROM mcp_control_keys ORDER BY created_at,id').all().map(keyRow);}
  async list(){return this.rows().map(summary);}
  async create(name:string,grants:ControlProduct[]){
    return this.write(()=>{const {key,record}=issue(name,grants);this.insert(record);return {key,record:summary(record)};});
  }
  async rotate(id:string){
    return this.write(()=>{
      const prev=this.db.prepare('UPDATE mcp_control_keys SET enabled=0 WHERE id=? AND enabled=1 RETURNING '+columns).get(id.toLowerCase());
      if(!prev)throw new Fault(409,'Key 不存在或已禁用');
      const prior=keyRow(prev),{key,record}=issue(prior.name,prior.grants,prior.spaceId);this.insert(record);return {key,record:summary(record)};
    });
  }
  async updateGrants(id:string,grants:ControlProduct[]){
    return this.write(()=>{
      const keyId=id.toLowerCase(),row=this.db.prepare('SELECT key_hint FROM mcp_control_keys WHERE id=? AND enabled=1').get(keyId);
      if(!row)throw new Fault(409,'Key 不存在或已禁用');
      if(String(row.key_hint).startsWith('modra_sk_')&&grants.some(p=>p!=='modra'))throw new Fault(400,'先轮换旧式 Modra Key');
      const updated=this.db.prepare('UPDATE mcp_control_keys SET grants=? WHERE id=? RETURNING '+columns).get(JSON.stringify(grantsOf(grants)),keyId);
      return summary(keyRow(updated!));
    });
  }
  async disable(id:string){
    return this.write(()=>{
      if(!this.db.prepare('UPDATE mcp_control_keys SET enabled=0 WHERE id=?').run(id.toLowerCase()).changes)throw new Fault(404,'Key 不存在');
      return {id,enabled:false};
    });
  }
  async authorize(p:ControlProduct,raw:unknown){
    if(!validCredential(raw,p))return null;
    const row=this.db.prepare('SELECT id,space_id FROM mcp_control_keys WHERE key_hash=? AND enabled=1 AND EXISTS(SELECT 1 FROM json_each(grants) WHERE value=?)').get(digest(raw),p);
    return row?{keyId:String(row.id),spaceId:String(row.space_id)}:null;
  }
  async active(p:ControlProduct,id:string,spaceId:string){
    return Boolean(this.db.prepare('SELECT 1 FROM mcp_control_keys WHERE id=? AND space_id=? AND enabled=1 AND EXISTS(SELECT 1 FROM json_each(grants) WHERE value=?)').get(id.toLowerCase(),spaceId.toLowerCase(),p));
  }
  async migrate(keys:Key[]){
    this.write(()=>{
      if(this.db.prepare('SELECT 1 FROM mcp_control_keys LIMIT 1').get())throw new Fault(409,'导入目标非空，拒绝覆盖');
      for(const k of keys)this.insert(k);
    });
  }
  async freezeAndExport(){
    return this.tx(()=>{this.checkState();this.db.exec('UPDATE mcp_control_state SET writes_frozen=1 WHERE singleton=1');return {version:2,keys:this.rows()};});
  }
  async thaw(){this.tx(()=>{this.checkState();this.db.exec('UPDATE mcp_control_state SET writes_frozen=0 WHERE singleton=1');});}
  async heartbeat(product:ControlProduct,b:Beat){
    const now=Date.now();
    this.tx(()=>{
      this.db.prepare(`INSERT INTO mcp_control_heartbeats(product,instance_id,received_at,mcp_sessions,viewer_connected,viewer_ready,in_flight_requests)
        VALUES(?,?,?,?,?,?,?) ON CONFLICT(product,instance_id) DO UPDATE SET received_at=excluded.received_at,mcp_sessions=excluded.mcp_sessions,
        viewer_connected=excluded.viewer_connected,viewer_ready=excluded.viewer_ready,in_flight_requests=excluded.in_flight_requests`)
        .run(product,b.instanceId,now,b.mcpSessions,b.viewerConnected,b.viewerReady,b.inFlightRequests);
      this.db.prepare('DELETE FROM mcp_control_heartbeats WHERE received_at < ?').run(now-86400000);
    });
  }
  async monitor(configured:ReadonlySet<ControlProduct>){
    const now=Date.now();
    const rows=this.db.prepare(`SELECT product,instance_id AS instanceId,received_at,mcp_sessions AS mcpSessions,
      viewer_connected AS viewerConnected,viewer_ready AS viewerReady,in_flight_requests AS inFlightRequests
      FROM mcp_control_heartbeats WHERE received_at > ? ORDER BY received_at DESC,instance_id`).all(now-86400000);
    return {runtimes:controlProducts.map(p=>{
      const all=rows.filter(r=>r.product===p),live=all.filter(r=>Number(r.received_at)>now-30000),counts={} as Metrics;
      for(const m of metrics)counts[m]=live.length&&live.every(r=>r[m]!==null)?live.reduce((a,r)=>a+Number(r[m]),0):null;
      return {product:p,state:!configured.has(p)?'unconfigured':live.length?'reachable':'unavailable',
        lastHeartbeatAt:all.length?new Date(Number(all[0].received_at)).toISOString():null,
        instances:live.map(({product:_,received_at,...row})=>({...row,lastHeartbeatAt:new Date(Number(received_at)).toISOString()})),...counts};
    })};
  }
}
