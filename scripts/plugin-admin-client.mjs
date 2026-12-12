import {pluginManagementTag} from '../packages/plugin-sdk/src/index.mjs';
import {isDeepStrictEqual} from 'node:util';
import {setTimeout as sleep} from 'node:timers/promises';

const plugins = '/api/admin/plugins';
const ready = new Set(['ready', 'running']);

function endpoint(value, variable) {
  const url = typeof value === 'string' && URL.canParse(value) && new URL(value);
  if (!url || value.length > 2048 || !/^https?:\/\/[^/@%]+(?:\/|$)/i.test(value) ||
      /[\\\s\u0000-\u001f\u007f?#]/.test(value) || url.hostname.endsWith('.invalid')) {
    throw new Error(`${variable} 必须是实际的 HTTP(S) URL，且不含凭据、查询或片段`);
  }
  return url;
}

export function adminClient(base, token) {
  const url = endpoint(base, 'MCP_PLUGIN_CONTROL_URL');
  if (!['127.0.0.1', '[::1]'].includes(url.hostname) ||
      url.pathname !== '/' || !url.port) {
    throw new Error('MCP_PLUGIN_CONTROL_URL 须显式指定 loopback 控制面地址和端口');
  }
  if (!token) throw new Error('请设置 MCP_CONTROL_ADMIN_TOKEN');
  return async (path, method = 'GET', body, accepted = [], expected) => {
    const res = await fetch(url.origin + path, {
      method, redirect: 'error', signal: AbortSignal.timeout(5_000),
      headers: {...(expected && {'If-Match':pluginManagementTag(expected)}), authorization: `Bearer ${token}`, ...(body !== undefined && {'content-type': 'application/json'})},
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = await res.json().catch(() => undefined);
    if (!res.ok && !accepted.includes(res.status)) {
      throw new Error(`${method} ${path} 返回 HTTP ${res.status}${typeof json?.error === 'string' ? ` (${json.error})` : ''}`);
    }
    return {status: res.status, json};
  };
}

export async function listPlugins(admin) {
  const {json} = await admin(plugins);
  const records = json?.records ?? json;
  if (!Array.isArray(records)) throw new Error('插件列表响应缺少 records');
  return records;
}

export async function registerPlugin(admin, manifest) {
  const find = async () => (await listPlugins(admin)).find(record => record.manifest.id === manifest.id);
  let record = await find();
  const created = !record && await admin(plugins, 'POST', manifest, [409]);
  if (created?.status === 201) record = created.json;
  if (!record) record = await find();
  if (!record || !isDeepStrictEqual(record.manifest, manifest)) {
    throw new Error(`${manifest.id} manifest 与已注册版本不一致，请保留现有记录并检查差异`);
  }
  return record;
}

export async function setPluginState(admin, id, desiredState, expected) {
  const snapshot=expected??(await admin(plugins+'/'+id)).json;
  return (await admin(`${plugins}/${id}/desired-state`, 'PUT', {desiredState}, [], snapshot)).json;
}

export async function waitForPlugin(admin, id, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let record;
  do {
    record = (await listPlugins(admin)).find(item => item.manifest.id === id);
    if (!record) throw new Error(`${id} 未注册`);
    if (record.desiredState === 'enabled' && ready.has(record.observedState)) return record;
    await sleep(250);
  } while (Date.now() < deadline);
  throw new Error(`${id} 未进入 ready/running (desiredState=${record.desiredState}, observedState=${record.observedState})`);
}
