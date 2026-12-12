import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {validatePluginManifest} from '@mcp-suite/control-contracts/plugin-manifest';
import {Store} from '../src/db.js';
import {resourceAddress} from '../src/plugin-resource-address.js';
import {PluginRuntimeController} from '../src/plugin-runtime.js';

test('resource declarations bind encrypted isolated credentials and fail closed when missing',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'mcp-plugin-resource-'));
  const store=new Store(join(dir,'control.sqlite'));
  await store.init();
  t.after(async()=>{await store.close();await rm(dir,{recursive:true,force:true});});
  const controller=new PluginRuntimeController(store,{masterKey:randomBytes(32)});
  const manifest=validatePluginManifest({schemaVersion:1,id:'resource.test',version:'1.0.0',capabilities:['mcp'],runtime:{kind:'container',image:'example/plugin:1',port:8000},resources:{services:['postgres','redis'],storage:{mountPath:'/var/lib/plugin'}}});
  store.registerPlugin(manifest);
  assert.throws(()=>controller.config.runtime(manifest.id),{status:503});
  const owner=store.getPluginRuntime(manifest.id).owner;
  for(const [kind,endpoint,secret] of [['postgres','postgresql://plugin_resourcetest@db.example.test:5432/plugin','pg-secret'],['redis','redis://plugin_cache@cache.example.test:6379/0','redis-secret']] as const){
    store.pluginAccessWrite(db=>db.prepare('INSERT INTO mcp_plugin_resources(plugin_id,runtime_owner,kind,resource_id,endpoint,account_identity,secret,created_at) VALUES(?,?,?,?,?,?,?,?)')
      .run(manifest.id,owner,kind,'resource-'+kind,endpoint,resourceAddress(kind,endpoint).identity,controller.config.sealResource(owner,kind,secret),new Date().toISOString()));
  }
  const runtime=controller.config.runtime(manifest.id);
  assert.match(runtime.env.MCP_RESOURCE_POSTGRES_URL,/plugin_resourcetest:pg-secret@db\.example\.test/);
  assert.match(runtime.env.MCP_RESOURCE_REDIS_URL,/redis-secret@cache\.example\.test/);
  assert.equal(runtime.env.MCP_RESOURCE_DATA_DIR,'/var/lib/plugin');
  assert.doesNotMatch(JSON.stringify(controller.config.get(manifest.id)),/pg-secret|redis-secret/);
  assert.throws(()=>validatePluginManifest({schemaVersion:1,id:'resource.bad',version:'1.0.0',capabilities:['mcp'],runtime:{kind:'remote',url:'https://plugin.example.test'},resources:{services:['postgres','postgres']}}));
  await controller.close();
});

test('managed allocation is durable, owner-scoped, frozen and daemon-bound',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'mcp-managed-plan-'));
  const store=new Store(join(dir,'control.sqlite'));await store.init();
  const masterKey=randomBytes(32),controller=new PluginRuntimeController(store,{masterKey});
  t.after(async()=>{await controller.close();await store.close();await rm(dir,{recursive:true,force:true});});
  const manifest=validatePluginManifest({schemaVersion:1,id:'managed.plan',version:'1.0.0',capabilities:['mcp'],runtime:{kind:'container',image:'fixture/plugin:1',port:8080},resources:{services:['postgres','redis']}});
  store.registerPlugin(manifest);
  assert.throws(()=>controller.config.managed(manifest.id,'fixture-daemon',true),{status:409});
  store.setPluginDesiredState(manifest.id,'enabled');
  await store.freezeAndExport();
  assert.throws(()=>controller.config.managed(manifest.id,'fixture-daemon',true),{status:409});
  await store.thaw();
  const owner=store.getPluginRuntime(manifest.id).owner;
  const first=controller.config.managed(manifest.id,'fixture-daemon',true);
  assert.equal(first.length,2);
  assert.equal(controller.config.hasManaged(owner),true);
  assert.deepEqual(controller.config.managed(manifest.id,'fixture-daemon',true),first);
  assert.throws(()=>controller.config.managed(manifest.id,'other-daemon',true),{status:503});
  const stopped=controller.config.managed(manifest.id,'fixture-daemon',false,false);
  assert.equal(stopped.length,2);assert.ok(stopped.every(item=>!item.password));
  const env=controller.config.runtime(manifest.id).env;
  assert.ok(env.MCP_RESOURCE_POSTGRES_URL.includes(owner));
  assert.ok(env.MCP_RESOURCE_REDIS_URL.includes(owner));
  const data=JSON.stringify(store.pluginAccessRead(db=>db.prepare('SELECT * FROM mcp_plugin_resources').all()));
  for(const resource of first)assert.ok(!data.includes(resource.password));
  store.setPluginDesiredState(manifest.id,'disabled');
  // Runtime must not silently forget a previously provisioned instance when Docker is unavailable.
  assert.throws(()=>controller.unregister(manifest.id),{status:409});
});

