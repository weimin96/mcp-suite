import {isDeepStrictEqual} from 'node:util';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {setTimeout as sleep} from 'node:timers/promises';

const products = ['modra', 'cesium', 'openlayers'];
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

export async function productManifest(product, env) {
  if (!products.includes(product)) throw new Error('未知产品');
  const example = new URL(`../apps/control-plane/plugins/${product}.json`, import.meta.url);
  const manifest = JSON.parse(await readFile(example, 'utf8'));
  const prefix = `MCP_PLUGIN_${product.toUpperCase()}`;
  for (const [field, suffix] of Object.entries({url: 'MCP_URL', appUrl: 'APP_URL', healthUrl: 'HEALTH_URL'})) {
    const variable = `${prefix}_${suffix}`;
    const url = endpoint(env[variable], variable);
    if (field === 'url' && !url.pathname.endsWith('/mcp')) throw new Error(`${variable} 路径须以 /mcp 结尾`);
    manifest.runtime[field] = env[variable];
  }
  return manifest;
}

export function adminClient(base, token) {
  const url = endpoint(base, 'MCP_PLUGIN_CONTROL_URL');
  if (!['127.0.0.1', '[::1]'].includes(url.hostname) ||
      url.pathname !== '/' || !url.port) {
    throw new Error('MCP_PLUGIN_CONTROL_URL 须显式指定 loopback 控制面地址和端口');
  }
  if (!token) throw new Error('请设置 MCP_CONTROL_ADMIN_TOKEN');
  return async (path, method = 'GET', body, accepted = []) => {
    const res = await fetch(url.origin + path, {
      method, redirect: 'error', signal: AbortSignal.timeout(5_000),
      headers: {authorization: `Bearer ${token}`, ...(body !== undefined && {'content-type': 'application/json'})},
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

export async function setPluginState(admin, id, desiredState) {
  return (await admin(`${plugins}/${id}/desired-state`, 'PUT', {desiredState})).json;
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

async function main([action, product, ...extra], env) {
  if (extra.length || !products.includes(product) ||
      !['render', 'register', 'enable', 'verify', 'rollback'].includes(action)) {
    throw new Error('用法 node scripts/register-product-plugins.mjs <render|register|enable|verify|rollback> <modra|cesium|openlayers>');
  }
  const manifest = action === 'rollback' ? undefined : await productManifest(product, env);
  if (action === 'render') {
    console.log(JSON.stringify(manifest, null, 2));
    return;
  }
  const admin = adminClient(env.MCP_PLUGIN_CONTROL_URL, env.MCP_CONTROL_ADMIN_TOKEN);
  const id = `product.${product}`;
  let record = action === 'register'
    ? await registerPlugin(admin, manifest)
    : (await listPlugins(admin)).find(item => item.manifest.id === id);
  if (!record && action === 'rollback') {
    console.log(`${id} 未注册`);
    return;
  } else if (!record || (manifest && !isDeepStrictEqual(record.manifest, manifest))) {
    throw new Error(`${id} 未注册或 manifest 有差异`);
  }
  if (action === 'rollback' && record.desiredState !== 'disabled') {
    record = await setPluginState(admin, id, 'disabled');
    if (record.desiredState !== 'disabled') throw new Error(`${id} 回滚后仍未禁用`);
  }
  if (action === 'enable' && record.desiredState !== 'enabled') {
    record = await setPluginState(admin, id, 'enabled');
    if (record.desiredState !== 'enabled') throw new Error(`${id} 启用未生效`);
  }
  if (action === 'verify') {
    record = await waitForPlugin(admin, id);
    if (!isDeepStrictEqual(record.manifest, manifest)) throw new Error(`${id} 的 manifest 在验收期间发生变更`);
    const {json} = await admin(`${plugins}/${id}/application`);
    if (!json?.url || new URL(json.url).href !== new URL(manifest.runtime.appUrl).href) {
      throw new Error(`${id} 的应用入口与 manifest 不一致`);
    }
  }
  const {desiredState, observedState} = record;
  console.log(JSON.stringify({id, desiredState, observedState}));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main(process.argv.slice(2), process.env);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
