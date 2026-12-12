import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {createServer,type Server,type IncomingMessage,type ServerResponse} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test,type TestContext} from 'node:test';
import {setTimeout as wait} from 'node:timers/promises';
import {validatePluginManifest} from '@mcp-suite/control-contracts/plugin-manifest';
import {config,makeApp} from '../src/app.js';
import {Store} from '../src/db.js';
import {PluginDockerDriver,runDocker,type DockerCommand} from '../src/plugin-docker.js';
import {PluginRuntimeController,pluginRuntimeOptions} from '../src/plugin-runtime.js';
import {pluginTestHeaders} from './plugin-preconditions.js';

async function temporaryStore(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(),'mcp-plugin-runtime-'));
  const store = new Store(join(dir,'control.sqlite'));
  t.after(async () => {await store.close();await rm(dir,{recursive:true,force:true});});
  await store.init();
  return store;
}

async function listening(t: TestContext, server: Server) {
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return 'http://127.0.0.1:' + address.port;
}

async function until(predicate: () => boolean, deadline = 2000) {
  const expires = Date.now() + deadline;
  while (!predicate()) {
    assert.ok(Date.now() < expires, '运行状态未在时限内收敛');
    await wait(5);
  }
}

const base = {schemaVersion:1,id:'test.runtime',version:'1.0.0',capabilities:['mcp','app']};
const dockerHost = 'unix:///test/docker.sock';
const dockerManifest = validatePluginManifest({
  ...base, runtime:{kind:'container',image:'demo:1',port:7788,healthPath:'/health'},
  resources:{cpuMillis:250,memoryMiB:128},
  config:[{key:'PASSWORD',type:'secret',required:true},{key:'MODE',type:'string',default:'normal'}],
});

async function fixtureService(req:IncomingMessage,res:ServerResponse){
  if(req.url==='/'||req.url==='/app'){res.writeHead(200,{'content-type':'text/html'}).end('<main>fixture</main>');return;}
  if(req.url!=='/mcp'||req.method!=='POST'){res.writeHead(404).end();return;}
  let raw='';for await(const chunk of req)raw+=chunk;
  const {method,id}=JSON.parse(raw);
  if(method==='notifications/initialized'){res.writeHead(202).end();return;}
  if(method!=='initialize'&&method!=='tools/list'){res.writeHead(400).end();return;}
  const result=method==='initialize'?{protocolVersion:'2025-11-25',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}}:{tools:[]};
  res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({jsonrpc:'2.0',id,result}));
}

