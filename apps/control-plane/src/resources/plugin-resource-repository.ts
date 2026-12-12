import {randomBytes,randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import type {Store} from '../db.js';
import {Fault} from '../model.js';
import {PluginRepository} from '../plugins.js';
import {assertPluginEdit,type PluginPrecondition} from '../plugin-preconditions.js';
import {resourceAddress,type ResourceKind} from '../plugin-resource-address.js';

interface ResourceCodec {
  sealResource(owner:string,kind:string,secret:string):string;
  openResource(owner:string,kind:string,ciphertext:string):string;
}
type Receipt={owner:string;archiveRef:string;sha256:string;bytes:number};
type ResourceTransactions=Pick<Store,'pluginAccessRead'|'pluginAccessWrite'>;

/** The retained inventory belongs to a registration owner, never just its
 * reusable plugin id. Only the runtime projection can read credentials. */
export class PluginResourceRepository {
  constructor(private readonly store:ResourceTransactions,private readonly codec:ResourceCodec){}

  inventory(state:string,after:string,limit:number){
    return this.store.pluginAccessRead(db=>{
      const rows=db.prepare(`SELECT r.plugin_id AS pluginId,r.runtime_owner AS owner,r.kind,r.resource_id AS resourceId,r.mode,r.created_at AS createdAt,
        CASE WHEN p.id IS NULL THEN 'retained' ELSE 'active' END AS state,
        a.archive_ref AS archiveRef,a.sha256 AS archiveSha256,a.bytes AS archiveBytes,a.recorded_at AS archiveRecordedAt,a.verified_at AS archiveVerifiedAt
        FROM mcp_plugin_resources r LEFT JOIN mcp_plugins p ON p.id=r.plugin_id AND p.runtime_owner=r.runtime_owner
        LEFT JOIN mcp_plugin_resource_archive_receipts a ON a.resource_id=r.resource_id AND a.runtime_owner=r.runtime_owner
        WHERE r.resource_id>? AND (?='all' OR ?=CASE WHEN p.id IS NULL THEN 'retained' ELSE 'active' END)
        ORDER BY r.resource_id LIMIT ?`).all(after,state,state,limit+1);
      const page=rows.slice(0,limit);
      return {resources:page,nextCursor:rows.length>page.length?page.at(-1)?.resourceId:null};
    });
  }

  receipt(resourceId:string,{owner,archiveRef,sha256,bytes}:Receipt){
    return this.store.pluginAccessWrite(db=>{
      const resource=db.prepare(`SELECT r.plugin_id AS pluginId,r.runtime_owner AS owner FROM mcp_plugin_resources r
        WHERE resource_id=? AND NOT EXISTS(SELECT 1 FROM mcp_plugins p WHERE p.runtime_owner=r.runtime_owner)`).get(resourceId);
      if(!resource||resource.owner!==owner)throw new Fault(409,'仅允许为归属一致的已保留资源登记归档凭证');
      const existing=db.prepare('SELECT archive_ref AS archiveRef,sha256,bytes,recorded_at AS recordedAt,verified_at AS verifiedAt FROM mcp_plugin_resource_archive_receipts WHERE resource_id=?').get(resourceId);
      if(existing){
        if(existing.archiveRef!==archiveRef||existing.sha256!==sha256||existing.bytes!==bytes)throw new Fault(409,'归档凭证已登记且不可覆盖');
        return {created:false,resourceId,owner,...existing,verified:false};
      }
      const recordedAt=new Date().toISOString();
      db.prepare('INSERT INTO mcp_plugin_resource_archive_receipts(resource_id,runtime_owner,archive_ref,sha256,bytes,recorded_at) VALUES(?,?,?,?,?,?)').run(resourceId,owner,archiveRef,sha256,bytes,recordedAt);
      db.prepare('INSERT INTO mcp_plugin_events(plugin_id,runtime_owner,event,detail) VALUES(?,?,?,?)').run(String(resource.pluginId),owner,'resource_archive_receipt',resourceId);
      return {created:true,resourceId,owner,archiveRef,sha256,bytes,recordedAt,verified:false};
    });
  }

  list(id:string){
    return this.store.pluginAccessRead(db=>{
      const {owner,registration:{manifest}}=new PluginRepository(db).runtime(id);
      const rows=db.prepare("SELECT r.kind,r.resource_id AS resourceId,r.endpoint,CASE WHEN p.slot_id IS NOT NULL THEN 'pool' ELSE r.mode END AS mode,r.created_at AS createdAt,p.namespace FROM mcp_plugin_resources r LEFT JOIN mcp_plugin_resource_pool p ON p.slot_id=r.resource_id AND p.assigned_owner=r.runtime_owner WHERE r.runtime_owner=? ORDER BY r.kind").all(owner);
      return [...rows,...(manifest.resources?.storage?[{kind:'storage',mountPath:manifest.resources.storage.mountPath,managed:true}]:[])];
    });
  }

  bind(id:string,kind:ResourceKind,expected:PluginPrecondition,endpoint:unknown,credential:string){
    const {address,identity}=resourceAddress(kind,endpoint);
    return this.store.pluginAccessWrite(db=>{
      assertPluginEdit(db,id,expected);
      const plugins=new PluginRepository(db);
      const {owner,containerDaemon,registration}=plugins.runtime(id);
      const {manifest,desiredState}=registration;
      if(!manifest.resources?.services?.includes(kind))throw new Fault(400,'插件未声明此资源类型');
      if(desiredState!=='disabled'||containerDaemon)throw new Fault(409,'请先停用插件并等待停止后再绑定资源');
      const existing=db.prepare('SELECT resource_id,account_identity,mode FROM mcp_plugin_resources WHERE runtime_owner=? AND kind=?').get(owner,kind);
      if(existing&&db.prepare('SELECT 1 FROM mcp_plugin_resource_pool WHERE account_identity=?').get(existing.account_identity))throw new Fault(409,'池账户凭据由平台保留，不能手工覆盖');
      if(db.prepare('SELECT 1 FROM mcp_plugin_resource_pool WHERE account_identity=?').get(identity))throw new Fault(409,'资源账户已由共享池保留');
      if(existing?.mode==='managed')throw new Fault(409,'托管资源凭据由平台管理，不能手工覆盖');
      // Binding may rotate a credential but cannot silently discard an allocation.
      if(existing&&existing.account_identity!==identity)throw new Fault(409,'资源账户已绑定；不允许覆盖为其他账户');
      const assigned=db.prepare('SELECT runtime_owner FROM mcp_plugin_resources WHERE account_identity=?').get(identity);
      if(assigned&&assigned.runtime_owner!==owner)throw new Fault(409,'此资源账户已分配给其他插件实例');
      const secret=this.codec.sealResource(owner,kind,credential);
      const resourceId=existing?.resource_id as string|undefined??randomUUID();
      db.prepare(`INSERT INTO mcp_plugin_resources(plugin_id,runtime_owner,kind,resource_id,endpoint,account_identity,secret,created_at)
        VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(runtime_owner,kind) DO UPDATE SET endpoint=excluded.endpoint,secret=excluded.secret`)
        .run(id,owner,kind,resourceId,address,identity,secret,new Date().toISOString());
      plugins.applyEdit(registration,{kind:existing?'resource_rotated':'resource_bound'});
      return {kind,resourceId,endpoint:address,configured:true};
    });
  }

  rotateManaged(id:string,kind:ResourceKind,owner:string,revision:number,expected?:PluginPrecondition){
    return this.store.pluginAccessWrite(db=>{
      if(expected)assertPluginEdit(db,id,expected);
      const record=new PluginRepository(db).runtime(id);
      if(record.owner!==owner||record.revision!==revision||record.registration.desiredState!=='disabled'||record.containerDaemon)throw new Fault(409,'插件运行状态已变更');
      if(db.prepare("SELECT 1 FROM mcp_plugin_upgrades WHERE plugin_id=? AND status='running'").get(id))throw new Fault(409,'插件正在升级');
      const row=db.prepare("SELECT resource_id FROM mcp_plugin_resources WHERE runtime_owner=? AND kind=? AND mode='managed'").get(owner,kind);
      if(!row)throw new Fault(404,'托管资源不存在');
      const secret=this.codec.sealResource(owner,kind,randomBytes(32).toString('hex'));
      db.prepare("UPDATE mcp_plugin_resources SET secret=? WHERE runtime_owner=? AND kind=?").run(secret,owner,kind);
      new PluginRepository(db).applyEdit(record.registration,{kind:'resource_rotated'});
      return {kind,resourceId:row.resource_id,applyOnNextEnable:true};
    });
  }

  hasManaged(owner:string){
    return this.store.pluginAccessRead(db=>Boolean(db.prepare("SELECT 1 FROM mcp_plugin_resources WHERE runtime_owner=? AND mode='managed' LIMIT 1").get(owner)));
  }

  managed(id:string,daemon:string,create:boolean,readSecrets=true) {
    const read=(db:DatabaseSync,owner:string)=>{
      const records=db.prepare("SELECT kind,secret,daemon FROM mcp_plugin_resources WHERE runtime_owner=? AND mode='managed'").all(owner);
      return records.map(record=>{
        if(record.daemon!==daemon)throw new Fault(503,'托管资源属于其他 Docker 守护进程');
        const kind=record.kind as ResourceKind;
        return {kind,password:readSecrets?this.codec.openResource(owner,kind,String(record.secret)):''};
      });
    };
    const snapshot=this.store.pluginAccessRead(db=>{
      const {owner,revision,registration:{manifest}}=new PluginRepository(db).runtime(id);
      if(create&&manifest.resources?.services?.length){
        const bound=db.prepare('SELECT kind FROM mcp_plugin_resources WHERE runtime_owner=?').all(owner);
        if(manifest.resources.services.some(kind=>!bound.some(row=>row.kind===kind)))return {owner,revision};
      }
      return {owner,revision,records:read(db,owner)};
    });
    if(snapshot.records)return snapshot.records;
    // Assignments can race another writer between the read and reservation.
    // Do not allocate on behalf of a replacement or a newer runtime intent.
    return this.store.pluginAccessWrite(db=>{
        const {owner,revision,registration:{manifest,desiredState}}=new PluginRepository(db).runtime(id);
        if(owner!==snapshot.owner||revision!==snapshot.revision||desiredState!=='enabled'||manifest.runtime.kind!=='container'){
          throw new Fault(409,'插件运行期望已变更');
        }
        for(const kind of manifest.resources?.services??[]){
          if(db.prepare('SELECT 1 FROM mcp_plugin_resources WHERE runtime_owner=? AND kind=?').get(owner,kind))continue;
          const host='mcp-resource-'+owner+'-'+kind;
          const raw=kind==='postgres'?'postgresql://plugin@'+host+':5432/plugin':'redis://plugin@'+host+':6379/0';
          const {address,identity}=resourceAddress(kind,raw);
          const password=randomBytes(32).toString('hex');
          db.prepare("INSERT INTO mcp_plugin_resources(plugin_id,runtime_owner,kind,resource_id,endpoint,account_identity,secret,created_at,mode,daemon) VALUES(?,?,?,?,?,?,?,?,'managed',?)")
            .run(id,owner,kind,randomUUID(),address,identity,this.codec.sealResource(owner,kind,password),new Date().toISOString(),daemon);
        }
        return read(db,owner);
    });
  }

  runtimeRows(db:DatabaseSync,owner:string){
    return db.prepare(`SELECT r.kind,r.endpoint,r.secret,p.namespace
      FROM mcp_plugin_resources r LEFT JOIN mcp_plugin_resource_pool p
      ON p.slot_id=r.resource_id AND p.assigned_owner=r.runtime_owner WHERE r.runtime_owner=?`).all(owner);
  }
}
