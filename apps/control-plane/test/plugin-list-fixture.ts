import assert from 'node:assert/strict';
import {AsyncLocalStorage} from 'node:async_hooks';
import {createServer} from 'node:http';
import {generateKeyPairSync, randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {startPlugin, z} from '@mcp-suite/plugin-sdk';
import {createReleasePackage} from '@mcp-suite/plugin-sdk/release';
import {validatePluginManifest} from '@mcp-suite/control-contracts/plugin-manifest';
import {config, makeApp} from '../src/app.js';
import {Store} from '../src/db.js';
import {issuePluginKey, pluginKeys} from '../src/plugin-access.js';
import {PluginRuntimeController} from '../src/plugin-runtime.js';
import {PluginTrustPolicy} from '../src/plugin-trust.js';

// Instrument only our disposable Store connection. Count executed SELECTs,
// including prepared-statement reuse; never record SQL bindings or payloads.
function counter(store: Store, include: () => boolean = () => true) {
  let reads = 0, proofs = 0;
  store.pluginAccessRead(db => {
    const prepare = db.prepare.bind(db);
    db.prepare = (sql: string) => {
      const statement = prepare(sql);
      if (/^\s*(SELECT|WITH)\b/i.test(sql)) {
        for (const method of ['get', 'all', 'iterate'] as const) {
          const original = statement[method];
          Object.defineProperty(statement, method, {value: (...args: unknown[]) => {
            if (include()) {
              reads++;
              if (/\bmcp_plugin_releases\b/i.test(sql)) proofs++;
            }
            return Reflect.apply(original, statement, args);
          }});
        }
      }
      return statement;
    };
  });
  return async <T,>(action: () => T | Promise<T>) => {
    reads = proofs = 0;
    const value = await action();
    return {value, reads, proofs};
  };
}

export async function isolated<T>(run: (store: Store) => Promise<T>) {
  const dir = await mkdtemp(join(tmpdir(), 'gateway-fixture-'));
  const store = new Store(join(dir, 'control.sqlite'));
  try { await store.init(); return await run(store); }
  finally { await store.close(); await rm(dir, {recursive: true, force: true}); }
}

export function measureLists() {
  return isolated(async store => {
    const controller = new PluginRuntimeController(store);
    const count = counter(store);
    const results = [];
    let size = 0;
    for (const n of [10, 100, 500]) {
      while (size < n) {
        const id = 'fixture.p' + ++size;
        store.registerPlugin(validatePluginManifest({schemaVersion: 1, id, version: '1.0.0',
          capabilities: ['mcp'], runtime: {kind: 'remote', url: 'https://fixture.invalid/mcp'}}));
        issuePluginKey(store, id, [id]);
      }
      const plugins = await count(() => controller.list());
      const keys = await count(() => pluginKeys(store));
      assert.equal(plugins.value.length, n);
      assert.equal(keys.value.length, n);
      for (const key of keys.value) assert.deepEqual(key.grants, [key.name]);
      results.push({n, plugins: plugins.reads, keys: keys.reads});
    }
    return results;
  });
}

export function measureGateway(n: 1 | 4) {
  return isolated(async store => {
    const pair = generateKeyPairSync('ed25519');
    const saved = process.env.MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS;
    process.env.MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS = JSON.stringify([
      pair.publicKey.export({format: 'der', type: 'spki'}).toString('base64'),
    ]);
    const admin = randomBytes(32).toString('hex');
    const token = randomBytes(32).toString('hex');
    const trustPolicy = new PluginTrustPolicy(store, {MCP_CONTROL_PLUGIN_REQUIRE_SIGNED: '1'});
    const controller = new PluginRuntimeController(store, {trustPolicy, masterKey: randomBytes(32), pollMs: 60_000});
    // Exclude background health polling even when CI pauses the request.
    const scope = new AsyncLocalStorage<boolean>();
    const app = makeApp(store, config({MCP_CONTROL_ADMIN_TOKEN: admin}), controller);
    const server = createServer((req, res) => scope.run(true, () => app(req, res))).listen(0, '127.0.0.1');
    let upstream: Awaited<ReturnType<typeof startPlugin>> | undefined;
    try {
      await once(server, 'listening');
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const base = 'http://127.0.0.1:' + addr.port;
      const req = (route: string, key: string, body?: unknown, session?: string, method = 'POST', extra = {}) =>
        fetch(base + route, {method, headers: {authorization: 'Bearer ' + key, 'content-type': 'application/json',
          accept: 'application/json, text/event-stream', ...(session && {'mcp-session-id': session}), ...extra},
          body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10_000)});
      upstream = await startPlugin({name: 'fixture', version: '1.0.0', port: 0, token, register(server) {
        server.registerTool('echo', {inputSchema: z.object({text: z.string()})},
          async ({text}) => ({content: [{type: 'text', text}]}));
      }});
      const ids = Array.from({length: n}, (_, i) => 'fixture.p' + i);
      for (const id of ids) {
        const signed = createReleasePackage({schemaVersion: 1, id, version: '1.0.0', capabilities: ['mcp'],
          runtime: {kind: 'remote', url: upstream.origin + '/mcp', healthUrl: upstream.origin + '/health'},
          config: [{key: 'MCP_UPSTREAM_TOKEN', type: 'secret', required: true}]},
          pair.privateKey.export({format: 'pem', type: 'pkcs8'}));
        const installed = await req('/api/admin/plugin-packages', admin, {package: signed.envelope});
        assert.equal(installed.status, 201);
        await installed.json();
        const path = '/api/admin/plugins/' + id + '/config';
        const current = await req(path, admin, undefined, undefined, 'GET');
        const etag = current.headers.get('etag');
        await current.json();
        const configured = await req(path, admin, {values: {MCP_UPSTREAM_TOKEN: token}}, undefined, 'PUT',
          etag ? {'if-match': etag} : {});
        assert.equal(configured.status, 200);
        await configured.json();
      }
      controller.start();
      for (const id of ids) {
        controller.setDesiredState(id, 'enabled');
        await controller.waitForState(id, 'ready', 5000);
      }
      const {key} = issuePluginKey(store, 'fixture', ids);
      const init = await req('/mcp', key, {jsonrpc: '2.0', id: 1, method: 'initialize', params: {
        protocolVersion: '2025-11-25', capabilities: {}, clientInfo: {name: 'fixture', version: '1'},
      }});
      const session = init.headers.get('mcp-session-id');
      assert.ok(session && (await init.json()).result);
      const ready = await req('/mcp', key, {jsonrpc: '2.0', method: 'notifications/initialized'}, session);
      assert.equal(ready.status, 202);
      const count = counter(store, () => scope.getStore() === true);
      const rpc = (method: string, params = {}) => count(async () => {
        const reply = await req('/mcp', key, {jsonrpc: '2.0', id: 2, method, params}, session);
        assert.equal(reply.status, 200);
        const message = await reply.json();
        assert.ok(!message.error && message.result);
        return message.result;
      });
      const first = await rpc('tools/list'), cached = await rpc('tools/list');
      assert.deepEqual(first.value.tools.map((t: {name: string}) => t.name), ids.map(id => id + '--echo'));
      assert.deepEqual(cached.value, first.value);
      const call = await rpc('tools/call', {name: ids[0] + '--echo', arguments: {text: 'check'}});
      assert.equal(call.value.content[0].text, 'check');
      return {n, first: first.reads, cached: cached.reads, call: call.reads, firstProofs: first.proofs};
    } finally {
      server.closeAllConnections();
      await new Promise<void>(done => server.close(() => done()));
      await controller.close();
      await upstream?.close();
      if (saved === undefined) delete process.env.MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS;
      else process.env.MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS = saved;
    }
  });
}