test('real HTTP and SQLite: probe health, reject redirects, block disabled plugins and recover persisted intent', async t => {
  let health:'ready'|'redirect'|'hold'|'unhealthy' = 'ready';
  let healthHits = 0;
  let redirectHits = 0;
  let pending: (() => void) | undefined;
  const finishPending = () => pending?.();
  const upstream = await listening(t, createServer((req,res) => {
    if (req.url === '/redirected') {redirectHits++;res.statusCode=204;res.end();return;}
    if (req.url !== '/health') return void fixtureService(req,res);
    healthHits++;
    if (health === 'hold') {pending = () => {res.statusCode=204;res.end();};return;}
    if (health === 'redirect') {res.statusCode=302;res.setHeader('Location','/redirected');}
    else res.statusCode=health === 'ready' ? 204 : 503;
    res.end();
  }));

  const store = await temporaryStore(t);
  const admin = randomBytes(32).toString('hex');
  const masterKey = randomBytes(32);
  const controller = new PluginRuntimeController(store,{masterKey,pollMs:25,healthTimeoutMs:150,retryDelaysMs:[10,20]});
  t.after(() => controller.close());
  const duplicate = new PluginRuntimeController(store);
  controller.start();
  assert.throws(() => duplicate.start(), /其他插件运行控制器/);
  const origin = await listening(t, createServer(makeApp(store,config({MCP_CONTROL_ADMIN_TOKEN:admin}),controller)));
  const request = (path: string, method = 'GET', body?: unknown) => fetch(origin+'/api/admin/plugins'+path,{
    method, headers:{authorization:'Bearer '+admin,'content-type':'application/json',...pluginTestHeaders(store,'plugins'+path,method,body)},
    body:body === undefined ? undefined : JSON.stringify(body),
  });
  const manifest = {
    ...base, runtime:{kind:'remote',url:upstream+'/mcp',appUrl:upstream+'/app',healthUrl:upstream+'/health'},
    config:[{key:'API_KEY',type:'secret'},{key:'RETRIES',type:'number',default:1}],
  };
  assert.equal((await request('','POST',manifest)).status,201);
  const plugin = '/'+base.id;
  const secret = randomBytes(32).toString('hex');
  const response = await request(plugin+'/config','PUT',{values:{API_KEY:secret,RETRIES:2}});
  assert.equal(response.status,200);
  const body = await response.text();
  assert.ok(!body.includes(secret));
  assert.partialDeepStrictEqual(JSON.parse(body),{values:{RETRIES:2},secrets:['API_KEY']});
  assert.equal((await request(plugin+'/config','PUT',{values:{RETRIES:'invalid'}})).status,400);
  assert.equal((await request(plugin+'/desired-state','PUT',{desiredState:'enabled'})).status,200);
  await until(() => controller.get(base.id).observedState === 'ready');
  const records = await (await request('')).json();
  assert.equal(records[0].observedState,'ready');
  assert.ok(records[0].checkedAt);
  assert.deepEqual(await controller.resolve(base.id),{
    mcpUrl:upstream+'/mcp',appUrl:upstream+'/app',upstreamToken:undefined,
  });
  assert.equal((await request(plugin+'/restart','POST')).status,409);
  assert.equal((await request(plugin,'DELETE')).status,409);

  health='redirect';
  const firstFailure = await controller.recover(base.id);
  assert.equal(firstFailure.observedState,'error');
  assert.match(firstFailure.lastError!,/302/);
  await assert.rejects(controller.resolve(base.id), {status:503});
  assert.equal(redirectHits,0);

  health='hold';
  pending=undefined;
  const late = controller.recover(base.id);
  await until(() => pending !== undefined);
  assert.equal((await request(plugin+'/desired-state','PUT',{desiredState:'disabled'})).status,200);
  await assert.rejects(controller.resolve(base.id), {status:503});
  finishPending();
  await late;
  assert.equal(controller.get(base.id).observedState,'stopped');

  health='unhealthy';
  const before = healthHits;
  controller.setDesiredState(base.id,'enabled');
  await until(() => healthHits === before + 3);
  await wait(100);
  assert.equal(healthHits,before+3);
  assert.equal(controller.get(base.id).observedState,'error');

  health='hold';
  const timed = await controller.recover(base.id);
  assert.match(timed.lastError!, /超时/);
  finishPending();
  health='ready';
  await controller.close();
  await assert.rejects(controller.resolve(base.id),{status:503});
  duplicate.start();
  t.after(() => duplicate.close());
  await duplicate.recover(base.id);
  assert.equal(duplicate.get(base.id).observedState,'ready');
  duplicate.setDesiredState(base.id,'disabled');
  duplicate.unregister(base.id);
  await assert.rejects(duplicate.resolve(base.id), {status:404});
});

