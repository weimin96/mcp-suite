import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import type {Server} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test, type TestContext} from 'node:test';
import express, {type ErrorRequestHandler} from 'express';
import {validatePluginManifest} from '@mcp-suite/control-contracts/plugin-manifest';
import {Store} from '../src/db.js';
import {digest, Fault} from '../src/model.js';
import {gatewayCredential, hasPluginGrant, issuePluginKey, pluginKeys, revokePluginKey} from '../src/plugin-access.js';
import {mountPluginGateway, type PluginGatewayController} from '../src/plugin-gateway.js';
import {GatewaySessions,UpstreamBudget} from '../src/plugin-gateway-transport.js';
import {GatewayTraces} from '../src/plugin-gateway-trace.js';

const PROTOCOL = '2025-11-25';
const initialize = {jsonrpc: '2.0', id: 1, method: 'initialize', params: {
  protocolVersion: PROTOCOL, capabilities: {}, clientInfo: {name: 'gateway-test', version: '1.0.0'},
}};
const initialized = {jsonrpc: '2.0', method: 'notifications/initialized'};
const rpc = (method: string, params?: unknown) => ({jsonrpc: '2.0', id: 2, method, params});
const accept = 'application/json, text/event-stream';

test('SQLite authorization is transactional, frozen and tied to the registration', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'plugin-grants-'));
  const store = new Store(join(directory, 'control.sqlite'));
  try {
    await store.init();
    const manifest = validatePluginManifest({schemaVersion: 1, id: 'fixture.app', version: '1.0.0', capabilities: ['app'],
      runtime: {kind: 'remote', url: 'https://test.invalid/', appUrl: 'https://test.invalid/app'}});
    store.registerPlugin(manifest);
    assert.throws(() => issuePluginKey(store, 'fixture', [manifest.id, 'missing']), /未登记/);
    assert.deepEqual(pluginKeys(store), []);
    const {key, record} = issuePluginKey(store, 'fixture', [manifest.id]);
    const credential = gatewayCredential(store, 'Bearer ' + key);
    assert.equal(credential.kind, 'plugin');
    assert.equal(hasPluginGrant(store, credential, manifest.id), true);
    const row = store.pluginAccessRead(db => db.prepare('SELECT * FROM mcp_plugin_keys').get());
    assert.equal(row?.key_hash, digest(key));
    assert.ok(!JSON.stringify(row).includes(key));
    await store.freezeAndExport();
    assert.throws(() => revokePluginKey(store, record.id), /冻结/);
    await store.thaw();
    store.unregisterPlugin(manifest.id);
    store.registerPlugin(manifest);
    assert.equal(hasPluginGrant(store, credential, manifest.id), false);
    assert.deepEqual(pluginKeys(store)[0].grants, []);
    assert.equal(revokePluginKey(store, record.id).enabled, false);
    assert.throws(() => gatewayCredential(store, 'Bearer ' + key), /无效/);
  } finally {
    await store.close();
    await rm(directory, {recursive: true, force: true});
  }
});

test('plugin keys share a stable space without sharing credential authority',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'plugin-space-'));
 const store=new Store(join(dir,'registry.sqlite'));
 await store.init();t.after(async()=>{await store.close();await rm(dir,{recursive:true,force:true});});
 const id='fixture.space';
 store.registerPlugin(validatePluginManifest({schemaVersion:1,id,version:'1.0.0',capabilities:['app'],runtime:{kind:'remote',url:'https://test.invalid/',appUrl:'https://test.invalid/app'}}));
 const a=issuePluginKey(store,'first',[id]);
 const b=issuePluginKey(store,'replacement',[id],a.record.spaceId);
 const c=issuePluginKey(store,'other',[id]);
 assert.notEqual(a.record.id,b.record.id);
 assert.equal(a.record.spaceId,b.record.spaceId);
 assert.notEqual(c.record.spaceId,a.record.spaceId);
 assert.notEqual(a.record.spaceId,a.record.id);
 const credential=gatewayCredential(store,'Bearer '+b.key);
 assert.equal(credential.kind,'plugin');
 if(credential.kind!=='plugin')throw Error('unexpected credential');
 assert.equal(credential.spaceId,a.record.spaceId);
 assert.equal(hasPluginGrant(store,credential,id),true);
 assert.equal(hasPluginGrant(store,{...credential,spaceId:c.record.spaceId},id),false);
 assert.throws(()=>issuePluginKey(store,'missing space',[id],randomUUID()),/Space 不存在/);
 assert.throws(()=>store.pluginAccessWrite(db=>db.prepare('UPDATE mcp_plugin_keys SET space_id=? WHERE id=?').run(c.record.spaceId,b.record.id)),/immutable/);
 revokePluginKey(store,a.record.id);
 assert.throws(()=>gatewayCredential(store,'Bearer '+a.key),/无效/);
 assert.equal(hasPluginGrant(store,credential,id),true);
 assert.equal(pluginKeys(store).find(k=>k.id===b.record.id)?.spaceId,a.record.spaceId);
 assert.equal((await store.listSpaces()).length,2);
});

