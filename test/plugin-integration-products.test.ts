import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {validatePluginManifest} from '../packages/control-contracts/src/plugin-manifest.ts';
import {Store} from '../apps/control-plane/src/db.ts';
import {adminClient, productManifest, registerPlugin, setPluginState} from '../scripts/register-product-plugins.mjs';

const products = ['modra', 'cesium', 'openlayers'] as const;

test('三产品 manifest 可注册到同一个控制面，登记、重跑和停用保持旧 Space 与 Key', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'plugin-product-integration-'));
  const store = new Store(join(scratch, 'control.sqlite'));
  try {
    await store.init();
    const legacy = await store.create('现有三产品 Key', [...products]);
    const spacesBefore = await store.listSpaces();
    const keysBefore = await store.list();
    let writes = 0;
    // Wire the registration client to the real SQLite Store for an offline check.
    // HTTP status, health reconciliation and MCP forwarding have a separate live gate.
    const admin = async (_path: string, method = 'GET', body?: unknown) => {
      if (method === 'GET') return {status: 200, json: {records: store.listPlugins()}};
      if (method === 'POST') {
        writes++;
        return {status: 201, json: store.registerPlugin(validatePluginManifest(body))};
      }
      throw new Error('Unexpected method: ' + method);
    };
    for (const product of products) {
      const prefix = 'MCP_PLUGIN_' + product.toUpperCase();
      const mcp = `https://${product}-runtime.example.com/mcp`;
      const env = {
        [prefix + '_MCP_URL']: mcp,
        [prefix + '_APP_URL']: `https://${product}-viewer.example.com/`,
        [prefix + '_HEALTH_URL']: `https://${product}-probe.example.com/ready`,
      };
      const manifest = await productManifest(product, env);
      const id = `product.${product}`;
      assert.equal(manifest.id, id);
      assert.deepEqual(manifest.capabilities, ['mcp', 'app']);
      assert.equal(manifest.runtime.url, mcp);
      assert.deepEqual(validatePluginManifest(manifest), manifest);
      const created = await registerPlugin(admin, manifest);
      assert.equal(created.desiredState, 'disabled');
      assert.deepEqual(await registerPlugin(admin, manifest), created);
      await assert.rejects(registerPlugin(admin, {...manifest, version: '2.0.0'}), /manifest.*不一致/);
      store.setPluginDesiredState(id, 'enabled');
      assert.equal((await registerPlugin(admin, manifest)).desiredState, 'enabled');
      const rollbackAdmin = async (path: string, method: string, body: {desiredState: 'disabled'}) => {
        assert.equal(path, `/api/admin/plugins/${id}/desired-state`);
        assert.equal(method, 'PUT');
        return {status: 200, json: store.setPluginDesiredState(id, body.desiredState)};
      };
      const disabled = await setPluginState(rollbackAdmin, id, 'disabled');
      assert.equal(disabled.desiredState, 'disabled');
      assert.deepEqual(await setPluginState(rollbackAdmin, id, 'disabled'), disabled);
      assert.ok(await store.authorize(product, legacy.key), `${product} 原 Key 仍可授权`);
    }
    assert.equal(store.listPlugins().length, 3);
    assert.equal(writes, 3);
    assert.deepEqual(await store.listSpaces(), spacesBefore);
    assert.deepEqual(await store.list(), keysBefore);
  } finally {
    await store.close();
    await rm(scratch, {recursive: true, force: true});
  }
});

test('渲染拒绝缺失及带凭据的地址，管理客户端拒绝非 loopback 目标', async () => {
  await assert.rejects(productManifest('modra', {}), /MCP_PLUGIN_MODRA_MCP_URL/);
  await assert.rejects(productManifest('modra', {MCP_PLUGIN_MODRA_MCP_URL: 'https://user@localhost/mcp'}), /凭据/);
  assert.throws(() => adminClient('https://control.example.com:8443', 'test-only'), /loopback/);
});