test('container driver uses a loopback port, owner-scoped resources, safe argv and persistent rebuilds', async t => {
  const store = await temporaryStore(t);
  const service=await listening(t,createServer(fixtureService));
  const fakeImage = 'sha256:'+ 'd'.repeat(64);
  const calls: {args:readonly string[];hasInput:boolean}[] = [];
  let daemon = 'daemon-id';
  let daemonAvailable = true;
  let container: {id:string;owner:string;revision:string;running:boolean} | undefined;
  let owner = '';
  let creates = 0;
  let staged: string | undefined;
  let mounted = '';
  let networkExists=false;
  const command: DockerCommand = async (args, input) => {
    calls.push({args,hasInput:input!==undefined});
    assert.deepEqual(args.slice(0,2),['--host',dockerHost]);
    const first = args[2];
    const second = args[3];
    if (first === 'info') {
      if (!daemonAvailable) throw Error('daemon output must be redacted');
      return daemon + ' 28.5.0';
    }
    if(first==='network'&&second==='ls')return networkExists?'fixture-net':'';
    if(first==='network'&&second==='create'){networkExists=true;return 'fixture-net';}
    if(first==='network'&&second==='inspect')return 'bridge false '+owner;
    if(first==='network'&&second==='rm'){networkExists=false;return 'fixture-net';}
    if (first === 'image' && second === 'inspect') return fakeImage + ' {"/app/data":{}}';
    if (first === 'volume' && second === 'create') {
      mounted ||= args.at(-1)!;
      assert.equal(args.at(-1),mounted);
      return mounted;
    }
    if (first === 'volume' && second === 'inspect') return 'local ' + owner + ' null';
    if (first === 'container' && second === 'ls') {
      assert.equal(args.at(-1),'label=io.mcp-suite.runtime.owner='+owner);
      return container?.id ?? '';
    }
    if (first === 'container' && second === 'inspect') {
      assert.equal(args.at(-1),container?.id);
      assert.ok(container);
      if(args[5].includes('.HostConfig.NanoCpus'))return 'mcp-outbound-'+owner+' 250000000 134217728 '+JSON.stringify({['mcp-outbound-'+owner]:{}});
      if (!args[5].includes('.State.Running')) return owner;
      return [owner,container.revision,container.running,
        container.running ? JSON.stringify([{HostIp:'127.0.0.1',HostPort:new URL(service).port}]) : 'null'].join(' ');
    }
    if (first === 'container' && second === 'create') {
      assert.equal(container,undefined);
      assert.ok(input);
      staged=input;
      const revision = args.find(value => value.startsWith('io.mcp-suite.runtime.revision='))!.split('=')[1];
      const id = (++creates).toString(16).padStart(64,'0');
      container={id,owner,revision,running:false};
      return id;
    }
    if (first === 'container' && second === 'start') {
      assert.ok(container);
      assert.equal(args.at(-1),container.id);
      container.running=true;
      return container.id;
    }
    if (first === 'container' && second === 'stop') {
      assert.ok(container);
      assert.equal(args.at(-1),container.id);
      container.running=false;
      return container.id;
    }
    if (first === 'container' && second === 'rm') {
      assert.ok(container && !container.running);
      const id=container.id;
      assert.equal(args.at(-1),id);
      container=undefined;
      return id;
    }
    throw new Error('unexpected CLI call');
  };
  const options = {
    docker:new PluginDockerDriver(dockerHost,command),masterKey:randomBytes(32),
    healthProbe:async (url:string)=>{assert.equal(url,service+'/health');},
  };
  const controller = new PluginRuntimeController(store,options);
  store.registerPlugin(dockerManifest);
  owner=store.getPluginRuntime(base.id).owner;
  controller.start();
  t.after(() => controller.close());
  await assert.rejects(controller.resolve(base.id),{status:503});
  const secret=randomBytes(32).toString('hex');
  controller.updateConfig(base.id,{values:{PASSWORD:secret}});
  controller.setDesiredState(base.id,'enabled');
  assert.equal((await controller.recover(base.id)).observedState,'ready');
  assert.equal(creates,1);
  const args=calls.find(call=>call.hasInput)!.args;
  assert.equal(args.at(-1),fakeImage);
  assert.ok(args.includes('127.0.0.1::7788/tcp'));
  assert.ok(args.includes('type=volume,src='+mounted+',dst=/app/data'));
  assert.ok(args.includes('--read-only'));
  assert.ok(args.includes('no-new-privileges=true'));
  assert.ok(args.includes('io.mcp-suite.runtime.owner='+owner));
  assert.ok(args.includes('/dev/stdin'));
  assert.ok(!args.some(value=>value.includes(secret)));
  for (const flag of ['--privileged','--volume','--volumes','--entrypoint','--pid','--ipc']) {
    assert.ok(calls.every(call=>!call.args.includes(flag)));
  }
  assert.equal(staged,'PASSWORD='+secret+'\nMODE=normal\n');
  controller.updateConfig(base.id,{values:{MODE:'updated'}});
  await assert.rejects(controller.resolve(base.id),{status:503});
  await controller.recover(base.id);
  assert.equal(creates,2);
  assert.ok(staged!.endsWith('MODE=updated\n'));
  await controller.close();
  assert.ok(container?.running);

  const restored = new PluginRuntimeController(store,options);
  restored.start();
  t.after(() => restored.close());
  assert.equal((await restored.recover(base.id)).observedState,'ready');
  assert.equal(creates,2);
  assert.equal((await restored.restart(base.id)).observedState,'ready');
  assert.equal(creates,3);
  daemonAvailable=false;
  restored.setDesiredState(base.id,'disabled');
  await assert.rejects(restored.resolve(base.id),{status:503});
  assert.equal((await restored.recover(base.id)).lastError,'Docker 守护进程不可用');
  assert.throws(()=>restored.unregister(base.id),{status:409});
  daemonAvailable=true;
  daemon='new-daemon';
  assert.match((await restored.recover(base.id)).lastError!,/不一致/);
  assert.throws(()=>restored.unregister(base.id),{status:409});
  daemon='daemon-id';
  assert.equal((await restored.recover(base.id)).observedState,'stopped');
  restored.unregister(base.id);
  assert.equal(container,undefined);
  assert.ok(calls.every(call=>!(call.args[2]==='volume' && call.args[3]==='rm')));
});

