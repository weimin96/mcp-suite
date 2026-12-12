import {resourceAddress,resourceConnection,type ResourceKind} from './plugin-resource-address.js';
import {createCipheriv,createDecipheriv,randomBytes,randomUUID} from 'node:crypto';
import {
  isPluginConfigValue, PLUGIN_UPSTREAM_TOKEN_KEY,
  type PluginConfigField, type PluginConfigValue,
} from '@mcp-suite/control-contracts/plugin-manifest';
import type {DatabaseSync} from 'node:sqlite';
import type {Store} from './db.js';
import {Fault} from './model.js';
import {redactCallCredentials,WorkloadIdentities} from './identity/workload.js';
import {assertPluginEdit,type PluginPrecondition} from './plugin-preconditions.js';
import {nextPluginUpdate,PluginRepository} from './plugins.js';

export function pluginMasterKey(env: NodeJS.ProcessEnv) {
  const value = env.MCP_CONTROL_PLUGIN_MASTER_KEY;
  if (value === undefined) return undefined;
  if (!/^[a-fA-F0-9]{64}$/.test(value)) {
    throw new Error('MCP_CONTROL_PLUGIN_MASTER_KEY 须为 32 字节密钥的 64 位十六进制表示');
  }
  return Buffer.from(value, 'hex');
}

function configPatch(body: unknown): Record<string, unknown> {
  if (!isObject(body) || Object.keys(body).length !== 1 || !isObject(body.values)) {
    throw new Fault(400, '请求须包含 values JSON 对象');
  }
  return body.values;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype;
}

function rows(db: DatabaseSync, id: string) {
  return new Map(db.prepare('SELECT key,value,is_secret FROM mcp_plugin_config WHERE plugin_id=?').all(id)
    .map(row => [row.key as string, {value: row.value as string, secret: row.is_secret === 1}]));
}

function storedValue(field: PluginConfigField, value: string) {
  const parsed: unknown = JSON.parse(value);
  if (!isPluginConfigValue(field, parsed)) throw new Fault(503, '插件配置存储无效');
  return parsed;
}

export class PluginConfig {
  readonly workload:WorkloadIdentities;
  constructor(private readonly store: Store, private readonly key?: Buffer) {
    this.workload=new WorkloadIdentities(key);
  }

  private masterKey() {
    if (!this.key) throw new Fault(503, '未配置 MCP_CONTROL_PLUGIN_MASTER_KEY');
    return this.key;
  }

  sealResource(owner: string, kind: string, value: string) { return this.seal(owner, 'resource:' + kind, value); }
  openResource(owner: string, kind: string, value: string) { return this.open(owner, 'resource:' + kind, value); }

