import {DatabaseSync} from 'node:sqlite';
import {lstatSync} from 'node:fs';
import {isAbsolute} from 'node:path';
import {validatePluginManifest,type PluginRegistration} from '@mcp-suite/control-contracts/plugin-manifest';
import {CONTROL_APPLICATION_ID} from './control-schema.js';
import {Fault} from './model.js';
import {runtimeVolumes} from './plugin-runtime-volumes.js';

/**
 * One-host Runner contract. Only versioned projections are visible through the
 * adapter. No schema bootstrap, migration, write callback or configuration keys.
 * SQLite's read-only handle is an additional guard, not a cross-host trust boundary.
 */
export class RunnerRegistry {
  readonly #connection:DatabaseSync;
  readonly #file:string;
  readonly #identity:{dev:bigint;ino:bigint};
  constructor(file:string) {
    if(!isAbsolute(file)) throw Error('Runner 需要绝对登记文件路径');
    const info=lstatSync(file,{bigint:true});
    if(!info.isFile() || (process.platform!=='win32' && (info.mode&0o077n)!==0n))
      throw Error('Runner 登记文件须为私有常规文件');
    this.#file=file;
    this.#identity={dev:info.dev,ino:info.ino};
    this.#connection=new DatabaseSync(file,{readOnly:true});
    try {
      this.#db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=1000');
      if(this.#db.prepare('PRAGMA application_id').get()?.application_id!==CONTROL_APPLICATION_ID)
        throw Error('Runner 登记来源无效');
      for(const projection of ['registrations','resources','upgrades','releases'])
        this.#db.prepare('SELECT * FROM mcp_runner_'+projection+'_v1 LIMIT 0').all();
    } catch(error) {this.#connection.close();throw error;}
  }
  close(){this.#connection.close();}
  get #db(){
    // An unlink/restore can leave a valid SQLite handle reading yesterday's
    // registrations. Never reconnect mid-operation to a different registry.
    let info;
    try{info=lstatSync(this.#file,{bigint:true});}
    catch{throw new Fault(503,'Runner 登记文件不可用，请核验后重启 Runner');}
    if(info.dev!==this.#identity.dev||info.ino!==this.#identity.ino||!info.isFile()||
       (process.platform!=='win32'&&(info.mode&0o077n)!==0n)){
      throw new Fault(503,'Runner 登记文件或权限已变化，请核验后重启 Runner');
    }
    return this.#connection;
  }
  idFor(owner:string) {
    return this.#db.prepare('SELECT id FROM mcp_runner_registrations_v1 WHERE runtime_owner=?').get(owner)?.id;
  }
  getPluginRuntime(id:string) {
    const row=this.#db.prepare('SELECT * FROM mcp_runner_registrations_v1 WHERE id=?').get(id);
    if(!row) throw new Fault(404,'Runner 实例未登记');
    const registration:PluginRegistration={
      manifest:validatePluginManifest(JSON.parse(String(row.manifest))),
      owner:String(row.runtime_owner),configRevision:Number(row.config_revision),
      desiredState:row.desired_state as PluginRegistration['desiredState'],observedState:'not_managed',
      createdAt:String(row.created_at),updatedAt:String(row.updated_at),
    };
    if(registration.manifest.id!==id) throw new Fault(409,'Runner 插件身份不匹配');
    return {registration,owner:registration.owner,revision:Number(row.runtime_revision),containerDaemon:row.container_daemon as string|null};
  }
  getPlugin(id:string){return this.getPluginRuntime(id).registration;}
  resources(owner:string){return runtimeVolumes(this.#db,owner);}
  readReleaseProof(id:string,version:string){
    return this.#db.prepare('SELECT manifest,digest,signer,signature,public_key AS publicKey FROM mcp_runner_releases_v1 WHERE plugin_id=? AND version=?').get(id,version);
  }
  pluginUpgrade(id:string) {
    return this.#db.prepare(`SELECT operation_id AS operationId,status,phase FROM mcp_runner_upgrades_v1 u
        WHERE plugin_id=? AND EXISTS (SELECT 1 FROM mcp_runner_registrations_v1 p
          WHERE p.id=u.plugin_id AND p.runtime_owner=u.runtime_owner)`).get(id) ?? null;
  }
}