test('legacy container without a port and Docker disabled both fail closed', async t => {
  const store=await temporaryStore(t);
  assert.throws(()=>pluginRuntimeOptions({MCP_CONTROL_PLUGIN_DOCKER_ENABLED:'true'}),/ENABLED/);
  assert.throws(()=>pluginRuntimeOptions({
    MCP_CONTROL_PLUGIN_DOCKER_ENABLED:'1',MCP_CONTROL_PLUGIN_DOCKER_HOST:'tcp://external.invalid:2375',
  }),/unix/);
  const controller=new PluginRuntimeController(store);
  // Legacy database rows may predate stricter manifest admission.
  store.registerPlugin({...dockerManifest,runtime:{kind:'container',image:'demo:1'}});
  store.registerPlugin({...dockerManifest,id:'has.port'});
  controller.start();
  t.after(()=>controller.close());
  controller.setDesiredState(base.id,'enabled');
  controller.setDesiredState('has.port','enabled');
  assert.match((await controller.recover(base.id)).lastError!,/runtime.port/);
  assert.match((await controller.recover('has.port')).lastError!,/未启用容器管理/);
  await assert.rejects(controller.resolve(base.id),{status:503});
});

test('Docker CLI env-file input traverses a real process pipe without placing secrets in argv', async t => {
  const dir=await mkdtemp(join(tmpdir(),'mcp-plugin-cli-'));
  const original=process.env.PATH;
  t.after(async()=>{
    if(original===undefined) delete process.env.PATH;
    else process.env.PATH=original;
    await rm(dir,{recursive:true,force:true});
  });
  await writeFile(join(dir,'docker'),[
    '#!/bin/sh', 'test "$#" -eq 2 && test "$1" = --env-file || exit 1',
    'IFS= read -r line < "$2" || exit 2', 'printf "%s" "${line%%=*}"',
  ].join('\n'),{mode:0o700});
  process.env.PATH=dir+':'+(original??'');
  assert.equal(await runDocker(['--env-file','/dev/stdin'],'PASSWORD='+randomBytes(32).toString('hex')+'\n'), 'PASSWORD');
});