test('per-plugin upstream budget and half-open discovery circuit are bounded',()=>{
 const budget=new UpstreamBudget();
 const releases=Array.from({length:16},()=>budget.acquire('plugin-a'));
 assert.throws(()=>budget.acquire('plugin-a'),/并发/);
 const other=budget.acquire('plugin-b');other();
 releases.forEach(release=>release());
 const release=budget.acquire('plugin-a');release();release();
 budget.discovery('generation-a',1000)(false,1000);
 budget.discovery('generation-a',1100)(false,1100);
 assert.throws(()=>budget.discovery('generation-a',1200),/熔断/);
 budget.discovery('generation-b',1200)(true);
 const probe=budget.discovery('generation-a',17000);
 assert.throws(()=>budget.discovery('generation-a',17000),/熔断/);
 probe(true,17000);budget.discovery('generation-a',17001)(true);
});

test('gateway session ownership, upstream collisions, caps and revocation', () => {
  const sessions = new GatewaySessions();
  const session = sessions.open('plugin:key-a', 'fixture.alpha');
  assert.throws(() => sessions.get('plugin:key-a', 'fixture.alpha', session.id), /不存在/);
  session.initialized = true;
  assert.equal(sessions.get('plugin:key-a', 'fixture.alpha', session.id), session);
  assert.throws(() => sessions.get('plugin:key-b', 'fixture.alpha', session.id), /不存在/);
  assert.throws(() => sessions.get('plugin:key-a', 'fixture.beta', session.id), /不存在/);
  const target = {url: 'https://fixture.invalid/a', identity: 'target-a'};
  sessions.bind(session, 'fixture.alpha', {target, upstreamId: 'upstream-only-id'});
  const other = sessions.open('plugin:key-b', 'fixture.beta');
  assert.throws(() => sessions.bind(other, 'fixture.beta', {upstreamId: 'upstream-only-id',
    target: {...target, url: 'https://fixture.invalid/b'}}), /冲突/);
  for (let index = 0; index < 7; index++) sessions.open('plugin:key-a', '');
  assert.throws(() => sessions.open('plugin:key-a', ''), /上限/);
  sessions.revoke('plugin:key-a');
  assert.throws(() => sessions.get('plugin:key-a', 'fixture.alpha', session.id), /不存在/);
  assert.throws(() => sessions.bind(other, 'fixture.beta', {target, upstreamId: 'upstream-only-id'}), /冲突/);
  assert.ok(sessions.open('plugin:key-a', ''));
});

async function listen(t: TestContext, app: express.Express) {
  const server: Server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return 'http://127.0.0.1:' + address.port;
}

async function upstream(t: TestContext) {
  const app = express();
  app.use(express.json());
  const calls: {plugin: string; method: string; auth?: string; session?: string; cookie?: string;
    marker?: string; selector: unknown; rpc?: string; traceId?: string; workspace?: string; workspaceKey?: string}[] = [];
  const sessions = new Map<string, {plugin: string; auth?: string; ready: boolean}>();
  let disconnected: (() => void) | undefined;
  const delayed=new Map<string,number>();const broken=new Set<string>();
  const beforeReply = new Map<string, () => void>();
  let simultaneous=0,peak=0;
  app.all('/:plugin/mcp', async (req, res) => {
    const plugin = req.params.plugin;
    const {body} = req;
    const auth = req.get('authorization');
    const session = req.get('mcp-session-id');
    calls.push({
      plugin, method: req.method, auth, session, cookie: req.get('cookie'),
      marker: req.get('x-private'), rpc: body?.method, selector: req.query.sessionId, traceId: req.get('x-mcp-trace-id'),
      workspace: req.get('x-mcp-workspace-space'), workspaceKey: req.get('x-mcp-workspace-key-id'),
    });
    res.set({'Set-Cookie': 'upstream=private', 'X-Private': 'server-only'});
    const hook = beforeReply.get(body?.method);
    if (hook) { beforeReply.delete(body.method); hook(); }
    if (body?.method === 'initialize') {
      const id = randomUUID();
      sessions.set(id, {plugin, auth, ready: false});
      res.set('Mcp-Session-Id', id);
      const reply = {jsonrpc: '2.0', id: body.id, result: {
        protocolVersion: PROTOCOL, capabilities: {tools: {},resources:{},tasks:{cancel:{},requests:{tools:{call:{}}}}},
        serverInfo: {name: plugin, version: '1.0.0'},
      }};
      if (plugin === 'beta') {
        return res.type('text/event-stream').end('event: message\r\ndata: ' + JSON.stringify(reply) + '\r\n\r\n');
      }
      return res.json(reply);
    }
    const state = session ? sessions.get(session) : undefined;
    if (!state || state.auth !== auth || state.plugin !== plugin) return res.status(404).end();
    if (req.method === 'DELETE') {
      sessions.delete(session!);
      return res.status(204).end();
    }
    if (req.method === 'GET') {
      res.type('text/event-stream');
      res.flushHeaders();
      res.once('close', () => disconnected?.());
      return res.write('event: message\ndata: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n');
    }
    if (body.method === 'notifications/initialized') {
      state.ready = true;
      return res.status(202).end();
    }
    if (!state.ready) return res.status(409).end();
    let result: unknown;
    if (body.method === 'tools/list') {
      simultaneous++;peak=Math.max(peak,simultaneous);
      try{if(delayed.has(plugin))await new Promise(r=>setTimeout(r,delayed.get(plugin)));if(broken.has(plugin))return res.status(503).end();}
      finally{simultaneous--;}
      result = {tools: [{name: 'lookup', inputSchema: {type: 'object'}}]};
    } else if(body.method==='resources/templates/list'){
      result={resourceTemplates:[{name:'record',uriTemplate:'file:///records/{name}',mimeType:'text/plain'},{name:'unsupported',uriTemplate:'file:///records/{+path}'}]};
    } else if(body.method==='resources/read'){
      result={contents:[{uri:body.params.uri,mimeType:'text/plain',text:plugin+':'+body.params.uri}]};
    } else if(body.method==='tasks/get'||body.method==='tasks/cancel'){
      if(body.params.taskId!=='fixture-task')return res.status(400).end();
      result={taskId:'fixture-task',status:body.method==='tasks/cancel'?'cancelled':'completed',ttl:60000,createdAt:new Date().toISOString(),lastUpdatedAt:new Date().toISOString()};
    } else if(body.method==='tasks/result'){
      if(body.params.taskId!=='fixture-task')return res.status(400).end();
      result={content:[{type:'text',text:plugin+' task complete'}],_meta:{'io.modelcontextprotocol/related-task':{taskId:'fixture-task'}}};
    } else if (body.method === 'tools/call') {
      if (body.params.name === 'largeResult') return res.json({jsonrpc: '2.0', id: body.id,
        result: {content: [{type: 'text', text: 'private-large-result'.repeat(16000)}]}});
      if (body.params.name === 'businessFailure') return res.json({jsonrpc: '2.0', id: body.id,
        result: {isError: true, content: [{type: 'text', text: body.params.arguments?.value}]}});
      if(body.params?.task){
        return res.json({jsonrpc:'2.0',id:body.id,result:{task:{taskId:'fixture-task',status:'working',ttl:60000,createdAt:new Date().toISOString(),lastUpdatedAt:new Date().toISOString()}}});
      }
      if(body.params?._meta?.progressToken!==undefined){
        const token=body.params._meta.progressToken;
        const send=(v:unknown)=>res.write('event: message\ndata: '+JSON.stringify(v)+'\n\n');
        res.type('text/event-stream');
        send({jsonrpc:'2.0',method:'notifications/progress',params:{progressToken:'foreign',progress:1}});
        send({jsonrpc:'2.0',method:'notifications/progress',params:{progressToken:token,progress:1,total:3}});
        send({jsonrpc:'2.0',method:'notifications/progress',params:{progressToken:token,progress:0,total:3}});
        await new Promise(r=>setTimeout(r,20));
        send({jsonrpc:'2.0',method:'notifications/progress',params:{progressToken:token,progress:3,total:3}});
        send({jsonrpc:'2.0',id:body.id,result:{content:[{type:'text',text:'progress complete'}]}});
        return res.end();
      }
      result = {content: [{type: 'text', text: plugin + ':' + body.params.name + ':' + body.params.arguments?.value}]};
    } else {
      result = {};
    }
    res.json({jsonrpc: '2.0', id: body.id, result});
  });
  const origin = await listen(t, app);
  return {
    origin, calls, delayed, broken, beforeReply, peak:()=>peak,onDisconnect: () => new Promise<void>(resolve => { disconnected = resolve; }),
  };
}

