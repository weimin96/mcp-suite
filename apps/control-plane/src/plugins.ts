import {randomBytes} from 'node:crypto';
import type {DatabaseSync, SQLOutputValue} from 'node:sqlite';
import type {PluginDesiredState, PluginManifest, PluginRegistration} from '@mcp-suite/control-contracts/plugin-manifest';
import {Fault} from './model.js';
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

type PluginEdit=
  | {kind:'intent_changed';desiredState:PluginDesiredState}
  | {kind:'config_changed';upstreamChanged:boolean}
  | {kind:'resource_bound'|'resource_rotated'|'restart_requested'};

export class PluginRepository {
  constructor(private readonly db: DatabaseSync) {}

  list() {
    return this.db.prepare(SELECT_REGISTRATION + ' ORDER BY id').all().map(registration);
  }

  get(id: string) {
    const row = this.db.prepare(SELECT_REGISTRATION + ' WHERE id=?').get(id);
    if (!row) throw new Fault(404, '插件登记不存在');
    return registration(row);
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
    `).run(daemon, id, owner, revision).changes === 1;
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

  /** Single generation policy for ordinary management operations. The
   * snapshot is read and advanced in the caller's write transaction; release
   * changes and recovery additionally have their own operation fences. */
  applyEdit(current:PluginRegistration,change:PluginEdit) {
    const desired=change.kind==='intent_changed'?change.desiredState:current.desiredState;
    const rotate=change.kind!=='config_changed'||change.upstreamChanged||current.manifest.runtime.kind==='container';
    if(change.kind==='restart_requested'){
      if(current.desiredState!=='enabled')throw new Fault(409,'请先启用插件');
      if(current.manifest.runtime.kind!=='container')throw new Fault(409,'远程插件进程由部署方管理');
    }
    if((change.kind==='resource_bound'||change.kind==='resource_rotated')&&current.desiredState!=='disabled'){
      throw new Fault(409,'资源修改需要先停用插件');
    }
    // A runtime change advances config_revision via the v19 DB trigger.
    // Editing a remote, non-runtime value advances just the editor snapshot.
    const updated=this.db.prepare(`UPDATE mcp_plugins
      SET desired_state=?, updated_at=?, runtime_revision=runtime_revision+?, config_revision=config_revision+?
      WHERE id=? AND runtime_owner=? AND config_revision=? RETURNING runtime_revision`)
      .get(desired,nextPluginUpdate(current.updatedAt),Number(rotate),Number(!rotate),
        current.manifest.id,current.owner,current.configRevision);
    if(!updated)throw new Fault(412,'插件已被修改或重新登记，请重新加载后再提交');
    if(change.kind!=='intent_changed'){
      this.db.prepare('INSERT INTO mcp_plugin_events(plugin_id,runtime_owner,runtime_revision,event) VALUES(?,?,?,?)')
        .run(current.manifest.id,current.owner,updated.runtime_revision,change.kind);
    }
  }

  setDesiredState(id: string, desiredState: PluginDesiredState, expected?:PluginPrecondition) {
    if(expected)assertPluginEdit(this.db,id,expected);
    const current = this.get(id);
    if (current.desiredState === desiredState) return current;
    this.applyEdit(current,{kind:'intent_changed',desiredState});
    return this.get(id);
  }

  restart(id: string, expected?:PluginPrecondition) {
    if(expected)assertPluginEdit(this.db,id,expected);
    this.applyEdit(this.get(id),{kind:'restart_requested'});
    return this.runtime(id);
  }

  unregister(id: string, owner?: string, revision?: number, expected?:PluginPrecondition) {
    if(expected)assertPluginEdit(this.db,id,expected);
    const current = this.runtime(id);
    if (current.registration.desiredState !== 'disabled') throw new Fault(409, '请先将插件的期望状态设为停用');
    if (current.containerDaemon || (owner !== undefined && (owner !== current.owner || revision !== current.revision))) {
      throw new Fault(409, '插件运行状态已变更，请确认停用完成后重试');
    }
    this.db.prepare('DELETE FROM mcp_plugins WHERE id=?').run(id);
  }
}
