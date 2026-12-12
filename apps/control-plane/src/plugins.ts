import {randomBytes} from 'node:crypto';
import type {DatabaseSync, SQLOutputValue} from 'node:sqlite';
import type {PluginDesiredState, PluginManifest, PluginRegistration} from '@mcp-suite/control-contracts/plugin-manifest';
import {Fault} from './model.js';
import {assertPluginPrecondition,type PluginPrecondition} from './plugin-preconditions.js';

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

  setDesiredState(id: string, desiredState: PluginDesiredState, expected?:PluginPrecondition) {
    if(expected)assertPluginPrecondition(this.db,id,expected);
    const current = this.get(id);
    if (current.desiredState === desiredState) return current;
    const updatedAt = nextPluginUpdate(current.updatedAt);
    this.db.prepare('UPDATE mcp_plugins SET desired_state=?,updated_at=?,runtime_revision=runtime_revision+1 WHERE id=?').run(desiredState, updatedAt, id);
    return this.get(id);
  }

  restart(id: string, expected?:PluginPrecondition) {
    if(expected)assertPluginPrecondition(this.db,id,expected);
    const {manifest, desiredState, updatedAt} = this.get(id);
    if (desiredState !== 'enabled') throw new Fault(409, '请先启用插件');
    if (manifest.runtime.kind !== 'container') throw new Fault(409, '远程插件进程由部署方管理');
    this.db.prepare('UPDATE mcp_plugins SET runtime_revision=runtime_revision+1, updated_at=? WHERE id=?')
      .run(nextPluginUpdate(updatedAt), id);
    return this.runtime(id);
  }

  unregister(id: string, owner?: string, revision?: number, expected?:PluginPrecondition) {
    if(expected)assertPluginPrecondition(this.db,id,expected);
    const current = this.runtime(id);
    if (current.registration.desiredState !== 'disabled') throw new Fault(409, '请先将插件的期望状态设为停用');
    if (current.containerDaemon || (owner !== undefined && (owner !== current.owner || revision !== current.revision))) {
      throw new Fault(409, '插件运行状态已变更，请确认停用完成后重试');
    }
    this.db.prepare('DELETE FROM mcp_plugins WHERE id=?').run(id);
  }
}
