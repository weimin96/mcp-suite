import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {test} from 'node:test';
import {validatePluginManifest} from '@mcp-suite/control-contracts/plugin-manifest';
import {validateShareCreateRequest} from '@mcp-suite/share-contracts';
import {config, makeApp} from '../src/app.js';
import {listWindow} from '../src/list-window.js';
import {issuePluginKey, revokePluginKey} from '../src/plugin-access.js';
import {isolated, measureGateway, measureLists} from './plugin-list-fixture.js';

test('list windows are bounded when requested, and opt-in for existing callers', () => {
  assert.equal(listWindow({}), undefined);
  assert.deepEqual(listWindow({offset: '33'}), {limit: 50, offset: 33});
  assert.deepEqual(listWindow({limit: '200'}), {limit: 200, offset: 0});
  for (const invalid of [null, [], '0x10', '1.0', '9007199254740992', '-1']) {
    assert.throws(() => listWindow({offset: invalid}), /分页/);
  }
});

test('SQLite plugin and key list SELECT budgets stay constant at 10, 100 and 500 registrations', async () => {
  const results = await measureLists();
  assert.deepEqual(results.map(r => r.keys), [1, 1, 1]);
  assert.deepEqual(results.map(r => r.plugins), [1, 1, 1]);
});

test('five admin lists page complete records in stable order, after admin auth and only when requested', () => isolated(async store => {
  const admin = randomBytes(32).toString('hex');
  const ids = Array.from({length: 51}, (_, n) => 'page.p' + n);
  for (const id of ids) {
    store.registerPlugin(validatePluginManifest({schemaVersion: 1, id, version: '1.0.0',
      capabilities: ['mcp'], runtime: {kind: 'remote', url: 'https://fixture.invalid/mcp'}}));
  }
  const now = new Date().toISOString();
  const grants = ids.slice(0, 3);
  let ordinaryKey = '';
  for (const id of ids) {
    const {record: {spaceId}} = await store.create(id, ['cesium']);
    const issued = issuePluginKey(store, id, grants, spaceId);
    if (id === ids[0]) revokePluginKey(store, issued.record.id);
    else ordinaryKey = issued.key;
    const workId = randomUUID();
    await store.createShare(validateShareCreateRequest({
      product: 'cesium', spaceId, work: {workId, title: id, headRevision: 1, createdAt: now, updatedAt: now},
      snapshotRef: 'works/' + workId + '/1.json', snapshotDigest: 'a'.repeat(64), title: id,
      revision: 1, capabilities: ['view'], expiresAt: null,
    }), 'https://share.example.test');
  }
  const server = makeApp(store, config({MCP_CONTROL_ADMIN_TOKEN: admin})).listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    for (const name of ['plugins', 'plugin-keys', 'keys', 'spaces', 'shares']) {
      const get = async (query: string, status = 200, key = admin): Promise<unknown> => {
        const response = await fetch('http://127.0.0.1:' + addr.port + '/api/admin/' + name + query, {
          headers: {authorization: 'Bearer ' + key}, signal: AbortSignal.timeout(5000),
        });
        assert.equal(response.status, status, name + query);
        return response.json();
      };
      await get('?limit=1', 401, ordinaryKey);
      await get('?limit=0', 401, ordinaryKey);
      for (const query of ['?limit=0', '?limit=201', '?offset=-1', '?limit=1&limit=2']) await get(query, 400);
      const all = await get('');
      assert.ok(Array.isArray(all));
      assert.equal(all.length, ids.length, name);
      assert.deepEqual(await get('?offset=0'), all.slice(0, 50), name);
      assert.deepEqual(await get('?limit=2&offset=1'), all.slice(1, 3), name);
      assert.deepEqual(await get('?limit=200&offset=50'), all.slice(50), name);
      assert.deepEqual(await get('?offset=51'), [], name);
      if (name === 'plugin-keys') {
        assert.equal(all.filter(row => !row.enabled).length, 1);
        for (const row of all) assert.deepEqual(row.grants, grants);
      }
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
  }
}));

test('signed SDK discovery and tool dispatch stay inside per-phase SELECT budgets', async () => {
  for (const n of [1, 4] as const) {
    const sample = await measureGateway(n);
    // Deliberately allow small implementation changes, not a return to the
    // old 100/391 cold, 28/103 cached, 38 call-query pattern.
    assert.ok(sample.first > 0 && sample.first <= 4 + 22 * n, JSON.stringify(sample));
    assert.ok(sample.cached > 0 && sample.cached <= 4 + 9 * n, JSON.stringify(sample));
    assert.ok(sample.call > 0 && sample.call <= 12, JSON.stringify(sample));
    assert.ok(sample.firstProofs > 0 && sample.firstProofs <= 5 * n, JSON.stringify(sample));
  }
});