async function fixture(t: TestContext) {
  const upstreamA = await upstream(t);
  const legacy = await upstream(t);
  const directory = await mkdtemp(join(tmpdir(), 'plugin-gateway-'));
  const store = new Store(join(directory, 'control.sqlite'));
  await store.init();
  t.after(async () => {
    await store.close();
    await rm(directory, {recursive: true, force: true});
  });
  const alpha = 'fixture.alpha';
  const beta = 'other.beta';
  const legacyId = 'product.openlayers';
  const shadow = 'fixture.shadow';
  const legacyUrl = legacy.origin + '/openlayers/mcp';
  const alphaUrl = upstreamA.origin + '/alpha/mcp';
  const betaUrl = upstreamA.origin + '/beta/mcp';
  const token = 'test-service-token';
  const admin = 'test-isolated-control-admin-token';
  const register = (id: string, url: string, capabilities = ['mcp', 'app']) => {
    store.registerPlugin(validatePluginManifest({
      schemaVersion: 1, id, version: '1.0.0', capabilities, runtime: {kind: 'remote', url, appUrl: upstreamA.origin + '/app'},
    }));
    store.setPluginDesiredState(id, 'enabled');
  };
  const resolutions = new Map<string, Awaited<ReturnType<PluginGatewayController['resolve']>>>([
    [alpha, {mcpUrl: alphaUrl, appUrl: upstreamA.origin + '/app', upstreamToken: token}],
    [beta, {mcpUrl: betaUrl, upstreamToken: token}],
    [legacyId, {mcpUrl: legacyUrl, upstreamToken: 'ignored-service-token'}],
    [shadow, {mcpUrl: legacyUrl, upstreamToken: token}],
  ]);
  register(alpha, alphaUrl);
  register(beta, betaUrl, ['mcp']);
  register(legacyId, legacyUrl, ['mcp']);
  register(shadow, legacyUrl, ['mcp']);
  const app = express();
  const gateway = mountPluginGateway(app, store, {resolve: async id => resolutions.get(id)}, {
    admin, legacyMcpUrls: new Map([['openlayers', legacyUrl]]),
  });
  const onError: ErrorRequestHandler = (error, _req, res, _next) => {
    res.status(error instanceof Fault ? error.status : error.status ?? 500).json({error: error.message});
  };
  app.use(onError);
  const origin = await listen(t, app);
  const keyPath = '/api/admin/plugin-keys';
  const api = (path: string, credential: string, body?: unknown, headers?: HeadersInit, method = body === undefined ? 'GET' : 'POST') => {
    const requestHeaders = new Headers(headers);
    requestHeaders.set('authorization', 'Bearer ' + credential);
    if (!requestHeaders.has('accept')) requestHeaders.set('accept', accept);
    if (body !== undefined) requestHeaders.set('content-type', 'application/json');
    return fetch(origin + path, {
      method, headers: requestHeaders, body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
  };
  const issue = async (grants: string[]) => {
    const response = await api(keyPath, admin, {name: 'fixture', grants});
    assert.equal(response.status, 201, await response.clone().text());
    return response.json() as Promise<{key: string; record: {id: string; grants: string[]}}>;
  };
  return {store, alpha, beta, legacyId, shadow, alphaUrl, token, admin, origin, keyPath,
    upstream: upstreamA, legacy, legacyUrl, resolutions, api, issue, register, gateway};
}

test('admin key pages keep full grants, empty grants and revoked records in a stable order', async t => {
  const f = await fixture(t);
  const a = await f.issue([f.beta, f.alpha]), b = await f.issue([f.beta]);
  await f.issue([f.alpha]);
  await f.api(f.keyPath + '/' + a.record.id, f.admin, undefined, undefined, 'DELETE');
  f.store.setPluginDesiredState(f.beta, 'disabled');
  f.store.unregisterPlugin(f.beta);
  const full = await (await f.api(f.keyPath, f.admin)).json();
  assert.equal(full.length, 3);
  const byId = (id: string) => full.find((row: {id: string}) => row.id === id);
  assert.equal(byId(a.record.id).enabled, false);
  assert.deepEqual(byId(a.record.id).grants, [f.alpha]);
  assert.deepEqual(byId(b.record.id).grants, []);
  for (const offset of [0, 1, 2, 3]) {
    const page = await f.api(f.keyPath + '?limit=1&offset=' + offset, f.admin);
    assert.equal(page.status, 200);
    assert.deepEqual(await page.json(), full.slice(offset, offset + 1));
  }
  for (const query of ['limit=1&limit=2', 'limit=201', 'limit=0', 'offset=-1', 'offset=9007199254740992', 'limit=']) {
    assert.equal((await f.api(f.keyPath + '?' + query, f.admin)).status, 400);
  }
  assert.equal((await f.api(f.keyPath + '?limit=1', a.key)).status, 401);
});

test('single plugin MCP binds real HTTP and SSE to key, route and registration', async t => {
  const f = await fixture(t);
  const {key: a, record} = await f.issue([f.alpha, f.beta]);
  const {key: b} = await f.issue([f.alpha]);
  const alpha = '/mcp/' + f.alpha;
  const beta = '/mcp/' + f.beta;
  assert.equal((await f.api(alpha, 'bad-key', initialize)).status, 401);
  assert.equal((await f.api(beta, b, initialize)).status, 403);
  assert.equal(f.upstream.calls.length, 0);

  const reply = await f.api(alpha, a, initialize, {cookie: 'private', 'x-private': 'private'});
  assert.equal(reply.status, 200);
  assert.equal((await reply.json()).result.serverInfo.name, 'alpha');
  const id = reply.headers.get('mcp-session-id');
  assert.ok(id);
  assert.notEqual(id, f.upstream.calls[0].session);
  assert.equal(reply.headers.get('set-cookie'), null);
  assert.equal(reply.headers.get('x-private'), null);
  assert.equal(f.upstream.calls[0].auth, 'Bearer ' + f.token);
  assert.equal(f.upstream.calls[0].cookie, undefined);
  assert.equal(f.upstream.calls[0].marker, undefined);
  const session = {'mcp-session-id': id, 'mcp-protocol-version': PROTOCOL};
  assert.equal((await f.api(alpha, b, initialized, session)).status, 404);
  assert.equal((await f.api(beta, a, initialized, session)).status, 404);
  assert.equal(f.upstream.calls.length, 1);
  assert.equal((await f.api(alpha, a, initialized, session)).status, 202);
  assert.ok(f.upstream.calls[1].session);
  assert.notEqual(id, f.upstream.calls[1].session);
  assert.equal((await f.api(alpha, a, rpc('tools/list'), session)).status, 200);

  const aborted = f.upstream.onDisconnect();
  const stream = await f.api(alpha, a, undefined, {...session, accept: 'text/event-stream'});
  assert.match(stream.headers.get('content-type') ?? '', /^text\/event-stream/);
  const reader = stream.body!.getReader();
  assert.match(Buffer.from((await reader.read()).value!).toString(), /notifications\/tools\/list_changed/);
  await reader.cancel();
  const timeout = AbortSignal.timeout(5000);
  await Promise.race([aborted, new Promise((_, reject) => timeout.addEventListener('abort', () => reject(timeout.reason), {once: true}))]);
  assert.equal((await f.api(alpha, a, undefined, session, 'DELETE')).status, 204);
  assert.equal(f.upstream.calls.at(-1)?.method, 'DELETE');
  assert.equal((await f.api(alpha, a, rpc('tools/list'), session)).status, 404);

  const other = await f.api(beta, a, initialize);
  assert.equal(other.status, 200);
  assert.match(await other.text(), /"name":"beta"/);
  const otherSession = {'mcp-session-id': other.headers.get('mcp-session-id')!};
  const count = f.upstream.calls.length;
  f.store.setPluginDesiredState(f.beta, 'disabled');
  assert.equal((await f.api(beta, a, initialized, otherSession)).status, 503);
  assert.equal(f.upstream.calls.length, count);

  assert.equal((await f.api(f.keyPath + '/' + record.id, f.admin, undefined, undefined, 'DELETE')).status, 200);
  assert.equal((await f.api(alpha, a, initialize)).status, 401);
  assert.equal(f.upstream.calls.length, count);
  assert.equal((await f.api(alpha, b, initialize)).status, 200);
});

test('aggregate MCP clients discover scoped tools and use independent upstream sessions', async t => {
  const f = await fixture(t);
  const {key: a} = await f.issue([f.alpha, f.beta]);
  const {key: b} = await f.issue([f.beta]);
  async function connect(key: string) {
    const response = await f.api('/mcp', key, initialize);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).result.protocolVersion, PROTOCOL);
    const id = response.headers.get('mcp-session-id');
    assert.ok(id);
    const session = {'mcp-session-id': id, 'mcp-protocol-version': PROTOCOL};
    assert.equal((await f.api('/mcp', key, initialized, session)).status, 202);
    return {session, request: async (method: string, params?: unknown) =>
      (await f.api('/mcp', key, rpc(method, params), session)).json()};
  }
  const first = await connect(a);
  const second = await connect(b);
  assert.equal(f.upstream.calls.length, 0);
  f.upstream.delayed.set('alpha',80);f.upstream.delayed.set('beta',80);
  assert.deepEqual((await first.request('tools/list')).result.tools.map((tool: {name: string}) => tool.name),
    [f.alpha + '--lookup', f.beta + '--lookup']);
  assert.equal(f.upstream.peak(),2);
  const discoveries=f.upstream.calls.filter(c=>c.rpc==='tools/list').length;
  await first.request('tools/list');
  assert.equal(f.upstream.calls.filter(c=>c.rpc==='tools/list').length,discoveries,'session-local cache');

  assert.deepEqual((await second.request('tools/list')).result.tools.map((tool: {name: string}) => tool.name), [f.beta + '--lookup']);
  const faulted=await connect(a);
  f.upstream.broken.add('beta');
  const partial=await faulted.request('tools/list');
  assert.deepEqual(partial.result.tools.map((tool:{name:string})=>tool.name),[f.alpha+'--lookup']);
  assert.equal(partial.result._meta['mcp-suite/discoveryFailures'][0].pluginId,f.beta);
  f.upstream.broken.delete('beta');
  assert.equal((await f.api('/mcp',a,undefined,faulted.session,'DELETE')).status,204);
  const input = {name: f.beta + '--lookup', arguments: {value: 'one'}};
  assert.deepEqual((await first.request('tools/call', input)).result.content, [{type: 'text', text: 'beta:lookup:one'}]);
  assert.deepEqual((await second.request('tools/call', input)).result.content, [{type: 'text', text: 'beta:lookup:one'}]);
  const calls = f.upstream.calls.filter(call => call.rpc === 'tools/call');
  assert.ok(calls[0].session && calls[1].session);
  assert.notEqual(calls[0].session, calls[1].session);
  assert.equal((await f.api('/mcp', b, rpc('ping'), first.session)).status, 404);
  const before = f.upstream.calls.length;
  assert.match((await second.request('tools/call', {...input, name: f.alpha + '--lookup'})).error.message, /插件授权未通过/);
  assert.equal(f.upstream.calls.length, before);
  f.store.setPluginDesiredState(f.beta, 'disabled');
  assert.match((await first.request('tools/call', input)).error.message, /插件已停用/);
  assert.deepEqual((await second.request('tools/list')).result.tools, []);
  assert.equal(f.upstream.calls.length, before);
  assert.equal((await f.api('/mcp', a, undefined, first.session, 'DELETE')).status, 204);
  assert.equal((await f.api('/mcp', a, rpc('ping'), first.session)).status, 404);
});

