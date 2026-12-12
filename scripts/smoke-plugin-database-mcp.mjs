import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {access, cp, mkdtemp, rm, symlink, writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {adminClient, registerPlugin, setPluginState, waitForPlugin} from './plugin-admin-client.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const plugin = 'external.database-mcp';
const pluginPath = `/api/admin/plugins/${plugin}`;
const upstreamTokenKey = 'MCP_UPSTREAM_TOKEN';
const sql = 'SELECT name, stock FROM plugin_fixture ORDER BY name';
const expected = [{name: 'atlas', stock: 17}, {name: 'map', stock: 42}];
const secret = () => randomBytes(32).toString('base64url');

function launch(label, entry, args, cwd, env, readyPattern) {
  let output = '';
  const child = spawn(process.execPath, [entry, ...args], {
    cwd, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', chunk => { output = (output + chunk).slice(-3500); });
  }
  const exited = new Promise(done => {
    child.once('error', error => { output += error.message; done(true); });
    child.once('close', () => done(true));
  });
  const pauseUntilExit = ms => Promise.race([exited, sleep(ms, false, {ref: false})]);
  return {
    async origin(signal) {
      for (let attempt = 0; attempt < 120; attempt++) {
        const port = Number(readyPattern.exec(output)?.[1]);
        if (port > 0 && port <= 65535) return `http://127.0.0.1:${port}`;
        if (child.exitCode !== null || child.signalCode !== null || !child.pid) break;
        await sleep(100, undefined, {signal});
      }
      throw new Error(`${label} 未启动或没有报告分配的 loopback 端口\n${output.trim()}`);
    },
    async stop() {
      child.kill('SIGTERM');
      if (!await pauseUntilExit(2500)) {
        child.kill('SIGKILL');
        await exited;
      }
    },
  };
}

async function health(origin, path, signal) {
  const response = await fetch(origin + path, {
    redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
  });
  assert.equal(response.status, 200, `${path} 健康探测失败`);
  await response.body?.cancel();
}

async function queryFixture(sdk, url, token, signal) {
  const client = new sdk.Client({name: 'plugin-database-mcp-smoke', version: '1.0.0'}, {
    versionNegotiation: {mode: 'legacy'},
  });
  const transport = new sdk.StreamableHTTPClientTransport(new URL(url), {
    requestInit: {redirect: 'error', headers: {authorization: `Bearer ${token}`}},
    fetch: (input, init) => fetch(input, {
      ...init,
      signal: AbortSignal.any([signal, AbortSignal.timeout(8_000), ...(init?.signal ? [init.signal] : [])]),
    }),
  });
  let rpcMethod = 'initialize';
  try {
    await client.connect(transport, {timeout: 8_000});
    assert.ok(client.getServerVersion()?.name, 'MCP initialize 没有返回服务信息');
    rpcMethod = 'tools/list';
    const {tools} = await client.listTools();
    const tool = tools.find(({name}) => name === 'execute_sql' || name === 'execute_sql_fixture');
    assert.ok(tool, 'tools/list 缺少 SQLite execute_sql 工具');
    rpcMethod = 'tools/call';
    const result = await client.callTool({name: tool.name, arguments: {sql}});
    const payload = result.content?.find(item => item.type === 'text');
    if (result.isError) throw new Error(payload?.text ?? 'Database MCP 工具返回错误');
    assert.ok(payload?.text, 'SQLite 结果缺少 JSON 文本');
    const reply = JSON.parse(payload.text);
    assert.equal(reply.success, true);
    assert.equal(reply.data.source_id, 'fixture');
    assert.deepEqual(reply.data.statements[0].rows, expected);
  } catch (error) {
    throw new Error(`${new URL(url).pathname} ${rpcMethod} 失败（${error.message}）`, {cause: error});
  } finally {
    await client.close();
  }
}

async function expectDenied(url, token, statuses, label, protocolVersion, signal) {
  const res = await fetch(url, {
    method: 'POST', redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
    headers: {
      authorization: `Bearer ${token}`, 'content-type': 'application/json',
      accept: 'application/json, text/event-stream', 'mcp-method': 'initialize',
    },
    body: JSON.stringify({jsonrpc: '2.0', id: 1, method: 'initialize', params: {
      protocolVersion, capabilities: {}, clientInfo: {name: 'plugin-denial-smoke', version: '1.0.0'},
    }}),
  });
  await res.body?.cancel();
  assert.ok(statuses.includes(res.status), `${label} 应被拒绝，实际 HTTP ${res.status}`);
}

async function run() {
  const args = process.argv.slice(2);
  const direct = args.length === 1 && args[0] === '--database-mcp-only';
  if (args.length && !direct) throw new Error('用法 DATABASE_MCP_REPO=<目录> node scripts/smoke-plugin-databaseMcp.mjs [--database-mcp-only]');
  if (!process.env.DATABASE_MCP_REPO) throw new Error('请设置 DATABASE_MCP_REPO，指向含 dist 和 node_modules 的本地 Database MCP 仓库');
  const source = resolve(process.env.DATABASE_MCP_REPO);
  const controlEntry = join(root, 'apps/control-plane/dist/main.js');
  await access(join(source, 'dist/index.js')).catch(() => {
    throw new Error('缺少 Database MCP dist/index.js，请提供已有产物或在独立副本中构建 Database MCP');
  });
  if (!direct) await access(controlEntry).catch(() => {
    throw new Error('缺少控制面 dist/main.js，请先运行 npm run build:control-plane');
  });
  const {version} = createRequire(import.meta.url)(join(source, 'package.json'));
  const scratch = await mkdtemp(join(tmpdir(), 'mcp-plugin-database-mcp-'));
  const controlToken = secret();
  const upstreamToken = secret();
  let issuedKey;
  let databaseMcp, control;
  const abort = new AbortController();
  const interrupt = () => abort.abort(new Error('验收已中断'));
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  try {
    await cp(join(source, 'dist'), join(scratch, 'dist'), {recursive: true});
    await symlink(join(source, 'node_modules'), join(scratch, 'node_modules'), 'junction');
    // A local .env takes precedence over Database MCP's package-root search.
    await writeFile(join(scratch, '.env'), '', {mode: 0o600});
    await writeFile(join(scratch, 'package.json'), JSON.stringify({type: 'module', version}));
    const sqlitePath = join(scratch, 'fixture.sqlite');
    const db = new DatabaseSync(sqlitePath);
    try {
      db.exec(`CREATE TABLE plugin_fixture (name TEXT PRIMARY KEY, stock INTEGER NOT NULL);
        INSERT INTO plugin_fixture VALUES ('map', 42), ('atlas', 17);`);
    } finally {
      db.close();
    }
    const configPath = join(scratch, 'databaseMcp.toml');
    await writeFile(configPath, `[[sources]]
id = "fixture"
dsn = ${JSON.stringify('sqlite://' + sqlitePath)}

[[tools]]
name = "execute_sql"
source = "fixture"
readonly = true
`, {mode: 0o600});
    const sdk = createRequire(join(scratch, 'package.json'))('@modelcontextprotocol/client');
    databaseMcp = launch('Database MCP', join(scratch, 'dist/index.js'), [
      '--transport=http', '--host=127.0.0.1', '--port=0', '--config=' + configPath,
    ], scratch, {PATH: process.env.PATH, NODE_ENV: 'production', DATABASE_MCP_AUTH_TOKEN: upstreamToken},
    /HTTP server listening on 127\.0\.0\.1:(\d+)/);
    const upstream = await databaseMcp.origin(abort.signal);
    await health(upstream, '/readyz', abort.signal);
    const protocol = sdk.DEFAULT_NEGOTIATED_PROTOCOL_VERSION;
    await expectDenied(upstream + '/mcp', secret(), [401, 403], 'Database MCP 上游拒绝错误凭据', protocol, abort.signal);
    await queryFixture(sdk, upstream + '/mcp', upstreamToken, abort.signal);
    console.log('PASS Database MCP HTTP initialize、tools/list、tools/call，SQLite 两行与 fixture 一致');
    if (direct) return;

    control = launch('Control Plane', controlEntry, [], scratch, {
      PATH: process.env.PATH, MCP_CONTROL_HOST: '127.0.0.1', MCP_CONTROL_PORT: '0',
      MCP_CONTROL_SQLITE_PATH: join(scratch, 'control.sqlite'), MCP_CONTROL_ADMIN_TOKEN: controlToken,
      MCP_CONTROL_PLUGIN_MASTER_KEY: randomBytes(32).toString('hex'),
    }, /Control Plane listening at http:\/\/127\.0\.0\.1:(\d+)/);
    const origin = await control.origin(abort.signal);
    await health(origin, '/readyz', abort.signal);
    const admin = adminClient(origin, controlToken);
    const manifest = {
      schemaVersion: 1, id: plugin, version, name: 'Database MCP', capabilities: ['mcp'],
      runtime: {kind: 'remote', url: upstream + '/mcp', healthUrl: upstream + '/readyz'},
      config: [{key: upstreamTokenKey, type: 'secret', label: 'Database MCP HTTP bearer token', required: true}],
    };
    const registration = await registerPlugin(admin, manifest);
    assert.equal(registration.desiredState, 'disabled');
    assert.equal((await registerPlugin(admin, manifest)).createdAt, registration.createdAt);
    await admin(pluginPath + '/config', 'PUT', {values: {[upstreamTokenKey]: upstreamToken}}, [], registration);
    const {json: config} = await admin(pluginPath + '/config');
    assert.ok(config?.secrets?.includes(upstreamTokenKey), 'GET 配置未确认上游凭据已保存');
    assert.ok(!JSON.stringify(config).includes(upstreamToken), 'GET 配置暴露明文上游凭据');
    const enabled=await setPluginState(admin, plugin, 'enabled', config);
    const {observedState} = await waitForPlugin(admin, plugin);
    console.log(`PASS 插件注册、配置、启用和 observedState=${observedState}`);
    const {json: issued} = await admin('/api/admin/plugin-keys', 'POST', {name: 'Database MCP SQLite smoke', grants: [plugin]});
    issuedKey = issued?.key;
    assert.ok(typeof issuedKey === 'string' && issued.record?.id, '插件 Key 创建响应缺少 key 或 record.id');
    assert.deepEqual(issued.record.grants, [plugin]);
    const gateway = origin + '/mcp/' + plugin;
    await queryFixture(sdk, gateway, issuedKey, abort.signal);
    console.log('PASS 插件网关 initialize、tools/list、tools/call，SQLite 两行与 fixture 一致');

    const disabled=await setPluginState(admin, plugin, 'disabled', enabled);
    await expectDenied(gateway, issuedKey, [403, 404, 409, 503], '禁用插件', protocol, abort.signal);
    await setPluginState(admin, plugin, 'enabled', disabled);
    await waitForPlugin(admin, plugin);
    await queryFixture(sdk, gateway, issuedKey, abort.signal);
    await admin(`/api/admin/plugin-keys/${issued.record.id}`, 'DELETE');
    await expectDenied(gateway, issuedKey, [401, 403], '撤销插件 Key', protocol, abort.signal);
    console.log('PASS 禁用拒绝访问，重新启用恢复查询，撤销 Key 后再次拒绝');
  } catch (error) {
    let message = error.message;
    for (const value of [controlToken, upstreamToken, issuedKey].filter(Boolean)) {
      message = message.replaceAll(value, '[REDACTED_SECRET]');
    }
    throw new Error(message);
  } finally {
    try {
      await Promise.all([control?.stop(), databaseMcp?.stop()]);
      await rm(scratch, {recursive: true, force: true});
    } finally {
      process.removeListener('SIGINT', interrupt);
      process.removeListener('SIGTERM', interrupt);
    }
  }
}

try {
  await run();
} catch (error) {
  console.error('FAIL ' + error.message);
  process.exitCode = 1;
}
