import {randomBytes, randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import type {ControlGrant, ControlProduct} from '@mcp-suite/control-contracts';
import {isControlUuid} from '@mcp-suite/control-contracts';
import {isPluginId, type PluginManifest} from '@mcp-suite/control-contracts/plugin-manifest';
import {callCredential,checkCallGrant} from './plugin-call-grants.js';
import {digest, Fault, nameOf} from './model.js';

export type GatewayRegistration = {
  manifest: PluginManifest & {legacyProduct?: unknown};
  desiredState: string;
  createdAt: string;
  updatedAt: string;
};

export interface PluginAccessStore {
  pluginAccessRead<T>(fn: (db: DatabaseSync) => T): T;
  pluginAccessWrite<T>(fn: (db: DatabaseSync) => T): T;
  getPlugin(id: string): GatewayRegistration;
  listPlugins(): GatewayRegistration[];
  authorize(product: ControlProduct, raw: string): Promise<ControlGrant | null>;
}

const prefix = 'mcpplug_';
const keyColumns = 'id,name,key_hint,created_at,revoked_at,space_id';
export const MAX_PLUGIN_GRANTS = 32;

function grantsFor(db: DatabaseSync, id: string) {
  return db.prepare('SELECT plugin_id FROM mcp_plugin_key_grants WHERE key_id=? ORDER BY plugin_id')
    .all(id).map(row => String(row.plugin_id));
}

export function pluginKeys(store: PluginAccessStore) {
  return store.pluginAccessRead(db => db.prepare('SELECT ' + keyColumns + ' FROM mcp_plugin_keys WHERE space_id IS NOT NULL ORDER BY created_at,id')
    .all().map(row => ({
      id: String(row.id),
      name: String(row.name),
      spaceId: String(row.space_id),
      keyHint: String(row.key_hint),
      createdAt: String(row.created_at),
      enabled: row.revoked_at === null,
      revokedAt: row.revoked_at === null ? null : String(row.revoked_at),
      grants: grantsFor(db, String(row.id)),
    })));
}

export function issuePluginKey(store: PluginAccessStore, name: unknown, grants: unknown, requestedSpace?:unknown) {
  const label = nameOf(name);
  if (!Array.isArray(grants) || grants.length < 1 || grants.length > MAX_PLUGIN_GRANTS ||
      !grants.every(isPluginId) || new Set(grants).size !== grants.length) {
    throw new Fault(400, '无效的插件授权');
  }
  if(requestedSpace!==undefined&&!isControlUuid(requestedSpace))throw new Fault(400,'无效的 Space ID');
  return store.pluginAccessWrite(db => {
    // Use the registration and grant tables in the same write transaction.
    const capability = db.prepare(`
      SELECT 1 FROM mcp_plugins AS p, json_each(p.manifest,'$.capabilities') AS c
      WHERE p.id=? AND c.value IN ('mcp','app') LIMIT 1
    `);
    for (const id of grants) {
      if (!capability.get(id)) throw new Fault(400, '授权包含未登记或未声明能力的插件');
    }
    const createdAt=new Date().toISOString();
    const spaceId=typeof requestedSpace==='string'?requestedSpace.toLowerCase():randomUUID();
    if(requestedSpace===undefined)db.prepare('INSERT INTO mcp_control_spaces(id,name,created_at) VALUES (?,?,?)').run(spaceId,label,createdAt);
    else if(!db.prepare('SELECT 1 FROM mcp_control_spaces WHERE id=?').get(spaceId))throw new Fault(404,'Space 不存在');
    const key = prefix + randomBytes(32).toString('base64url');
    const record = {
      id: randomUUID(),
      name: label,
      keyHint: prefix + '••••' + key.slice(-4),
      createdAt,
      spaceId,
      enabled: true,
      revokedAt: null,
      grants: [...grants].sort(),
    };
    db.prepare('INSERT INTO mcp_plugin_keys(id,name,key_hash,key_hint,created_at,space_id) VALUES (?,?,?,?,?,?)')
      .run(record.id, record.name, digest(key), record.keyHint, record.createdAt,record.spaceId);
    const insert = db.prepare('INSERT INTO mcp_plugin_key_grants(key_id,plugin_id) VALUES (?,?)');
    for (const id of record.grants) insert.run(record.id, id);
    return {key, record};
  });
}

export function revokePluginKey(store: PluginAccessStore, id: unknown) {
  if (!isControlUuid(id)) throw new Fault(400, '无效的 Key ID');
  const keyId = id.toLowerCase();
  return store.pluginAccessWrite(db => {
    const result = db.prepare('UPDATE mcp_plugin_keys SET revoked_at=coalesce(revoked_at,?) WHERE id=?')
      .run(new Date().toISOString(), keyId);
    if (!result.changes) throw new Fault(404, 'Key 不存在');
    return {id: keyId, enabled: false};
  });
}

export type GatewayCredential =
  | {kind: 'plugin'; id: string; hash: string; grants: ReadonlySet<string>; spaceId?:string; sourceId?:string;tools?:ReadonlySet<string>}
  | {kind: 'legacy'; id: string; raw: string};

export function gatewayCredential(store: PluginAccessStore, header: string | undefined): GatewayCredential {
  const raw = /^Bearer ([A-Za-z0-9_-]{1,128})$/i.exec(header ?? '')?.[1];
  if(raw?.startsWith('mcpcall_')){const credential=callCredential(store,raw);if(credential)return credential;}
  if (raw?.startsWith(prefix)) {
    const hash = digest(raw);
    const access = store.pluginAccessRead(db => {
      const row = db.prepare('SELECT id,space_id FROM mcp_plugin_keys WHERE key_hash=? AND revoked_at IS NULL AND space_id IS NOT NULL').get(hash);
      if (!row) return null;
      const id = String(row.id);
      return {kind: 'plugin' as const, id, hash, spaceId:String(row.space_id), grants: new Set(grantsFor(db, id))};
    });
    if (access) return access;
  }
  if (raw && /^(?:mcpctl_|modra_sk_)/.test(raw)) return {kind: 'legacy', id: digest(raw), raw};
  throw new Fault(401, '插件 API Key 无效');
}

export function hasPluginGrant(store: PluginAccessStore, credential: Extract<GatewayCredential, {kind: 'plugin'}>, id: string) {
  if(credential.sourceId)return checkCallGrant(store,{...credential,sourceId:credential.sourceId},id);
  return store.pluginAccessRead(db => Boolean(db.prepare(`
    SELECT 1 FROM mcp_plugin_keys AS k JOIN mcp_plugin_key_grants AS g ON g.key_id=k.id
    WHERE k.id=? AND k.key_hash=? AND k.revoked_at IS NULL AND k.space_id=? AND g.plugin_id=?
  `).get(credential.id, credential.hash, credential.spaceId??'',id)));
}