test('grant persistence, freeze, cascade, app origin and legacy Runtime identity', async t => {
  const f = await fixture(t);
  assert.equal((await f.api(f.keyPath, 'wrong')).status, 401);
  assert.equal((await f.api(f.keyPath, f.admin, {name: 'bad', grants: [f.alpha, 'missing']})).status, 400);
  const {key, record} = await f.issue([f.alpha, f.legacyId, f.shadow]);
  const row = f.store.pluginAccessRead(db => db.prepare('SELECT * FROM mcp_plugin_keys WHERE id=?').get(record.id)!);
  assert.equal(row.key_hash, digest(key));
  assert.ok(!JSON.stringify(row).includes(key));
  const list = await (await f.api(f.keyPath, f.admin)).json();
  assert.equal(list.length, 1);
  assert.equal(list[0].keyHash, undefined);
  assert.deepEqual(list[0].grants, [f.alpha, f.shadow, f.legacyId]);
  await f.store.freezeAndExport();
  assert.equal((await f.api(f.keyPath, f.admin, {name: 'freeze', grants: [f.alpha]})).status, 409);
  assert.equal((await f.api(f.keyPath + '/' + record.id, f.admin, undefined, undefined, 'DELETE')).status, 409);
  await f.store.thaw();

  const application = '/api/admin/plugins/' + f.alpha + '/application';
  assert.equal((await f.api(application, key)).status, 401);
  const link = await f.api(application, f.admin);
  assert.equal(link.status, 200);
  assert.deepEqual(await link.json(), {url: f.upstream.origin + '/app'});
  const endpoint = f.resolutions.get(f.alpha)!;
  for (const appUrl of [f.origin + '/app', 'javascript:alert(1)', f.upstream.origin + '/?token=secret',
    f.upstream.origin + '/' + f.token, f.upstream.origin.replace('://', '://name:secret@') + '/']) {
    f.resolutions.set(f.alpha, {...endpoint, appUrl});
    assert.equal((await f.api(application, f.admin)).status, 503);
  }
  f.resolutions.set(f.alpha, undefined);
  assert.equal((await f.api(application, f.admin)).status, 503);
  assert.equal((await f.api('/mcp/' + f.alpha, key, initialize)).status, 503);
  f.resolutions.set(f.alpha, endpoint);

  const productPath = '/mcp/' + f.legacyId + '?sessionId=existing-map';
  const authorized = await f.store.create('legacy openlayers', ['openlayers']);
  const unrelated = await f.store.create('legacy cesium', ['cesium']);
  assert.equal((await f.api(productPath, key, initialize)).status, 403);
  assert.equal((await f.api('/mcp/' + f.shadow, key, initialize)).status, 403);
  assert.equal((await f.api(productPath, unrelated.key, initialize)).status, 403);
  assert.equal((await f.api('/mcp', unrelated.key, initialize)).status, 403);
  f.resolutions.set(f.legacyId, {mcpUrl: f.upstream.origin + '/alpha/mcp'});
  assert.equal((await f.api(productPath, authorized.key, initialize)).status, 403);
  assert.equal(f.legacy.calls.length, 0);
  assert.equal(f.upstream.calls.length, 0);
  f.resolutions.set(f.legacyId, {mcpUrl: f.legacyUrl});
  const legacy = await f.api(productPath, authorized.key, initialize);
  assert.equal(legacy.status, 200);
  assert.equal(f.legacy.calls[0].auth, 'Bearer ' + authorized.key);
  assert.equal(f.legacy.calls[0].selector, 'existing-map');

  f.store.setPluginDesiredState(f.alpha, 'disabled');
  f.store.unregisterPlugin(f.alpha);
  f.register(f.alpha, f.alphaUrl);
  assert.equal((await f.api('/mcp/' + f.alpha, key, initialize)).status, 403);
  assert.deepEqual((await (await f.api(f.keyPath, f.admin)).json())[0].grants, [f.shadow, f.legacyId]);
});