  private seal(owner: string, field: string, value: string) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.masterKey(), nonce);
    cipher.setAAD(Buffer.from(owner + ':' + field));
    const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString('base64');
  }

  private open(owner: string, field: string, value: string) {
    const key = this.masterKey();
    try {
      const packed = Buffer.from(value, 'base64');
      const decipher = createDecipheriv('aes-256-gcm', key, packed.subarray(0, 12));
      decipher.setAAD(Buffer.from(owner + ':' + field));
      decipher.setAuthTag(packed.subarray(12, 28));
      return Buffer.concat([decipher.update(packed.subarray(28)), decipher.final()]).toString('utf8');
    } catch {
      throw new Fault(503, '插件密钥无法解密，请检查主密钥配置');
    }
  }

  private view(db: DatabaseSync, id: string) {
    const stored = rows(db, id);
    const {manifest,owner,configRevision} = new PluginRepository(db).get(id);
    const fields = manifest.config ?? [];
    const values: Record<string, PluginConfigValue> = {};
    const secrets: string[] = [];
    for (const field of fields) {
      const row = stored.get(field.key);
      if (field.type === 'secret') {
        if (row?.secret) secrets.push(field.key);
      } else {
        const value = row && !row.secret ? storedValue(field, row.value) : field.default;
        if (value !== undefined) values[field.key] = value;
      }
    }
    return {owner,configRevision,values,secrets};
  }

  get(id: string) {
    return this.store.pluginAccessRead(db => this.view(db, id));
  }

  update(id: string, body: unknown, expected?:PluginPrecondition) {
    const patch = configPatch(body);
    return this.store.pluginAccessWrite(db => {
      if(expected)assertPluginEdit(db,id,expected);
      const {registration: {manifest, updatedAt}, owner} = new PluginRepository(db).runtime(id);
      const fields = new Map(manifest.config?.map(field => [field.key, field]));
      const stored = rows(db, id);
      let changed = false, upstreamChanged=false;
      for (const [key, value] of Object.entries(patch)) {
        const field = fields.get(key);
        if (!field) throw new Fault(400, '提交包含未声明的配置键');
        const previous = stored.get(key);
        if(key.startsWith('MCP_WORKLOAD_'))throw new Fault(400,'工作负载身份由平台管理');
        if(manifest.runtime.kind==='container'&&typeof value==='string'&&/^(?:mcpenroll_|mcpwork_)/.test(value)){
          throw new Fault(400,'请使用工作负载授权，不能用普通容器配置分发登记凭据');
        }
        if (value === null) {
          if (field.required) throw new Fault(400, '必填配置不可清除');
          if(db.prepare('DELETE FROM mcp_plugin_config WHERE plugin_id=? AND key=?').run(id,key).changes !== 0){
            changed=true;
            upstreamChanged ||= key===PLUGIN_UPSTREAM_TOKEN_KEY;
          }
          continue;
        }
        if (!isPluginConfigValue(field, value)) throw new Fault(400, '配置值不符合声明');
        const secret = field.type === 'secret';
        const encoded = secret ? this.seal(owner, key, String(value)) : JSON.stringify(value);
        if (!secret && (previous?.value === encoded || (!previous && value === field.default))) continue;
        db.prepare(`
          INSERT INTO mcp_plugin_config (plugin_id,key,value,is_secret) VALUES (?,?,?,?)
          ON CONFLICT(plugin_id,key) DO UPDATE SET value=excluded.value,is_secret=excluded.is_secret
        `).run(id, key, encoded, Number(secret));
        changed = true;
        upstreamChanged ||= key===PLUGIN_UPSTREAM_TOKEN_KEY;
      }
      if (changed) {
        // Remote business fields invalidate editors without recycling sessions.
        // Runtime mutations already advance the management revision by trigger.
        const column = manifest.runtime.kind==='container'||upstreamChanged?'runtime_revision':'config_revision';
        db.prepare('UPDATE mcp_plugins SET '+column+'='+column+'+1,updated_at=? WHERE id=?')
          .run(nextPluginUpdate(updatedAt), id);
      }
      return this.view(db, id);
    });
  }

  // Called inside the same SQLite transaction as the manifest switch.
  // Secrets are bound to owner and field name by AEAD, so a rename must
  // decrypt and re-encrypt rather than copying ciphertext between fields.
  migrateKeys(db:DatabaseSync,id:string,owner:string,rename:ReadonlyMap<string,string>){
    if(!rename.size)return;
    const current=rows(db,id);
    const changes:[string,string,boolean][]=[];
    for(const [from,to] of rename){
      const row=current.get(from);
      if(!row)continue;
      const value=row.secret?this.seal(owner,to,this.open(owner,from,row.value)):row.value;
      changes.push([to,value,row.secret]);
    }
    for(const from of rename.keys())db.prepare('DELETE FROM mcp_plugin_config WHERE plugin_id=? AND key=?').run(id,from);
    for(const [to,value,secret] of changes)db.prepare('INSERT INTO mcp_plugin_config(plugin_id,key,value,is_secret) VALUES(?,?,?,?)').run(id,to,value,Number(secret));
  }

  redactLog(id:string,text:string){
    const secrets=this.store.pluginAccessRead(db=>{
      const {owner}=new PluginRepository(db).runtime(id);
      const values:string[]=[];
      for(const [key,row] of rows(db,id))if(row.secret)values.push(this.open(owner,key,row.value));
      for(const row of db.prepare('SELECT kind,secret FROM mcp_plugin_resources WHERE runtime_owner=?').all(owner))values.push(this.openResource(owner,String(row.kind),String(row.secret)));
      return values;
    });
    // Redact exact known secrets and URL-encoded forms. Arbitrary application
    // logs can still contain business-sensitive material, so access is admin-only.
    for(const value of secrets.sort((a,b)=>b.length-a.length)){
      if(value)for(const variant of new Set([value,encodeURIComponent(value)]))text=text.split(variant).join('[REDACTED]');
    }
    return redactCallCredentials(text).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g,'');
  }

  rotateManaged(id:string,kind:ResourceKind,owner:string,revision:number,expected?:PluginPrecondition){
    return this.store.pluginAccessWrite(db=>{
      if(expected)assertPluginEdit(db,id,expected);
      const record=new PluginRepository(db).runtime(id);
      if(record.owner!==owner||record.revision!==revision||record.registration.desiredState!=='disabled'||record.containerDaemon)throw new Fault(409,'插件运行状态已变更');
      if(db.prepare("SELECT 1 FROM mcp_plugin_upgrades WHERE plugin_id=? AND status='running'").get(id))throw new Fault(409,'插件正在升级');
      const row=db.prepare("SELECT resource_id FROM mcp_plugin_resources WHERE runtime_owner=? AND kind=? AND mode='managed'").get(owner,kind);
      if(!row)throw new Fault(404,'托管资源不存在');
      const secret=this.sealResource(owner,kind,randomBytes(32).toString('hex'));
      db.prepare("UPDATE mcp_plugin_resources SET secret=? WHERE runtime_owner=? AND kind=?").run(secret,owner,kind);
      db.prepare('UPDATE mcp_plugins SET runtime_revision=runtime_revision+1,updated_at=? WHERE id=?').run(nextPluginUpdate(record.registration.updatedAt),id);
      return {kind,resourceId:row.resource_id,applyOnNextEnable:true};
    });
  }

  hasManaged(owner:string){
    return this.store.pluginAccessRead(db=>Boolean(db.prepare("SELECT 1 FROM mcp_plugin_resources WHERE runtime_owner=? AND mode='managed' LIMIT 1").get(owner)));
  }

  managed(id:string,daemon:string,create:boolean,readSecrets=true) {
    const read=(db:DatabaseSync)=>{
      const {owner,registration:{manifest}}=new PluginRepository(db).runtime(id);
      const records=db.prepare("SELECT kind,secret,daemon FROM mcp_plugin_resources WHERE runtime_owner=? AND mode='managed'").all(owner);
      return records.map(record=>{
        if(record.daemon!==daemon)throw new Fault(503,'托管资源属于其他 Docker 守护进程');
        const kind=record.kind as ResourceKind;
        return {kind,password:readSecrets?this.openResource(owner,kind,String(record.secret)):''};
      });
    };
    const missing=this.store.pluginAccessRead(db=>{
      const {owner,registration:{manifest}}=new PluginRepository(db).runtime(id);
      const bound=db.prepare('SELECT kind FROM mcp_plugin_resources WHERE runtime_owner=?').all(owner);
      return (manifest.resources?.services??[]).some(kind=>!bound.some(row=>row.kind===kind));
    });
    if(create&&missing){
      return this.store.pluginAccessWrite(db=>{
        const {owner,registration:{manifest,desiredState}}=new PluginRepository(db).runtime(id);
        if(desiredState!=='enabled'||manifest.runtime.kind!=='container')throw new Fault(409,'插件运行期望已变更');
        for(const kind of manifest.resources?.services??[]){
          if(db.prepare('SELECT 1 FROM mcp_plugin_resources WHERE runtime_owner=? AND kind=?').get(owner,kind))continue;
          const host='mcp-resource-'+owner+'-'+kind;
          const raw=kind==='postgres'?'postgresql://plugin@'+host+':5432/plugin':'redis://plugin@'+host+':6379/0';
          const {address,identity}=resourceAddress(kind,raw);
          const password=randomBytes(32).toString('hex');
          db.prepare("INSERT INTO mcp_plugin_resources(plugin_id,runtime_owner,kind,resource_id,endpoint,account_identity,secret,created_at,mode,daemon) VALUES(?,?,?,?,?,?,?,?,'managed',?)")
            .run(id,owner,kind,randomUUID(),address,identity,this.sealResource(owner,kind,password),new Date().toISOString(),daemon);
        }
        return read(db);
      });
    }
    return this.store.pluginAccessRead(read);
  }

  runtime(id: string) {
    return this.store.pluginAccessRead(db => {
      const {registration: {manifest,desiredState}, owner, revision} = new PluginRepository(db).runtime(id);
      const stored = rows(db, id);
      const env: Record<string, string> = Object.create(null);
      const fields = manifest.config ?? [];
      const tokenField = fields.find(field => field.key === PLUGIN_UPSTREAM_TOKEN_KEY && field.type === 'secret');
      for (const field of fields) {
        if(field.key.startsWith('MCP_WORKLOAD_'))throw new Fault(503,'插件声明了平台保留的身份配置，请先更新 Manifest');
        if (manifest.runtime.kind === 'remote' && field !== tokenField) continue;
        const row = stored.get(field.key);
        if (row && row.secret !== (field.type === 'secret')) throw new Fault(503, '插件配置存储无效');
        const value = row
          ? row.secret ? this.open(owner, field.key, row.value) : storedValue(field, row.value)
          : field.default;
        if (value === undefined) {
          if (field.required) throw new Fault(503, '插件缺少必填运行配置');
        } else {
          if (!isPluginConfigValue(field, value)) throw new Fault(503, '插件配置存储无效');
          env[field.key] = String(value);
        }
      }
      const resources = db.prepare('SELECT r.kind,r.endpoint,r.secret,p.namespace FROM mcp_plugin_resources r LEFT JOIN mcp_plugin_resource_pool p ON p.slot_id=r.resource_id AND p.assigned_owner=r.runtime_owner WHERE r.runtime_owner=?').all(owner);
      const declared = manifest.resources;
      for (const required of declared?.services ?? []) {
        if (!resources.some(resource => resource.kind === required)) throw new Fault(503, '插件缺少已绑定的 ' + required + ' 资源');
      }
      for (const resource of resources) {
        const kind = String(resource.kind);
        if (kind !== 'postgres' && kind !== 'redis') continue;
        if (typeof resource.endpoint !== 'string' || typeof resource.secret !== 'string') throw new Fault(503, '插件资源登记无效');
        const credential = this.openResource(owner, kind, resource.secret);
        const variable = kind === 'postgres' ? 'MCP_RESOURCE_POSTGRES_URL' : 'MCP_RESOURCE_REDIS_URL';
        if(!declared?.services?.includes(kind))throw new Fault(503,'插件资源声明不匹配');
        env[variable] = resourceConnection(kind,resource.endpoint,credential);
        if(kind==='redis'&&typeof resource.namespace==='string')env.MCP_RESOURCE_REDIS_PREFIX=resource.namespace;
      }
      if (declared?.storage) env.MCP_RESOURCE_DATA_DIR = declared.storage.mountPath;
      if(manifest.runtime.kind==='container'&&desiredState==='enabled'&&manifest.permissions?.calls?.length&&this.workload.available){
        // Identity, not an authorization. Grant/revoke never rewrites business
        // configuration. The exchange lookup always rechecks the active edge.
        env.MCP_WORKLOAD_IDENTITY=this.workload.issue({owner,revision});
      }
      const upstreamToken=tokenField&&env[tokenField.key];
      if(manifest.runtime.kind==='container'&&manifest.runtime.identity==='scoped-v2'&&!/^[a-f0-9]{64}$/.test(upstreamToken??''))throw new Fault(503,'scoped-v2 需要 32 字节十六进制实例密钥');
      return {env,upstreamToken};
    });
  }
}
