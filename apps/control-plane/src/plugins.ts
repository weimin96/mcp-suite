import {randomBytes} from 'node:crypto';
import type {DatabaseSync, SQLOutputValue} from 'node:sqlite';
import type {PluginDesiredState, PluginManifest, PluginRegistration} from '@mcp-suite/control-contracts/plugin-manifest';
import {Fault} from './model.js';
import type {UpgradeOperation} from './plugin-upgrade-operation.js';
import {assertPluginEdit,type PluginPrecondition} from './plugin-preconditions.js';

export function nextPluginUpdate(previous: string) {
  return new Date(Math.max(Date.now(), Date.parse(previous) + 1)).toISOString();
}

const REGISTRATION_COLUMNS = 'manifest, desired_state, created_at, updated_at, runtime_owner, config_revision, runtime_revision, container_daemon';
const SELECT_REGISTRATION = 'SELECT ' + REGISTRATION_COLUMNS + ' FROM mcp_plugins';

function registration(row: Record<string, SQLOutputValue>): PluginRegistration {
  return {
    owner: row.runtime_owner as string,
    configRevision: row.config_revision as number,
    manifest: JSON.parse(row.manifest as string) as PluginManifest,
    desiredState: row.desired_state as PluginDesiredState,
    observedState: 'not_managed',
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  };
}

function runtimeRecord(row:Record<string, SQLOutputValue>) {
  return {
    registration: registration(row),
    owner: row.runtime_owner as string,
    revision: row.runtime_revision as number,
    containerDaemon: row.container_daemon as string | null,
  };
}

export type PluginRuntimeRecord=ReturnType<typeof runtimeRecord>;
type PluginEdit=
  | {kind:'config_changed';upstreamChanged:boolean}
  | {kind:'resource_bound'|'resource_rotated'|'restart_requested'};
type LifecycleChange=PluginEdit
  | {kind:'intent_changed';desiredState:PluginDesiredState}
  | {kind:'release_switched';revision:number;target:PluginManifest}
  | {kind:'portable_restored';revision:number;createdAt:string}
  | {kind:'upgrade_interrupted';operationId:string};

export class PluginRepository {
  constructor(private readonly db: DatabaseSync) {}

  list() {
    return this.db.prepare(SELECT_REGISTRATION + ' ORDER BY id').all().map(registration);
  }

  find(id:string):PluginRegistration|undefined {
    const row=this.db.prepare(SELECT_REGISTRATION+' WHERE id=?').get(id);
    return row?registration(row):undefined;
  }

  get(id: string) {
    const current=this.find(id);
    if(!current)throw new Fault(404,'插件登记不存在');
    return current;
  }

  runtimes(window?:{limit:number;offset:number}) {
    const query='SELECT '+REGISTRATION_COLUMNS+`, EXISTS (
      SELECT 1 FROM mcp_plugin_resources r WHERE r.runtime_owner=mcp_plugins.runtime_owner AND r.mode='managed'
    ) AS has_managed FROM mcp_plugins ORDER BY id`;
    const rows=window?this.db.prepare(query+' LIMIT ? OFFSET ?').all(window.limit,window.offset):this.db.prepare(query).all();
    return rows.map(row=>({...runtimeRecord(row),hasManaged:row.has_managed===1}));
  }

  runtime(id: string) {
    const row = this.db.prepare(SELECT_REGISTRATION + ' WHERE id=?').get(id);
    if (!row) throw new Fault(404, '插件登记不存在');
    return runtimeRecord(row);
  }

  setContainerDaemon(id: string, owner: string, revision: number, daemon: string | null) {
    return this.db.prepare(`
      UPDATE mcp_plugins SET container_daemon=? WHERE id=? AND runtime_owner=? AND runtime_revision=?
        AND json_extract(manifest,'$.runtime.kind')='container'
        AND (? IS NULL OR (desired_state='enabled' AND (container_daemon IS NULL OR container_daemon=?)))
    `).run(daemon,id,owner,revision,daemon,daemon).changes===1;
  }

  register(manifest: PluginManifest) {
    const now = new Date().toISOString();
    const result = this.db.prepare(`
      INSERT INTO mcp_plugins (id,manifest,desired_state,created_at,updated_at,runtime_owner)
      VALUES (?,?,'disabled',?,?,?) ON CONFLICT(id) DO NOTHING
      RETURNING manifest,desired_state,created_at,updated_at,runtime_owner,config_revision
    `).get(manifest.id, JSON.stringify(manifest), now, now, randomBytes(16).toString('hex'));
    if (!result) throw new Fault(409, '此插件 ID 已登记');
    return registration(result);
  }