test('resource API binds one account to one registration, rotates only its secret and never echoes credentials',async t=>{
  const {makeApp,config}=await import('../src/app.js');
  const dir=await mkdtemp(join(tmpdir(),'mcp-resource-api-'));
  const store=new Store(join(dir,'control.sqlite'));await store.init();
  const controller=new PluginRuntimeController(store,{masterKey:randomBytes(32)});
  const admin='fixture-resource-admin-1234567890';
  const server=makeApp(store,config({MCP_CONTROL_ADMIN_TOKEN:admin}),controller).listen(0,'127.0.0.1');
  await new Promise<void>(resolve=>server.once('listening',resolve));
  const addr=server.address();assert.ok(addr&&typeof addr==='object');
  const base='http://127.0.0.1:'+addr.port+'/api/admin/';
  t.after(async()=>{await controller.close();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));await store.close();await rm(dir,{recursive:true,force:true});});
  for(const id of ['resource.alpha','resource.beta'])store.registerPlugin(validatePluginManifest({schemaVersion:1,id,version:'1.0.0',capabilities:['mcp'],runtime:{kind:'container',image:'fixture/plugin:1',port:8080},resources:{services:['postgres']}}));
  const req=(path:string,method='GET',body?:unknown)=>fetch(base+path,{method,headers:{authorization:'Bearer '+admin,'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
  const resource='plugins/resource.alpha/resources';
  const body={endpoint:'postgresql://dedicated@db.example:5432/alpha',credential:'first-secret'};
  assert.equal((await req(resource+'/policy')).status,200);
  const bound=await req(resource+'/postgres','PUT',body);assert.equal(bound.status,200);
  const first=await bound.json();
  const other=await req('plugins/resource.beta/resources/postgres','PUT',{...body,endpoint:'postgresql://dedicated@db.example:5432/beta'});
  assert.equal(other.status,409);
  const rotated=await req(resource+'/postgres','PUT',{...body,credential:'rotated-secret'});
  assert.equal(rotated.status,200);assert.equal((await rotated.json()).resourceId,first.resourceId);
  assert.match(controller.config.runtime('resource.alpha').env.MCP_RESOURCE_POSTGRES_URL,/rotated-secret/);
  const list=await (await req(resource)).text();assert.doesNotMatch(list,/first-secret|rotated-secret/);
  const wrong=await req(resource+'/postgres','PUT',{...body,endpoint:'postgresql://other@db.example:5432/alpha'});assert.equal(wrong.status,409);
  store.setPluginDesiredState('resource.alpha','enabled');
  assert.equal((await req(resource+'/postgres','PUT',body)).status,409);
  store.setPluginDesiredState('resource.alpha','disabled');
  controller.unregister('resource.alpha');
  const retained=await (await req('plugin-resources?state=retained')).json();
  assert.equal(retained.resources[0].resourceId,first.resourceId);
  assert.equal(retained.resources[0].state,'retained');
  assert.doesNotMatch(JSON.stringify(retained),/first-secret|rotated-secret|dedicated@/);
  store.registerPlugin(validatePluginManifest({schemaVersion:1,id:'resource.alpha',version:'1.0.0',capabilities:['mcp'],runtime:{kind:'container',image:'fixture/plugin:1',port:8080},resources:{services:['postgres']}}));
  assert.throws(()=>controller.config.runtime('resource.alpha'),{status:503});
  assert.equal((await req(resource+'/postgres','PUT',body)).status,409);
});

test('shared pool assigns all required accounts atomically, retains ownership and does not leak secrets',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'mcp-pool-test-'));
  const store=new Store(join(dir,'control.sqlite'));await store.init();
  const controller=new PluginRuntimeController(store,{masterKey:randomBytes(32),poolKinds:['postgres','redis']});
  t.after(async()=>{await controller.close();await store.close();await rm(dir,{recursive:true,force:true});});
  const pool=controller.pool;
  const a='pool.fixture.a',b='pool.fixture.b';
  for(const id of [a,b])store.registerPlugin(validatePluginManifest({schemaVersion:1,id,version:'1.0.0',capabilities:['mcp'],runtime:{kind:'container',image:'fixture/plugin:1',port:8080},resources:{services:['postgres','redis']}}));
  const pg=pool.add({kind:'postgres',endpoint:'postgresql://slot_a@pg.example:5432/db_a',credential:'fixture-secret-a'});
  assert.throws(()=>pool.add({kind:'postgres',endpoint:'postgresql://slot_b@pg.example:5432/db_a',credential:'other'}),{status:409});
  store.setPluginDesiredState(a,'enabled');
  const allocate=(id:string)=>{const r=store.getPluginRuntime(id);pool.allocate(id,r.owner,r.revision);};
  assert.throws(()=>allocate(a),/资源池无可用/);
  assert.equal(pool.list()[0].assignedOwner,null);
  assert.throws(()=>controller.config.runtime(a),{status:503});
  assert.throws(()=>pool.add({kind:'redis',endpoint:'redis://slot_a@redis.example:6379/0',credential:'fixture-secret-redis'}),{status:400});
  pool.add({kind:'redis',endpoint:'redis://slot_a@redis.example:6379/0',credential:'fixture-secret-redis',namespace:'p_12345678:'});
  assert.throws(()=>pool.add({kind:'redis',endpoint:'redis://slot_b@redis.example:6379/1',credential:'other',namespace:'p_12345678:'}),{status:409});
  allocate(a);allocate(a);
  assert.match(controller.config.runtime(a).env.MCP_RESOURCE_POSTGRES_URL,/fixture-secret-a/);
  assert.equal(controller.config.runtime(a).env.MCP_RESOURCE_REDIS_PREFIX,'p_12345678:');
  assert.doesNotMatch(JSON.stringify(pool.list()),/fixture-secret/);
  assert.equal(pool.list().find(s=>s.slotId===pg.slotId)?.assignedOwner,store.getPluginRuntime(a).owner);
  store.setPluginDesiredState(b,'enabled');assert.throws(()=>allocate(b),/无可用账户/);
  store.setPluginDesiredState(a,'disabled');controller.unregister(a);
  assert.throws(()=>allocate(b),/无可用账户/);
});