test('aggregate resources/templates and same-request progress use real upstream HTTP, scoped session and generation',async t=>{
 const f=await fixture(t);
 const {key}=await f.issue([f.alpha,f.beta]);
 const init=await f.api('/mcp',key,initialize);
 assert.equal(init.status,200);const session={'mcp-session-id':init.headers.get('mcp-session-id')!};
 assert.equal((await f.api('/mcp',key,initialized,session)).status,202);
 const call=async(method:string,params?:unknown)=>(await f.api('/mcp',key,rpc(method,params),session)).json();
 const list=await call('resources/templates/list');
 assert.equal(list.result.resourceTemplates.length,2);
 assert.equal(list.result._meta['mcp-suite/discoveryFailures'].length,2);
 const templates=list.result.resourceTemplates as {uriTemplate:string}[];
 const a=templates.find(t=>t.uriTemplate.includes(f.alpha))!.uriTemplate.replace('{name}','sample');
 const b=templates.find(t=>t.uriTemplate.includes(f.beta))!.uriTemplate.replace('{name}','sample');
 assert.equal((await call('resources/read',{uri:a})).result.contents[0].text,'alpha:file:///records/sample');
 assert.equal((await call('resources/read',{uri:b})).result.contents[0].text,'beta:file:///records/sample');
 assert.ok((await call('resources/read',{uri:a.replace('sample','%2F')})).error);
 assert.ok((await call('resources/read',{uri:'file:///records/sample'})).error);
 const progress=await f.api('/mcp',key,rpc('tools/call',{name:f.alpha+'--lookup',_meta:{progressToken:'proof'}}),session);
 assert.match(progress.headers.get('content-type')??'',/text\/event-stream/);
 const messages=(await progress.text()).split('\n\n').filter(Boolean).map(s=>JSON.parse(s.split('data: ')[1]!));
 assert.deepEqual(messages.slice(0,2).map(m=>m.params.progress),[1,3]);
 assert.ok(messages.slice(0,2).every(m=>m.params.progressToken==='proof'));
 assert.equal(messages[2].result.content[0].text,'progress complete');
 const taskA=(await call('tools/call',{name:f.alpha+'--lookup',task:{ttl:60000}})).result.task;
 const taskB=(await call('tools/call',{name:f.beta+'--lookup',task:{ttl:60000}})).result.task;
 assert.notEqual(taskA.taskId,taskB.taskId);
 assert.notEqual(taskA.taskId,'fixture-task');
 assert.equal((await call('tasks/list')).result.tasks.length,2);
 assert.equal((await call('tasks/get',{taskId:taskA.taskId})).result.status,'completed');
 const output=(await call('tasks/result',{taskId:taskB.taskId})).result;
 assert.equal(output.content[0].text,'beta task complete');
 assert.equal(output._meta['io.modelcontextprotocol/related-task'].taskId,taskB.taskId);
 assert.equal((await call('tasks/cancel',{taskId:taskA.taskId})).result.status,'cancelled');
 assert.ok((await call('tasks/get',{taskId:'fixture-task'})).error);
 const other=await f.api('/mcp',key,initialize);const otherSession={'mcp-session-id':other.headers.get('mcp-session-id')!};
 await f.api('/mcp',key,initialized,otherSession);
 assert.ok((await (await f.api('/mcp',key,rpc('resources/read',{uri:a}),otherSession)).json()).error);
 assert.ok((await (await f.api('/mcp',key,rpc('tasks/get',{taskId:taskA.taskId}),otherSession)).json()).error);
 f.resolutions.set(f.alpha,undefined);
 assert.ok((await call('resources/read',{uri:a})).error);
 assert.ok((await call('tasks/get',{taskId:taskA.taskId})).error);
 assert.equal((await call('tasks/list')).result.tasks.length,1);
});