test('runtime lock and registration revisions fence concurrent controllers and late probes', async t => {
  const store=await temporaryStore(t);
  const manifest=validatePluginManifest({
    ...base,capabilities:['mcp'],runtime:{kind:'remote',url:'http://127.0.0.1:7990/mcp',healthUrl:'http://127.0.0.1:7990/health'},
  });
  let finishProbe: (()=>void)|undefined;
  const controller=new PluginRuntimeController(store,{
    healthProbe:()=>new Promise<void>(resolve=>{finishProbe=resolve;}),
  });
  const second=new PluginRuntimeController(store);
  store.registerPlugin(manifest);
  controller.start();
  t.after(()=>controller.close());
  assert.throws(()=>second.start(),/其他插件运行控制器/);
  controller.setDesiredState(base.id,'enabled');
  const old=controller.recover(base.id);
  assert.ok(finishProbe);
  controller.setDesiredState(base.id,'disabled');
  await assert.rejects(controller.resolve(base.id),{status:503});
  const previousOwner=store.getPluginRuntime(base.id).owner;
  controller.unregister(base.id);
  store.registerPlugin(manifest);
  assert.notEqual(store.getPluginRuntime(base.id).owner,previousOwner);
  finishProbe();
  await old;
  assert.equal(controller.get(base.id).observedState,'stopped');
  await assert.rejects(controller.resolve(base.id),{status:503});
  await controller.close();
  second.start();
  t.after(()=>second.close());
});

test('health recovery continues after the immediate retry budget is exhausted', async t=>{
  const store=await temporaryStore(t);
  let healthy=false,hits=0;
  const url=await listening(t,createServer((req,res)=>{if(req.url!=='/health')return void fixtureService(req,res);hits++;res.writeHead(healthy?200:503);res.end();}));
  const controller=new PluginRuntimeController(store,{pollMs:20,retryDelaysMs:[10,20],recoveryPollMs:100,healthTimeoutMs:100});
  t.after(()=>controller.close());
  store.registerPlugin(validatePluginManifest({schemaVersion:1,id:'retry.fixture',version:'1.0.0',capabilities:['mcp'],runtime:{kind:'remote',url:url+'/mcp',healthUrl:url+'/health'}}));
  controller.start();controller.setDesiredState('retry.fixture','enabled');
  await until(()=>hits>=3&&controller.get('retry.fixture').observedState==='error');
  healthy=true;
  await until(()=>controller.get('retry.fixture').observedState==='ready');
  assert.ok(hits>=4);
  assert.equal((await controller.resolve('retry.fixture')).mcpUrl,url+'/mcp');
});

test('durable runtime history fences obsolete generations and is never sufficient for routing',async t=>{
 const store=await temporaryStore(t);
 const url=await listening(t,createServer((req,res)=>{if(req.url!=='/health')return void fixtureService(req,res);res.end('ok');}));
 const id='history.fixture';
 store.registerPlugin(validatePluginManifest({schemaVersion:1,id,version:'1.0.0',capabilities:['mcp'],runtime:{kind:'remote',url:url+'/mcp',healthUrl:url+'/health'}}));
 const controller=new PluginRuntimeController(store,{pollMs:20});
 controller.start();controller.setDesiredState(id,'enabled');await controller.waitForState(id,'ready');
 const previous=store.getPluginRuntime(id);
 const history=store.pluginRuntimeHistory(id,Number.MAX_SAFE_INTEGER,20);
 assert.equal(history.observation?.phase,'ready');
 assert.ok(history.events.some(e=>e.event==='intent_changed'));
 assert.ok(history.events.some(e=>e.event==='runtime_ready'));
 await controller.close();
 const replacement=new PluginRuntimeController(store);
 await assert.rejects(replacement.resolve(id),{status:503});
 replacement.start();t.after(()=>replacement.close());
 await replacement.waitForState(id,'ready');
 replacement.setDesiredState(id,'disabled');
 assert.equal(store.notePluginObservation(id,previous.owner,previous.revision,'ready',0),false);
 assert.equal(store.pluginRuntimeHistory(id,Number.MAX_SAFE_INTEGER,20).observation?.phase,'stopped');
 replacement.unregister(id);
 assert.equal(store.pluginRuntimeHistory(id,Number.MAX_SAFE_INTEGER,20).observation,null);
 assert.equal(store.pluginRuntimeHistory(id,Number.MAX_SAFE_INTEGER,1).events[0]?.event,'unregistered');
});
