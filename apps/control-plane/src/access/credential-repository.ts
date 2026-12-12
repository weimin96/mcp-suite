import type {DatabaseSync} from 'node:sqlite';
import {pageBindings, type ListWindow} from '../list-window.js';
import {Fault} from '../model.js';

type IssuedKey = {
  id: string; name: string; keyHint: string; createdAt: string; spaceId: string; grants: string[];
};

export class CredentialRepository {
  constructor(private readonly db: DatabaseSync) {}

  list(page?: ListWindow) {
    // Page keys *before* joining grants. A single multi-grant key cannot be
    // split between pages, and a cascaded last grant still leaves a visible key.
    const rows = this.db.prepare(`
      SELECT k.*, g.plugin_id FROM (
        SELECT id,name,key_hint,created_at,revoked_at,space_id FROM mcp_plugin_keys
        WHERE space_id IS NOT NULL ORDER BY created_at,id LIMIT ? OFFSET ?
      ) k LEFT JOIN mcp_plugin_key_grants g ON g.key_id=k.id
      ORDER BY k.created_at,k.id,g.plugin_id
    `).iterate(...pageBindings(page));
    const keys: (IssuedKey & {enabled: boolean; revokedAt: string | null})[] = [];
    for (const row of rows) {
      let key = keys.at(-1);
      if (!key || key.id !== row.id) {
        key = {
          id: String(row.id), name: String(row.name), spaceId: String(row.space_id),
          keyHint: String(row.key_hint), createdAt: String(row.created_at),
          enabled: row.revoked_at === null, revokedAt: row.revoked_at === null ? null : String(row.revoked_at),
          grants: [],
        };
        keys.push(key);
      }
      if (row.plugin_id !== null) key.grants.push(String(row.plugin_id));
    }
    return keys;
  }

  issue(record: IssuedKey, hash: string, newSpace: boolean) {
    const capability = this.db.prepare(`
      SELECT 1 FROM mcp_plugins AS p, json_each(p.manifest,'$.capabilities') AS c
      WHERE p.id=? AND c.value IN ('mcp','app') LIMIT 1
    `);
    for (const id of record.grants) {
      if (!capability.get(id)) throw new Fault(400, '授权包含未登记或未声明能力的插件');
    }
    if (newSpace) {
      this.db.prepare('INSERT INTO mcp_control_spaces(id,name,created_at) VALUES (?,?,?)')
        .run(record.spaceId, record.name, record.createdAt);
    } else if (!this.db.prepare('SELECT 1 FROM mcp_control_spaces WHERE id=?').get(record.spaceId)) {
      throw new Fault(404, 'Space 不存在');
    }
    this.db.prepare('INSERT INTO mcp_plugin_keys(id,name,key_hash,key_hint,created_at,space_id) VALUES (?,?,?,?,?,?)')
      .run(record.id, record.name, hash, record.keyHint, record.createdAt, record.spaceId);
    const insert = this.db.prepare('INSERT INTO mcp_plugin_key_grants(key_id,plugin_id) VALUES (?,?)');
    for (const id of record.grants) insert.run(record.id, id);
  }

  revoke(id: string) {
    const result = this.db.prepare('UPDATE mcp_plugin_keys SET revoked_at=coalesce(revoked_at,?) WHERE id=?')
      .run(new Date().toISOString(), id);
    if (!result.changes) throw new Fault(404, 'Key 不存在');
  }

  authenticate(hash: string, maxGrants: number) {
    const rows = this.db.prepare(`
      SELECT k.id,k.space_id,g.plugin_id FROM mcp_plugin_keys k
      LEFT JOIN mcp_plugin_key_grants g ON g.key_id=k.id
      WHERE k.key_hash=? AND k.revoked_at IS NULL AND k.space_id IS NOT NULL
      ORDER BY g.plugin_id LIMIT ?
    `).all(hash, maxGrants + 1);
    if (!rows.length || rows.length > maxGrants) return null;
    return {
      kind: 'plugin' as const, id: String(rows[0].id), hash, spaceId: String(rows[0].space_id),
      grants: new Set(rows.filter(row => row.plugin_id !== null).map(row => String(row.plugin_id))),
    };
  }

  granted(keyId: string, hash: string, spaceId: string, id: string) {
    return Boolean(this.db.prepare(`
      SELECT 1 FROM mcp_plugin_keys AS k JOIN mcp_plugin_key_grants AS g ON g.key_id=k.id
      WHERE k.id=? AND k.key_hash=? AND k.revoked_at IS NULL AND k.space_id=? AND g.plugin_id=?
    `).get(keyId, hash, spaceId, id));
  }
}