async function startSession(f: Awaited<ReturnType<typeof fixture>>, key: string, path = '/mcp') {
  const init = await f.api(path, key, initialize);
  assert.equal(init.status, 200);
  await init.text();
  const headers = {'mcp-session-id': init.headers.get('mcp-session-id')!};
  assert.equal((await f.api(path, key, initialized, headers)).status, 202);
  return headers;
}

test('authorization is renewed after initialization, before dispatch and before returning upstream results', async t => {
  const f = await fixture(t);
  for (const stage of ['initialize', 'notifications/initialized', 'tools/call']) {
    const {key, record} = await f.issue([f.alpha]);
    const session = await startSession(f, key);
    f.upstream.beforeReply.set(stage, () => revokePluginKey(f.store, record.id));
    const before = f.upstream.calls.length;
    const response = await f.api('/mcp', key, rpc('tools/call', {name: f.alpha + '--lookup',
      arguments: {value: 'must-never-return'}}), session);
    const reply = await response.json();
    assert.match(reply.error.message, /授权/);
    assert.equal(reply.result, undefined);
    assert.doesNotMatch(JSON.stringify(reply), /must-never-return/);
    assert.deepEqual(f.upstream.calls.slice(before).map(c => c.rpc),
      ['initialize', 'notifications/initialized', 'tools/call'].slice(0,
        ['initialize', 'notifications/initialized', 'tools/call'].indexOf(stage) + 1));
  }
  const {key} = await f.issue([f.alpha]);
  const path = '/mcp/' + f.alpha, session = await startSession(f, key, path);
  f.upstream.beforeReply.set('tools/call', () => {
    f.store.setPluginDesiredState(f.alpha, 'disabled');
    f.store.setPluginDesiredState(f.alpha, 'enabled');
  });
  const response = await f.api(path, key, rpc('tools/call', {name: 'lookup', arguments: {value: 'old-result'}}), session);
  assert.equal(response.status, 404);
  assert.doesNotMatch(await response.text(), /old-result/);
});

