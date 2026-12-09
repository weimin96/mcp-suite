import pg from 'pg';
import {readFile} from 'node:fs/promises';
import {Fault,controlProducts,digest,issue,validCredential,metrics,summary,type Key,type ControlProduct,type Beat,type Metrics} from './model.js';
const {Pool}=pg;
type Client=pg.PoolClient;
const columns='id, name, key_hash AS "keyHash", key_hint AS "keyHint", space_id AS "spaceId", grants, enabled, created_at AS "createdAt"';
const keyRow=(r:Key):Key=>({...r,createdAt:new Date(r.createdAt).toISOString()});
async function insert(c:Client,k:Key){
  await c.query('INSERT INTO mcp_control_keys(id,name,key_hash,key_hint,space_id,grants,enabled,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
    [k.id,k.name,k.keyHash,k.keyHint,k.spaceId,k.grants,k.enabled,k.createdAt]);
}
export class Store{
  readonly pool:pg.Pool;
  constructor(url:string){
    if(!url)throw new Error('缺少 MCP_CONTROL_DATABASE_URL');
    this.pool=new Pool({connectionString:url,max:8,connectionTimeoutMillis:4000, idleTimeoutMillis:10000,statement_timeout:7000});
    this.pool.on('error',()=>console.error('PostgreSQL 连接中断')); // errors never include credentials or SQL values
  }
  close(){return this.pool.end();}
  async tx<T>(fn:(c:Client)=>Promise<T>){
    const c=await this.pool.connect();
    try{await c.query('BEGIN');const result=await fn(c);await c.query('COMMIT');return result;}
    catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}
  }
  async init(){
    const sql=await readFile(new URL('../sql/001-registry.sql',import.meta.url),'utf8');
    await this.tx(async c=>{
      await c.query('SELECT pg_advisory_xact_lock(62410817,1)');
      await c.query('CREATE TABLE IF NOT EXISTS mcp_control_schema (singleton boolean PRIMARY KEY CHECK(singleton), version integer NOT NULL, writes_frozen boolean NOT NULL DEFAULT false)');
      const existing=await c.query('SELECT version FROM mcp_control_schema WHERE singleton');
      if(!existing.rowCount){await c.query(sql);await c.query('INSERT INTO mcp_control_schema(singleton,version) VALUES(true,1)');}
      else if(existing.rows[0].version!==1)throw new Error('不支持的控制面数据库版本');
    });
  }
  async writer(c:Client){
    const state=await c.query('SELECT writes_frozen FROM mcp_control_schema WHERE singleton FOR SHARE');
    if(state.rows[0]?.writes_frozen!==false)throw new Fault(409,'密钥管理写入已冻结');
  }
  async list(){const q=await this.pool.query('SELECT '+columns+' FROM mcp_control_keys ORDER BY created_at,id');return q.rows.map(r=>summary(keyRow(r)));}
  async create(name:string,grants:ControlProduct[]){
    return this.tx(async c=>{await this.writer(c);const {key,record}=issue(name,grants);await insert(c,record);return {key,record:summary(record)};});
  }
  async rotate(id:string){
    return this.tx(async c=>{await this.writer(c);
      const q=await c.query('UPDATE mcp_control_keys SET enabled=false WHERE id=$1 AND enabled RETURNING '+columns,[id]);
      if(!q.rowCount)throw new Fault(409,'Key 不存在或已禁用');
      const prev=keyRow(q.rows[0]), {key,record}=issue(prev.name,prev.grants,prev.spaceId);
      await insert(c,record);return {key,record:summary(record)};
    });
  }
  async updateGrants(id:string,grants:ControlProduct[]){
    return this.tx(async c=>{await this.writer(c);
      const q=await c.query('SELECT '+columns+' FROM mcp_control_keys WHERE id=$1 AND enabled FOR UPDATE',[id]);
      if(!q.rowCount)throw new Fault(409,'Key 不存在或已禁用');
      if(q.rows[0].keyHint.startsWith('modra_sk_')&&grants.some(p=>p!=='modra'))throw new Fault(400,'先轮换旧式 Modra Key');
      const u=await c.query('UPDATE mcp_control_keys SET grants=$2 WHERE id=$1 RETURNING '+columns,[id,grants]);return summary(keyRow(u.rows[0]));
    });
  }
  async disable(id:string){
    return this.tx(async c=>{await this.writer(c);
      const q=await c.query('UPDATE mcp_control_keys SET enabled=false WHERE id=$1',[id]);
      if(!q.rowCount)throw new Fault(404,'Key 不存在');return {id,enabled:false};
    });
  }
  async authorize(p:ControlProduct,raw:unknown){
    if(!validCredential(raw,p))return null;
    const result=await this.pool.query('SELECT id AS "keyId", space_id AS "spaceId" FROM mcp_control_keys WHERE key_hash=$1 AND enabled AND $2=ANY(grants)',[digest(raw),p]);
    return result.rows[0]??null;
  }
  async active(p:ControlProduct,id:string,spaceId:string){
    const q=await this.pool.query('SELECT 1 FROM mcp_control_keys WHERE id=$1 AND space_id=$2 AND enabled AND $3=ANY(grants)',[id,spaceId,p]);return q.rowCount===1;
  }
  async migrate(keys:Key[]){
    await this.tx(async c=>{await this.writer(c);
      await c.query('LOCK TABLE mcp_control_keys IN ACCESS EXCLUSIVE MODE');
      if((await c.query('SELECT 1 FROM mcp_control_keys LIMIT 1')).rowCount)throw new Fault(409,'导入目标非空，拒绝覆盖');
      for(const k of keys)await insert(c,k);
    });
  }
  async freezeAndExport(){
    return this.tx(async c=>{
      await c.query('UPDATE mcp_control_schema SET writes_frozen=true WHERE singleton');
      const r=await c.query('SELECT '+columns+' FROM mcp_control_keys ORDER BY created_at,id');return {version:2,keys:r.rows.map(keyRow)};
    });
  }
  async thaw(){await this.pool.query('UPDATE mcp_control_schema SET writes_frozen=false WHERE singleton');}
  async heartbeat(product:ControlProduct,b:Beat){
    await this.tx(async c=>{
      await c.query(`INSERT INTO mcp_control_heartbeats AS h(product,instance_id,received_at,mcp_sessions,viewer_connected,viewer_ready,in_flight_requests)
        VALUES($1,$2,clock_timestamp(),$3,$4,$5,$6) ON CONFLICT(product,instance_id) DO UPDATE SET received_at=clock_timestamp(),
        mcp_sessions=EXCLUDED.mcp_sessions,viewer_connected=EXCLUDED.viewer_connected,viewer_ready=EXCLUDED.viewer_ready,in_flight_requests=EXCLUDED.in_flight_requests`,
        [product,b.instanceId,b.mcpSessions,b.viewerConnected,b.viewerReady,b.inFlightRequests]);
      await c.query("DELETE FROM mcp_control_heartbeats WHERE received_at < now() - interval '1 day'");
    });
  }
  async monitor(configured:ReadonlySet<ControlProduct>){
    const q=await this.pool.query(`SELECT product, instance_id AS "instanceId", received_at AS "lastHeartbeatAt",
       received_at > statement_timestamp()-interval '30 seconds' AS live,
       mcp_sessions AS "mcpSessions", viewer_connected AS "viewerConnected", viewer_ready AS "viewerReady", in_flight_requests AS "inFlightRequests"
       FROM mcp_control_heartbeats WHERE received_at > statement_timestamp()-interval '1 day' ORDER BY received_at DESC,instance_id`);
    return {runtimes:controlProducts.map(p=>{
      const all=q.rows.filter(r=>r.product===p),live=all.filter(r=>r.live), counts={} as Metrics;
      for(const m of metrics)counts[m]=live.length&&live.every(r=>r[m]!==null)?live.reduce((a,r)=>a+r[m],0):null;
      return {product:p,state:!configured.has(p)?'unconfigured':live.length?'reachable':'unavailable',lastHeartbeatAt:all[0]?.lastHeartbeatAt??null,instances:live.map(({product:_,live:__,...row})=>row),...counts};
    })};
  }
}
