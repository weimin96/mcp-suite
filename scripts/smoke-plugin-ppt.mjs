import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {access, mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {Client, DEFAULT_NEGOTIATED_PROTOCOL_VERSION, StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {strFromU8, unzipSync} from 'fflate';
import {adminClient, registerPlugin, setPluginState, waitForPlugin} from './register-product-plugins.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const mime = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
const upstreamTokenKey = 'MCP_UPSTREAM_TOKEN';
const secret = () => randomBytes(32).toString('base64url');

function launch(entry, cwd, env) {
  const child = spawn(process.execPath, [entry], {
    cwd, env: {PATH: process.env.PATH, ...env}, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  const log = chunk => { output = (output + chunk).slice(-3000); };
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', log);
  }
  const exited = new Promise(done => {
    child.once('error', error => { log(error.message); });
    child.once('close', () => done(true));
  });
  return {
    async origin(pattern, signal) {
      for (let attempt = 0; attempt < 120; attempt++) {
        const match = pattern.exec(output);
        if (match) return match[1];
        if (!child.pid || child.exitCode !== null || child.signalCode !== null) break;
        await sleep(100, undefined, {signal});
      }
      throw new Error(`${entry} 未报告监听地址\n${output.trim()}`);
    },
    async stop() {
      child.kill('SIGTERM');
      if (!await Promise.race([exited, sleep(5000, false, {ref: false})])) {
        child.kill('SIGKILL');
        await exited;
      }
    },
  };
}

const authorization = token => ({authorization: `Bearer ${token}`});

function fetchWithTimeout(signal, input, init = {}) {
  return fetch(input, {
    ...init, redirect: 'error', signal: AbortSignal.any([
      signal, AbortSignal.timeout(8000), ...(init.signal ? [init.signal] : []),
    ]),
  });
}

async function expectDenied(url, token, status, signal) {
  const response = await fetchWithTimeout(signal, url, {
    method: 'POST',
    headers: {
      ...authorization(token), 'content-type': 'application/json', accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({jsonrpc: '2.0', id: 1, method: 'initialize', params: {
      protocolVersion: DEFAULT_NEGOTIATED_PROTOCOL_VERSION,
      capabilities: {}, clientInfo: {name: 'ppt-smoke-denial', version: '1.0.0'},
    }}),
  });
  await response.body?.cancel();
  assert.equal(response.status, status, `${new URL(url).pathname} 应拒绝当前凭据或运行状态`);
}

function assertPptx(buffer, fixture) {
  const entries = unzipSync(buffer);
  const xml = name => {
    assert.ok(entries[name], `PPTX 缺少 ${name}`);
    return strFromU8(entries[name]);
  };
  assert.ok(xml('[Content_Types].xml').includes('presentationml.presentation.main+xml'));
  const presentation = xml('ppt/presentation.xml');
  assert.equal([...presentation.matchAll(/<p:sldId\b/g)].length, fixture.slides.length);
  const size = /<p:sldSz\b[^>]*>/.exec(presentation)?.[0];
  assert.ok(size?.includes(' cx="9144000"') && size.includes(' cy="6858000"'), 'PPTX 未应用 4:3 比例');
  const slideFiles = Object.keys(entries).filter(name => /^ppt\/slides\/slide\d+\.xml$/.test(name));
  assert.equal(slideFiles.length, fixture.slides.length);
  const escapeXmlText = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  assert.ok(xml('docProps/core.xml').includes(`<dc:title>${escapeXmlText(fixture.title)}</dc:title>`), 'PPTX 文档标题错误');
  for (const [index, slide] of fixture.slides.entries()) {
    const document = xml(`ppt/slides/slide${index + 1}.xml`);
    const background = /<p:bg>[\s\S]*?<\/p:bg>/.exec(document)?.[0];
    assert.ok(background?.includes('<a:srgbClr val="132536"'), `第 ${index + 1} 张幻灯片未应用深色背景`);
    const texts = [...document.matchAll(/<a:t(?:\s[^>]*)?>([^<]*)<\/a:t>/g)].map(match => match[1]);
    for (const expected of [slide.title, slide.body, ...(slide.bullets ?? [])].filter(Boolean)) {
      assert.ok(texts.includes(escapeXmlText(expected)), `第 ${index + 1} 张幻灯片缺少实际内容 ${expected}`);
    }
  }
}

async function generatePptx(url, token, label, signal, productOrigin,artifactGateway) {
  const client = new Client({name: 'ppt-smoke', version: '1.0.0'}, {versionNegotiation: {mode: 'legacy'}});
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: {headers: authorization(token)},
    fetch: (input, init) => fetchWithTimeout(signal, input, init),
  });
  const fixture = {
    title: `${label} PPT 验收`,
    theme: 'dark',
    aspectRatio: '4:3',
    slides: [
      {title: `${label} 第一张`, body: '正文包含研发 & 测试 < 生产'},
      {title: `${label} 第二张`, bullets: ['检查制品下载', '检查 XML 内容']},
    ],
  };
  try {
    await client.connect(transport, {timeout: 8000});
    assert.ok(client.getServerVersion()?.name, 'MCP initialize 未返回服务信息');
    const {tools} = await client.listTools();
    for (const name of ['create_presentation', 'get_presentation']) {
      assert.ok(tools.some(tool => tool.name === name), `tools/list 缺少 ${name}`);
    }
    const created = await client.callTool({name: 'create_presentation', arguments: fixture});
    assert.ok(!created.isError, 'create_presentation 返回工具错误');
    const artifact = created.structuredContent;
    assert.match(artifact?.artifactId ?? '', /^[a-f0-9-]{36}$/);
    assert.ok(typeof artifact.artifactKey === 'string' && artifact.artifactKey.length >= 24, '缺少制品取件凭据');
    assert.match(artifact.filename, /\.pptx$/);
    assert.equal(artifact.mimeType, mime);
    assert.equal(artifact.slideCount, fixture.slides.length);
    assert.equal(artifact.downloadPath, `/artifacts/${artifact.artifactId}.pptx`);

    const wrong = await client.callTool({name: 'get_presentation', arguments: {
      artifactId: artifact.artifactId, artifactKey: secret(),
    }});
    assert.equal(wrong.isError, true, '错误制品凭据可取件');

    const retrieved = await client.callTool({name: 'get_presentation', arguments: {
      artifactId: artifact.artifactId, artifactKey: artifact.artifactKey,
    }});
    assert.ok(!retrieved.isError, 'get_presentation 返回工具错误');
    const resource = retrieved.content.find(item => item.type === 'resource')?.resource;
    assert.equal(resource?.mimeType, mime);
    assert.ok(typeof resource.blob === 'string', 'get_presentation 未返回 PPTX 字节');
    const buffer = Buffer.from(resource.blob, 'base64');
    assert.equal(buffer.length, artifact.sizeBytes);
    assertPptx(buffer, fixture);

    if(artifactGateway){
      const path=artifactGateway+'/'+artifact.artifactId+'.pptx';
      const response=await fetchWithTimeout(signal,path,{headers:{...authorization(token),'x-mcp-artifact-key':artifact.artifactKey}});
      assert.equal(response.status,200,'平台制品网关下载失败');
      assert.equal(response.headers.get('content-type'),mime);
      assert.ok(buffer.equals(Buffer.from(await response.arrayBuffer())),'平台 HTTP 取件字节与 MCP 不一致');
      const denied=await fetchWithTimeout(signal,path,{headers:{...authorization(token),'x-mcp-artifact-key':secret()}});
      assert.equal(denied.status,404);await denied.body?.cancel();
      console.log('PASS 平台制品网关、双重授权与字节一致性');
    }
    if (productOrigin) {
      const path = productOrigin + artifact.downloadPath;
      const missingKey = await fetchWithTimeout(signal, path, {headers: authorization(token)});
      await missingKey.body?.cancel();
      assert.equal(missingKey.status, 404, 'HTTP 下载必须校验制品凭据');
      const response = await fetchWithTimeout(signal, path, {
        headers: {...authorization(token), 'x-ppt-artifact-key': artifact.artifactKey},
      });
      assert.equal(response.status, 200, 'HTTP 下载失败');
      assert.equal(response.headers.get('content-type'), mime);
      assert.ok(buffer.equals(Buffer.from(await response.arrayBuffer())), 'HTTP 下载与 MCP 取件字节不一致');
    }
  } finally {
    await transport.terminateSession().catch(()=>{});
    await client.close();
  }
}

async function run(args) {
  const standalone = args.length === 1 && args[0] === '--ppt-only';
  if (args.length && !standalone) throw new Error('用法 node scripts/smoke-plugin-ppt.mjs [--ppt-only]');
  const productEntry = join(root, 'products/ppt-mcp/dist/cli.js');
  const controlEntry = join(root, 'apps/control-plane/dist/main.js');
  await access(productEntry).catch(() => { throw new Error('请先构建 @mcp-suite/ppt-mcp'); });
  if (!standalone) await access(controlEntry).catch(() => { throw new Error('请先运行 npm run build:control-plane'); });
  const template = JSON.parse(await readFile(join(root, 'apps/control-plane/plugins/ppt.json'), 'utf8'));
  const scratch = await mkdtemp(join(tmpdir(), 'mcp-plugin-ppt-'));
  const upstreamToken = secret();
  const adminToken = secret();
  const masterKey = randomBytes(32).toString('hex');
  let issuedKey, product, control;
  const abort = new AbortController();
  const interrupt = () => abort.abort(new Error('验收已中断'));
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  try {
    product = launch(productEntry, scratch, {
      PPT_MCP_HOST: '127.0.0.1', PPT_MCP_PORT: '0', [upstreamTokenKey]: upstreamToken,
    });
    const upstream = await product.origin(/Runtime listening at (http:\/\/127\.0\.0\.1:\d+)\s*$/m, abort.signal);
    const health = await fetchWithTimeout(abort.signal, upstream + template.runtime.healthPath);
    assert.equal(health.status, 200);
    const healthStatus = await health.json();
    assert.equal(healthStatus.status, 'ok');
    assert.equal(healthStatus.version, template.version, 'manifest 版本与 Runtime 不一致');
    const upstreamMcp = upstream + template.runtime.mcpPath;
    await expectDenied(upstreamMcp, secret(), 401, abort.signal);
    await generatePptx(upstreamMcp, upstreamToken, '独立运行', abort.signal, upstream);
    console.log('PASS 独立 PPT Runtime 完成 MCP 生成、取件和 HTTP 下载，两页 PPTX 内容、比例与主题一致');
    if (standalone) return;

    control = launch(controlEntry, scratch, {
      MCP_CONTROL_HOST: '127.0.0.1', MCP_CONTROL_PORT: '0', MCP_CONTROL_DATA_DIR: scratch,
      MCP_CONTROL_SQLITE_PATH: join(scratch, 'control.sqlite'), MCP_CONTROL_ADMIN_TOKEN: adminToken,
      MCP_CONTROL_PLUGIN_MASTER_KEY: masterKey,
    });
    const origin = await control.origin(/Control Plane listening at (http:\/\/127\.0\.0\.1:\d+)\s*$/m, abort.signal);
    const ready = await fetchWithTimeout(abort.signal, origin + '/readyz');
    assert.equal(ready.status, 200);
    await ready.body?.cancel();
    const controlAdmin = adminClient(origin, adminToken);
    const admin = (...args) => { abort.signal.throwIfAborted(); return controlAdmin(...args); };
    const {id} = template;
    const pluginPath = `/api/admin/plugins/${id}`;
    const manifest = {...template, runtime: {kind: 'remote', url: upstreamMcp, healthUrl: upstream + template.runtime.healthPath}};
    const registration = await registerPlugin(admin, manifest);
    assert.equal(registration.desiredState, 'disabled');
    await admin(pluginPath + '/config', 'PUT', {values: {[upstreamTokenKey]: upstreamToken}});
    const {json: config} = await admin(pluginPath + '/config');
    assert.ok(config.secrets.includes(upstreamTokenKey), '插件 secret 未保存');
    assert.ok(!JSON.stringify(config).includes(upstreamToken), '插件配置暴露上游凭据');
    const {json: issued} = await admin('/api/admin/plugin-keys', 'POST', {name: 'PPT smoke', grants: [id]});
    issuedKey = issued?.key;
    assert.ok(typeof issuedKey === 'string' && issued.record?.id, '插件 Key 创建失败');
    assert.deepEqual(issued.record.grants, [id]);
    const gateway = origin + '/mcp/' + id;
    await expectDenied(gateway, issuedKey, 503, abort.signal);
    await setPluginState(admin, id, 'enabled');
    await waitForPlugin(admin, id);
    await expectDenied(gateway, upstreamToken, 401, abort.signal);
    await generatePptx(gateway, issuedKey, '控制面网关', abort.signal,undefined,origin+'/api/plugins/'+id+'/artifacts');
    await admin(`/api/admin/plugin-keys/${issued.record.id}`, 'DELETE');
    await expectDenied(gateway, issuedKey, 401, abort.signal);
    console.log('PASS 控制面注册、启用、授权和 MCP 生成取件，XML 验证两页内容、比例和主题，未启用或撤权均拒绝访问');
  } catch (error) {
    let message = error.message;
    for (const value of [adminToken, upstreamToken, masterKey, issuedKey].filter(Boolean)) {
      message = message.replaceAll(value, '[REDACTED_SECRET]');
    }
    throw new Error(message);
  } finally {
    try {
      await Promise.all([control?.stop(), product?.stop()]);
      await rm(scratch, {recursive: true, force: true});
    } finally {
      process.removeListener('SIGINT', interrupt);
      process.removeListener('SIGTERM', interrupt);
    }
  }
}

try {
  await run(process.argv.slice(2));
} catch (error) {
  console.error('FAIL ' + error.message);
  process.exitCode = 1;
}