test('an idle SSE channel closes after revocation without waiting for an upstream event', async t => {
  const f = await fixture(t);
  const {key, record} = await f.issue([f.alpha]);
  const path = '/mcp/' + f.alpha;
  const session = await startSession(f, key, path);
  const disconnected = f.upstream.onDisconnect();
  const stream = await f.api(path, key, undefined, {...session, accept: 'text/event-stream'});
  const reader = stream.body!.getReader();
  assert.equal((await reader.read()).done, false);
  revokePluginKey(f.store, record.id);
  const timeout = AbortSignal.timeout(4000);
  await Promise.race([disconnected, new Promise((_, reject) =>
    timeout.addEventListener('abort', () => reject(timeout.reason), {once: true}))]);
  await reader.cancel().catch(() => {});
});

test('correlated admin traces distinguish cache hits, transport rejection and business failure without storing content', async t => {
  const f = await fixture(t);
  const {key} = await f.issue([f.alpha]);
  const traces = '/api/admin/plugin-traces';
  const invalid = await f.api('/mcp', 'invalid-key', initialize);
  assert.equal(invalid.status, 401);
  assert.equal((await f.api(traces, key)).status, 401);
  assert.equal((await f.api(traces + '?traceId=invalid', f.admin)).status, 400);
  assert.equal((await f.api(traces + '?limit=201', f.admin)).status, 400);
  const fetchTrace = async (reply: Response) => {
    const id = reply.headers.get('x-mcp-trace-id');
    assert.ok(id && id !== 'untrusted-caller-value');
    const response = await f.api(traces + '?traceId=' + id, f.admin);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const rows = await response.json();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].traceId, id);
    return rows[0];
  };
  const rejected = await fetchTrace(invalid);
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.stages[0].failures, 1);
  for (const path of ['/mcp', '/mcp/' + f.alpha]) {
    const session = await startSession(f, key, path);
    if (path === '/mcp') {
      const discovery = await f.api(path, key, rpc('tools/list'), session);
      await discovery.json();
      assert.equal((await fetchTrace(discovery)).plugins[0].upstreamCalls, 3);
      const warmed = await f.api(path, key, rpc('tools/list'), session);
      await warmed.json();
      const cached = await fetchTrace(warmed);
      assert.equal(cached.plugins[0].upstreamCalls, 0);
      assert.equal(cached.plugins[0].toolDispatches, 0);
      assert.ok(cached.stages.some((s: {stage: string}) => s.stage === 'authorization'));
    } else {
      const large = await f.api(path, key, rpc('tools/call', {name: 'largeResult'}), session);
      assert.equal((await large.json()).result.content[0].text.length, 'private-large-result'.length * 16000);
      assert.equal((await fetchTrace(large)).status, 'unverified');
      const streamed = await f.api(path, key, rpc('tools/call', {name: 'lookup', _meta: {progressToken: 5}}), session);
      assert.match(await streamed.text(), /progress complete/);
      assert.equal((await fetchTrace(streamed)).status, 'ok');
    }
    const name = path === '/mcp' ? f.alpha + '--businessFailure' : 'businessFailure';
    const call = await f.api(path, key, rpc('tools/call', {name, arguments: {value: 'private-fixture-body'}}),
      {...session, 'x-mcp-trace-id': 'untrusted-caller-value', 'x-mcp-workspace-space': 'client-space',
        'x-mcp-workspace-key-id': 'client-key'});
    assert.equal((await call.json()).result.isError, true);
    const entry = await fetchTrace(call);
    assert.equal(entry.status, 'tool_error');
    assert.equal(entry.method, 'tools/call');
    assert.equal(entry.plugins[0].version, '1.0.0');
    assert.equal(entry.plugins[0].upstreamCalls, 1);
    assert.equal(entry.plugins[0].toolDispatches, 1);
    assert.deepEqual(entry.plugins[0].toolFingerprints, [digest(f.alpha + '\0businessFailure')]);
    assert.equal(f.upstream.calls.at(-1)?.traceId, entry.traceId);
    assert.equal(f.upstream.calls.at(-1)?.workspace, undefined);
    assert.equal(f.upstream.calls.at(-1)?.workspaceKey, undefined);
    assert.deepEqual(entry.pluginIds, [f.alpha]);
    assert.ok(entry.stages.every((span: {durationMs: number}) => span.durationMs >= 0));
    const all = await (await f.api(traces + '?pluginId=' + f.alpha, f.admin)).text();
    for (const forbidden of [key, f.admin, f.token, f.alphaUrl, session['mcp-session-id'], 'businessFailure',
      'private-fixture-body', 'private-large-result', 'untrusted-caller-value', 'invalid-key']) assert.ok(!all.includes(forbidden));
  }
});

