import {randomUUID} from 'node:crypto';
import type {Store} from './db.js';
import type {PluginConfig} from './plugin-config.js';
import {PluginRepository} from './plugins.js';
import {resourceAddress,type ResourceKind} from './plugin-resource-address.js';
import {Fault} from './model.js';

export function resourcePoolKinds(raw:string|undefined):ResourceKind[]{
  if(!raw)return [];
  const values=raw.split(',');
  if(values.some(v=>v!=='postgres'&&v!=='redis')||new Set(values).size!==values.length)throw Error('MCP_CONTROL_RESOURCE_POOL_KINDS 须为 postgres,redis 的不重复子集');
  return values as ResourceKind[];
}
export class PluginResourcePool {
  constructor(private readonly store:Store,private readonly config:PluginConfig,readonly kinds:readonly ResourceKind[]){}
  add(body:unknown){
    if(!body||typeof body!=='object'||Array.isArray(body))throw new Fault(400,'无效资源池账户');
    const {kind,endpoint,credential,namespace}=body as Record<string,unknown>;
    if(kind!=='postgres'&&kind!=='redis')throw new Fault(400,'无效资源类型');
    const {address,identity}=resourceAddress(kind,endpoint);
    if(typeof credential!=='string'||!credential.length||credential.length>4096||/[\u0000\r\n]/.test(credential))throw new Fault(400,'无效资源密码');
    // Redis ACL must be pre-provisioned to this exclusive prefix. Database
    // numbers and account names by themselves do not isolate Redis keys.
    if(kind==='redis'?(typeof namespace!=='string'||!/^p_[a-z0-9]{8,64}:$/.test(namespace)):namespace!==undefined)throw new Fault(400,'Redis 池账户必须声明独立键前缀');
    const slotId=randomUUID();
    return this.store.pluginAccessWrite(db=>{
      if(db.prepare('SELECT 1 FROM mcp_plugin_resources WHERE account_identity=?').get(identity)||db.prepare('SELECT 1 FROM mcp_plugin_resource_pool WHERE account_identity=?').get(identity))throw new Fault(409,'资源账户已登记或被分配');
      const slots=db.prepare('SELECT endpoint,namespace FROM mcp_plugin_resource_pool WHERE kind=?').all(kind);
      const endpointUrl=new URL(address);
      for(const slot of slots){
        const other=new URL(String(slot.endpoint));
        if(other.hostname!==endpointUrl.hostname||other.port!==endpointUrl.port)continue;
        if(kind==='postgres'&&other.pathname===endpointUrl.pathname)throw new Fault(409,'同一 PostgreSQL 数据库不能分配给多个池账户');
        if(kind==='redis'&&slot.namespace===namespace)throw new Fault(409,'同一 Redis 键空间不能分配给多个池账户');
      }
      const secret=this.config.sealResource(slotId,kind,credential);
      db.prepare('INSERT INTO mcp_plugin_resource_pool(slot_id,kind,endpoint,account_identity,secret,namespace,created_at) VALUES(?,?,?,?,?,?,?)').run(slotId,kind,address,identity,secret,namespace as string??null,new Date().toISOString());
      return {slotId,kind,endpoint:address,namespace:namespace??null};
    });
  }
  list(){
    return this.store.pluginAccessRead(db=>db.prepare(`SELECT slot_id AS slotId,kind,endpoint,namespace,assigned_owner AS assignedOwner,created_at AS createdAt,assigned_at AS assignedAt
      FROM mcp_plugin_resource_pool ORDER BY kind,created_at,slot_id LIMIT 1000`).all());
  }
  allocate(id:string,owner:string,revision:number){
    if(!this.kinds.length)return;
    const missing=this.store.pluginAccessRead(db=>{
      const record=new PluginRepository(db).runtime(id);
      return (record.registration.manifest.resources?.services??[]).filter(kind=>this.kinds.includes(kind)&&!db.prepare('SELECT 1 FROM mcp_plugin_resources WHERE runtime_owner=? AND kind=?').get(owner,kind));
    });
    if(!missing.length)return;
    this.store.pluginAccessWrite(db=>{
      const record=new PluginRepository(db).runtime(id);
      if(record.owner!==owner||record.revision!==revision||record.registration.desiredState!=='enabled'||record.registration.manifest.runtime.kind!=='container')throw new Fault(409,'插件运行期望已变更');
      for(const kind of missing){
        if(db.prepare('SELECT 1 FROM mcp_plugin_resources WHERE runtime_owner=? AND kind=?').get(owner,kind))continue;
        const slot=db.prepare('SELECT * FROM mcp_plugin_resource_pool WHERE kind=? AND assigned_owner IS NULL ORDER BY created_at,slot_id LIMIT 1').get(kind);
        if(!slot)throw new Fault(503,'共享 '+kind+' 资源池无可用账户');
        const secret=this.config.openResource(String(slot.slot_id),kind,String(slot.secret));
        const now=new Date().toISOString();
        db.prepare('INSERT INTO mcp_plugin_resources(plugin_id,runtime_owner,kind,resource_id,endpoint,account_identity,secret,created_at) VALUES(?,?,?,?,?,?,?,?)')
          .run(id,owner,kind,String(slot.slot_id),String(slot.endpoint),String(slot.account_identity),this.config.sealResource(owner,kind,secret),now);
        if(db.prepare('UPDATE mcp_plugin_resource_pool SET assigned_owner=?,assigned_at=?,secret=NULL WHERE slot_id=? AND assigned_owner IS NULL').run(owner,now,String(slot.slot_id)).changes!==1)throw new Fault(409,'资源池分配冲突');
      }
    });
  }
}
