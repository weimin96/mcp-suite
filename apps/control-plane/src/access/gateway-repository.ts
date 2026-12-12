import type {DatabaseSync} from 'node:sqlite';
import {MAX_PLUGIN_GRANTS, type GatewayCredential, type GatewayRegistration} from '../plugin-access.js';
import {Fault} from '../model.js';

type PluginKey = Extract<GatewayCredential, {kind: 'plugin'}>;
const activeKey = 'k.id=? AND k.key_hash=? AND k.space_id=? AND k.revoked_at IS NULL';
const bindings = (key: PluginKey) => [key.id, key.hash, key.spaceId ?? ''];

export class GatewayRepository {
  constructor(private readonly db: DatabaseSync) {}

  candidates(credential: PluginKey) {
    const rows = this.db.prepare(`
      SELECT p.manifest FROM mcp_plugin_keys k
      JOIN mcp_plugin_key_grants g ON g.key_id=k.id
      JOIN mcp_plugins p ON p.id=g.plugin_id
      WHERE ${activeKey} AND p.desired_state='enabled'
      ORDER BY p.id LIMIT ?
    `).all(...bindings(credential), MAX_PLUGIN_GRANTS + 1);
    if (rows.length > MAX_PLUGIN_GRANTS) throw new Fault(403, '插件授权数量超限');
    return rows.map(row => JSON.parse(String(row.manifest)) as GatewayRegistration['manifest']);
  }

  // Fetch the grant, Space binding, manifest and generation together. Service
  // leases and legacy credentials have their own authorities, not a key row.
  generation(id: string, key?: PluginKey) {
    const row = this.db.prepare(`
      SELECT p.manifest,p.desired_state,p.runtime_owner,p.runtime_revision
      FROM mcp_plugins p WHERE p.id=?${key ? `
        AND EXISTS (SELECT 1 FROM mcp_plugin_keys k
          JOIN mcp_plugin_key_grants g ON g.key_id=k.id
          WHERE ${activeKey} AND g.plugin_id=p.id)` : ''}
    `).get(id, ...(key ? bindings(key) : []));
    if (!row) {
      if (key) throw new Fault(403, '插件授权未通过');
      throw new Fault(404, '插件登记不存在');
    }
    const manifest = JSON.parse(String(row.manifest)) as GatewayRegistration['manifest'];
    if (manifest.id !== id) throw new Fault(503, '插件登记已变更');
    const owner = String(row.runtime_owner), revision = Number(row.runtime_revision);
    return {manifest, desiredState: String(row.desired_state), owner, revision, version: JSON.stringify([owner, revision])};
  }
}
