import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {controlProducts} from '@mcp-suite/control-contracts';
import {validatePluginManifest} from '@mcp-suite/control-contracts/plugin-manifest';
import {config, makeApp} from '../apps/control-plane/src/app.ts';
import {Store} from '../apps/control-plane/src/db.ts';
import {adminClient, registerPlugin, setPluginState} from '../scripts/plugin-admin-client.mjs';

const fixture=(id:string)=>({
  schemaVersion:1, id, version:'1.0.0', name:id, capabilities:['mcp','app'],
  runtime:{kind:'remote',url:'https://'+id+'.example/mcp',appUrl:'https://'+id+'.example/viewer'},
});

// Product rendering and business scenarios belong to independent product repos.
// Exercise the same idempotency and key/Space invariants via real admin HTTP here.
test('independent manifests register once, change state and leave existing grants and Spaces intact',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'plugin-contracts-'));
  const store=new Store(join(dir,'control.sqlite'));
  await store.init();
  const token=randomBytes(32).toString('hex');
  const server=makeApp(store,config({MCP_CONTROL_ADMIN_TOKEN:token})).listen(0,'127.0.0.1');
  t.after(async()=>{
    server.closeAllConnections();
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    await store.close();
    await rm(dir,{recursive:true,force:true});
  });
  await once(server,'listening');
  const address=server.address();
  assert.ok(address&&typeof address==='object');
  const connect=adminClient('http://127.0.0.1:'+address.port,token);
  let writes=0;
  const admin=async(...args:Parameters<typeof connect>)=>{
    if(args[1]==='POST')writes++;
    return connect(...args);
  };
  const original=await store.create('Existing authorization',[...controlProducts]);
  const spaces=await store.listSpaces(),keys=await store.list();
  for(const id of ['fixture.notes','fixture.metrics','fixture.analysis']){
    const manifest=validatePluginManifest(fixture(id));
    const created=await registerPlugin(admin,manifest);
    assert.equal(created.desiredState,'disabled');
    assert.deepEqual(await registerPlugin(admin,manifest),created);
    await assert.rejects(registerPlugin(admin,{...manifest,version:'2.0.0'}),/manifest.*不一致/);
    const enabled=await setPluginState(admin,id,'enabled',created);
    assert.equal((await registerPlugin(admin,manifest)).desiredState,'enabled');
    const stopped=await setPluginState(admin,id,'disabled',enabled);
    const again=await setPluginState(admin,id,'disabled',stopped);
    assert.equal(again.desiredState,'disabled');
    assert.deepEqual(again.manifest,manifest);
    assert.equal(store.getPlugin(id).desiredState,'disabled');
  }
  assert.equal(store.listPlugins().length,3);
  assert.equal(writes,3);
  assert.deepEqual(await store.listSpaces(),spaces);
  assert.deepEqual(await store.list(),keys);
  for(const product of controlProducts)assert.ok(await store.authorize(product,original.key));
});

test('registration requires valid remote addresses and loopback administration',()=>{
  const manifest=fixture('fixture.notes');
  for(const url of [undefined,'https://user@localhost/mcp'])
    assert.throws(()=>validatePluginManifest({...manifest,runtime:{...manifest.runtime,url}}),/凭据/);
  assert.throws(()=>adminClient('https://control.example.com:8443','test-only'),/loopback/);
});
