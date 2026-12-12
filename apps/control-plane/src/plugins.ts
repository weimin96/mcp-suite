import type {DatabaseSync, SQLOutputValue} from 'node:sqlite';
import type {PluginDesiredState, PluginManifest, PluginRegistration} from '@mcp-suite/control-contracts/plugin-manifest';
import {Fault} from './model.js';

const SELECT_REGISTRATION = 'SELECT manifest, desired_state, created_at, updated_at FROM mcp_plugins';

function registration(row: Record<string, SQLOutputValue>): PluginRegistration {
  return {
    manifest: JSON.parse(row.manifest as string) as PluginManifest,
    desiredState: row.desired_state as PluginDesiredState,
    // This control plane has no plugin runtime manager or source of runtime observations.
    observedState: 'not_managed',
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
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

  register(manifest: PluginManifest) {
    const now = new Date().toISOString();
    const result = this.db.prepare(`
      INSERT INTO mcp_plugins (id,manifest,desired_state,created_at,updated_at)
      VALUES (?,?,'disabled',?,?) ON CONFLICT(id) DO NOTHING
      RETURNING manifest,desired_state,created_at,updated_at
    `).get(manifest.id, JSON.stringify(manifest), now, now);
    if (!result) throw new Fault(409, '此插件 ID 已登记');
    return registration(result);
  }

  setDesiredState(id: string, desiredState: PluginDesiredState) {
    const current = this.get(id);
    if (current.desiredState === desiredState) return current;
    const updatedAt = new Date().toISOString();
    this.db.prepare('UPDATE mcp_plugins SET desired_state=?,updated_at=? WHERE id=?').run(desiredState, updatedAt, id);
    return {...current, desiredState, updatedAt};
  }

  unregister(id: string) {
    const current = this.get(id);
    if (current.desiredState !== 'disabled') throw new Fault(409, '请先将插件的期望状态设为停用');
    this.db.prepare('DELETE FROM mcp_plugins WHERE id=?').run(id);
  }
}