  /** Single writer of registration generations. All callers are in the
   * same BEGIN IMMEDIATE as admission and any related allocation/proof.
   * Even interruption of an already disabled intent invalidates old work. */
  private advance(current:PluginRegistration,change:LifecycleChange) {
    const desired=change.kind==='intent_changed'?change.desiredState:
      change.kind==='upgrade_interrupted'?'disabled':current.desiredState;
    const rotate=change.kind!=='config_changed'||change.upstreamChanged||current.manifest.runtime.kind==='container';
    const stopped=change.kind==='resource_bound'||change.kind==='resource_rotated'||
      change.kind==='release_switched'||change.kind==='portable_restored';
    const revision='revision' in change?change.revision:null;
    const target=change.kind==='release_switched'?change.target:undefined;
    if(change.kind==='restart_requested'){
      if(current.desiredState!=='enabled')throw new Fault(409,'请先启用插件');
      if(current.manifest.runtime.kind!=='container')throw new Fault(409,'远程插件进程由部署方管理');
    }
    if(stopped&&current.desiredState!=='disabled')throw new Fault(409,'此操作要求插件已停用');
    if(target&&target.id!==current.manifest.id)throw new Fault(409,'切换目标与当前插件身份不一致');
    const updatedAt=nextPluginUpdate(current.updatedAt);
    // v19 advances config_revision on a generation change; a remote
    // metadata-only edit must only invalidate the editor snapshot.
    const updated=this.db.prepare(`UPDATE mcp_plugins
      SET desired_state=?, manifest=COALESCE(?,manifest), updated_at=?,
          runtime_revision=runtime_revision+?, config_revision=config_revision+?
      WHERE id=? AND runtime_owner=? AND config_revision=?
        AND (? IS NULL OR runtime_revision=?)
        AND (?=0 OR (desired_state='disabled' AND container_daemon IS NULL))
      RETURNING runtime_revision`)
      .get(desired,target?JSON.stringify(target):null,updatedAt,Number(rotate),Number(!rotate),
        current.manifest.id,current.owner,current.configRevision,revision,revision,Number(stopped));
    if(!updated){
      if(revision!==null)throw new Fault(409,'插件运行状态已变更');
      throw new Fault(412,'插件已被修改或重新登记，请重新加载后再提交');
    }
    if(change.kind!=='intent_changed'){
      const detail=change.kind==='portable_restored'?change.createdAt:
        change.kind==='upgrade_interrupted'?change.operationId:target?.version??null;
      this.db.prepare('INSERT INTO mcp_plugin_events(plugin_id,runtime_owner,runtime_revision,event,detail) VALUES(?,?,?,?,?)')
        .run(current.manifest.id,current.owner,updated.runtime_revision,change.kind,detail);
    }
    return updatedAt;
  }

  applyEdit(current:PluginRegistration,change:PluginEdit) {
    assertPluginEdit(this.db,current.manifest.id,current);
    this.advance(current,change);
  }

  switchRelease(record:PluginRuntimeRecord,target:PluginManifest,operation?:UpgradeOperation) {
    const {id,version}=record.registration.manifest;
    if(operation)operation.assertSwitch(this.db,id,record.owner,version,target.version);
    else assertPluginEdit(this.db,id,record.registration);
    return this.advance(record.registration,{kind:'release_switched',revision:record.revision,target});
  }

  restorePortable(record:PluginRuntimeRecord,source:string,daemon:string,managedCount:number,createdAt:string){
    assertPluginEdit(this.db,record.registration.manifest.id,record.registration);
    const updated=this.db.prepare("UPDATE mcp_plugin_resources SET daemon=? WHERE runtime_owner=? AND mode='managed' AND daemon=?")
      .run(daemon,record.owner,source);
    if(Number(updated.changes)!==managedCount)throw new Fault(409,'恢复过程中资源登记发生变化');
    this.advance(record.registration,{kind:'portable_restored',revision:record.revision,createdAt});
  }

  interrupt(operation:UpgradeOperation){
    const registration=this.get(operation.id);
    operation.ensure(this.db);
    this.advance(registration,{kind:'upgrade_interrupted',operationId:operation.operationId});
  }

  setDesiredState(id:string,desiredState:PluginDesiredState,expected?:PluginPrecondition,operation?:UpgradeOperation){
    if(expected)assertPluginEdit(this.db,id,expected);
    const current=this.get(id);
    if(operation)operation.assertIntent(this.db,id,current.owner,desiredState);
    else if(!expected)assertPluginEdit(this.db,id,current);
    if(current.desiredState===desiredState)return current;
    this.advance(current,{kind:'intent_changed',desiredState});
    return this.get(id);
  }

  restart(id:string,expected?:PluginPrecondition) {
    if(expected)assertPluginEdit(this.db,id,expected);
    const current=this.get(id);
    if(!expected)assertPluginEdit(this.db,id,current);
    this.advance(current,{kind:'restart_requested'});
    return this.runtime(id);
  }

  unregister(id: string, owner?: string, revision?: number, expected?:PluginPrecondition) {
    if(expected)assertPluginEdit(this.db,id,expected);
    const current = this.runtime(id);
    if(!expected)assertPluginEdit(this.db,id,current.registration);
    if (current.registration.desiredState !== 'disabled') throw new Fault(409, '请先将插件的期望状态设为停用');
    if (current.containerDaemon || (owner !== undefined && (owner !== current.owner || revision !== current.revision))) {
      throw new Fault(409, '插件运行状态已变更，请确认停用完成后重试');
    }
    this.db.prepare('DELETE FROM mcp_plugins WHERE id=?').run(id);
  }
}
