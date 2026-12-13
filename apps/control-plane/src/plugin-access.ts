import {randomBytes, randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import type {ControlGrant, ControlProduct} from '@mcp-suite/control-contracts';
import {isControlUuid} from '@mcp-suite/control-contracts';
import {isPluginId, type PluginManifest} from '@mcp-suite/control-contracts/plugin-manifest';
import {callCredential,checkCallGrant} from './plugin-call-grants.js';
import {CredentialRepository} from './access/credential-repository.js';
import type {ListWindow} from './list-window.js';
import {assertPluginEdit, parsePluginManagementTag, type PluginPrecondition} from './plugin-preconditions.js';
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
export const MAX_PLUGIN_GRANTS = 32;

export function pluginKeys(store: PluginAccessStore, page?: ListWindow) {
  return store.pluginAccessRead(db => new CredentialRepository(db).list(page));
}

type GrantTarget = {id:string; expected?:PluginPrecondition};

// Non-interactive callers may explicitly target current IDs. A selection from
// an admin list is a set of snapshots. Never downgrade a malformed/mixed set
// to the unversioned path, or grant the successful subset of a stale set.
function grantTargets(grants:unknown):GrantTarget[] {
  const invalid=()=>new Fault(400, '无效的插件授权');
  if(!Array.isArray(grants)||!grants.length||grants.length>MAX_PLUGIN_GRANTS)throw invalid();
  const targets:GrantTarget[]=grants.every(isPluginId)?grants.map(id=>({id})):grants.map(item=>{
    if(!item||typeof item!=='object'||Array.isArray(item)||Object.keys(item).length!==2||
      !Object.hasOwn(item,'etag')||!Object.hasOwn(item,'id')||!isPluginId(item.id))throw invalid();
    return {id:item.id,expected:parsePluginManagementTag(item.etag,'grants.etag')};
  });
  if(new Set(targets.map(target=>target.id)).size!==targets.length)throw invalid();
  return targets;
}

export function issuePluginKey(store: PluginAccessStore, name: unknown, grants: unknown, requestedSpace?:unknown) {
  const label = nameOf(name);
  const targets=grantTargets(grants);
  if(requestedSpace!==undefined&&!isControlUuid(requestedSpace))throw new Fault(400,'无效的 Space ID');
  return store.pluginAccessWrite(db => {
    for(const {id,expected} of targets)if(expected)assertPluginEdit(db,id,expected);
    const createdAt=new Date().toISOString();
    const spaceId=typeof requestedSpace==='string'?requestedSpace.toLowerCase():randomUUID();
    const key = prefix + randomBytes(32).toString('base64url');
    const record = {
      id: randomUUID(),
      name: label,
      keyHint: prefix + '••••' + key.slice(-4),
      createdAt,
      spaceId,
      enabled: true,
      revokedAt: null,
      grants: targets.map(({id})=>id).sort(),
    };
    new CredentialRepository(db).issue(record, digest(key), requestedSpace === undefined);
    return {key, record};
  });
}

export function revokePluginKey(store: PluginAccessStore, id: unknown) {
  if (!isControlUuid(id)) throw new Fault(400, '无效的 Key ID');
  const keyId = id.toLowerCase();
  return store.pluginAccessWrite(db => {
    new CredentialRepository(db).revoke(keyId);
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
    const access = store.pluginAccessRead(db => new CredentialRepository(db).authenticate(hash, MAX_PLUGIN_GRANTS));
    if (access) return access;
  }
  if (raw && /^(?:mcpctl_|modra_sk_)/.test(raw)) return {kind: 'legacy', id: digest(raw), raw};
  throw new Fault(401, '插件 API Key 无效');
}

export function hasPluginGrant(store: PluginAccessStore, credential: Extract<GatewayCredential, {kind: 'plugin'}>, id: string) {
  if(credential.sourceId)return checkCallGrant(store,{...credential,sourceId:credential.sourceId},id);
  return store.pluginAccessRead(db => new CredentialRepository(db).granted(credential.id, credential.hash, credential.spaceId ?? '', id));
}