test('trace storage is bounded, excludes arbitrary method names, and closes once', () => {
  const ledger = new GatewayTraces();
  const first = ledger.open('direct');
  first.method('private-fixture'); first.finish(401); first.finish(500);
  assert.equal(ledger.recent({}).length, 1);
  assert.equal(ledger.recent({})[0].method, 'other');
  for (let i = 0; i < 512; i++) ledger.open('aggregate').finish(200);
  assert.deepEqual(ledger.recent({traceId: first.id}), []);
  assert.equal(ledger.recent({limit: '200'}).length, 200);
  const cancelled = ledger.open('aggregate');
  cancelled.plugin('example', '1.0.0', 1);
  const complete = cancelled.begin('upstream', 'example');
  cancelled.finish(0, true);
  complete();
  const [trace] = ledger.recent({traceId: cancelled.id});
  assert.equal(trace.status, 'cancelled');
  assert.equal(trace.plugins[0].upstreamCalls, 1);
  assert.equal(trace.plugins[0].failures, 1);
  assert.equal(trace.plugins[0].toolDispatches, 0);
});

test('workspace dispatch uses the gateway, honors the dispatch fence and never retries a tool', async t => {
  const f = await fixture(t);
  const {key, record} = await f.issue([f.alpha]);
  const credential = gatewayCredential(f.store, 'Bearer ' + key);
  assert.equal(credential.kind, 'plugin');
  if (credential.kind !== 'plugin') throw new Error('expected ordinary key');
  const invoke = f.gateway.runPluginTool;
  const signal = AbortSignal.timeout(5000);
  const discovered = await invoke(credential, f.alpha, {method: 'tools/list'}, signal);
  assert.deepEqual(discovered.tools, [{name: 'lookup', inputSchema: {type: 'object'}}]);
  const spec = {method: 'tools/call' as const, params: {name: 'lookup', arguments: {value: 'workspace'}}};
  await assert.rejects(invoke(credential, f.beta, spec, signal), /授权/);
  f.resolutions.set(f.alpha, {mcpUrl: f.alphaUrl});
  await assert.rejects(invoke(credential, f.alpha, spec, signal), /认证/);
  f.resolutions.set(f.alpha, {mcpUrl: f.alphaUrl, upstreamToken: f.token});
  await assert.rejects(invoke(credential, f.alpha, spec, signal, () => { throw new Fault(409, '已取消'); }), /已取消/);
  assert.equal(f.upstream.calls.filter(call => call.rpc === 'tools/call').length, 0);
  const [blocked] = await (await f.api('/api/admin/plugin-traces?limit=1', f.admin)).json();
  assert.equal(blocked.plugins[0].toolDispatches, 0);
  assert.deepEqual(blocked.plugins[0].toolFingerprints, []);
  const reply = await invoke(credential, f.alpha, spec, signal);
  assert.deepEqual(reply.content, [{type: 'text', text: 'alpha:lookup:workspace'}]);
  assert.equal(f.upstream.calls.filter(call => call.rpc === 'tools/call').length, 1);
  const called = f.upstream.calls.find(call => call.rpc === 'tools/call')!;
  assert.equal(called.workspace, credential.spaceId);
  assert.equal(called.workspaceKey, record.id);
  assert.ok(f.upstream.calls.filter(call => call.rpc !== 'tools/call').every(call =>
    call.workspace === undefined && call.workspaceKey === undefined));
  assert.equal(f.upstream.calls.filter(call => call.method === 'DELETE').length, 4);
  f.upstream.beforeReply.set('tools/call', () => revokePluginKey(f.store, record.id));
  await assert.rejects(invoke(credential, f.alpha, spec, signal), /授权/);
  assert.equal(f.upstream.calls.filter(call => call.rpc === 'tools/call').length, 2);
  const [failure] = await (await f.api('/api/admin/plugin-traces?limit=1', f.admin)).json();
  assert.equal(failure.httpStatus, 403);
  assert.equal(failure.status, 'rejected', 'optional teardown cannot hide a denied result');
});
