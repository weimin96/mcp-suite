import {createCipheriv,createDecipheriv,randomBytes} from 'node:crypto';
import {
  isPluginConfigValue, PLUGIN_UPSTREAM_TOKEN_KEY,
  type PluginConfigField, type PluginConfigValue,
} from '@mcp-suite/control-contracts/plugin-manifest';
import type {DatabaseSync} from 'node:sqlite';
import type {Store} from './db.js';
import {Fault} from './model.js';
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
  constructor(private readonly store: Store, private readonly key?: Buffer) {}

  private masterKey() {
    if (!this.key) throw new Fault(503, '未配置 MCP_CONTROL_PLUGIN_MASTER_KEY');
    return this.key;
  }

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
    const fields = new PluginRepository(db).get(id).manifest.config ?? [];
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
    return {values, secrets};
  }

  get(id: string) {
    return this.store.pluginAccessRead(db => this.view(db, id));
  }

  update(id: string, body: unknown) {
    const patch = configPatch(body);
    return this.store.pluginAccessWrite(db => {
      const {registration: {manifest, updatedAt}, owner} = new PluginRepository(db).runtime(id);
      const fields = new Map(manifest.config?.map(field => [field.key, field]));
      const stored = rows(db, id);
      let changed = false;
      for (const [key, value] of Object.entries(patch)) {
        const field = fields.get(key);
        if (!field) throw new Fault(400, '提交包含未声明的配置键');
        const previous = stored.get(key);
        if (value === null) {
          if (field.required) throw new Fault(400, '必填配置不可清除');
          changed = db.prepare('DELETE FROM mcp_plugin_config WHERE plugin_id=? AND key=?').run(id,key).changes !== 0 || changed;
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
      }
      if (changed && (manifest.runtime.kind === 'container' || Object.hasOwn(patch, PLUGIN_UPSTREAM_TOKEN_KEY))) {
        db.prepare('UPDATE mcp_plugins SET runtime_revision=runtime_revision+1,updated_at=? WHERE id=?')
          .run(nextPluginUpdate(updatedAt), id);
      }
      return this.view(db, id);
    });
  }

  runtime(id: string) {
    return this.store.pluginAccessRead(db => {
      const {registration: {manifest}, owner} = new PluginRepository(db).runtime(id);
      const stored = rows(db, id);
      const env: Record<string, string> = Object.create(null);
      const fields = manifest.config ?? [];
      const tokenField = fields.find(field => field.key === PLUGIN_UPSTREAM_TOKEN_KEY && field.type === 'secret');
      for (const field of fields) {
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
      return {env, upstreamToken: tokenField && env[tokenField.key]};
    });
  }
}
