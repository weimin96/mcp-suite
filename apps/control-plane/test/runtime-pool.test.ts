import {strict as assert} from 'node:assert';
import {mkdtempSync,readFileSync,rmSync,chmodSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test,type TestContext} from 'node:test';
import {validatePluginManifest} from '@mcp-suite/control-contracts/plugin-manifest';
import {CONTROL_APPLICATION_ID,CONTROL_MIGRATIONS,CONTROL_SCHEMA_VERSION} from '../src/control-schema.js';
import {Store} from '../src/db.js';
import {RunnerRegistry} from '../src/plugin-runner-registry.js';
import {runnerPoolProbe,runnerPoolSpec,runnerSlot} from '../src/plugin-runtime-topology.js';

const manifest=validatePluginManifest({schemaVersion:1,id:'pool.member',version:'1.0.0',capabilities:['mcp'],
  runtime:{kind:'container',image:'fixture:1',port:8080}});
const pool=(sockets:string[])=>({MCP_CONTROL_RUNNER_POOL:JSON.stringify(sockets)});
const sockets=['/tmp/mcp-test-pool/a.sock','/tmp/mcp-test-pool/b.sock'];
const env=(slot:number)=>({...pool(sockets),MCP_CONTROL_RUNNER_SOCKET:sockets[slot]});
const spec=runnerPoolSpec(pool(sockets))!;
const sealed={fingerprint:spec.fingerprint,members:2,daemon:'fixture-A'};
function fixture(t:TestContext){
  const dir=mkdtempSync('/tmp/mcp-runner-pool-'),path=join(dir,'control.sqlite');
  const store=new Store(path);
  t.after(async()=>{await store.close();rmSync(dir,{recursive:true,force:true});});
  return {dir,path,store};
}

test('different roster order changes ownership and cannot be treated as a live resize',()=>{
  const flipped=runnerPoolSpec(pool([...sockets].reverse()))!;
  const owner='1'.repeat(32);
  const slot=runnerSlot(owner,2);
  assert.notEqual(spec.sockets[slot],flipped.sockets[slot]);
  assert.notEqual(flipped.fingerprint,spec.fingerprint);
  assert.equal(runnerPoolSpec({}),undefined);
  assert.deepEqual(runnerPoolProbe(env(0),'fixture'),{daemon:'fixture',slot:0,fingerprint:spec.fingerprint});
  assert.throws(()=>runnerPoolProbe({},'fixture'),{status:409});
  assert.throws(()=>runnerPoolProbe({...env(1),MCP_CONTROL_RUNNER_SOCKET:'/tmp/not-a-member.sock'},'fixture'),{status:409});
  for(const list of [[],[sockets[0]],[sockets[0],sockets[0]],['../a.sock','../b.sock'],['/tmp/a.sock','/tmp/b/b.sock'],
    ['/tmp/a.sock','/tmp/../tmp/b.sock'],['/tmp/a.sock','/tmp/b.sock/'],Array.from({length:9},(_,n)=>'/tmp/'+n+'.sock')]){
    assert.throws(()=>runnerPoolSpec(pool(list)),/RUNNER_POOL/);
  }
});

test('v21 gains no implicit pool; an existing registration cannot be reassigned by changing environment',async t=>{
  const {path,store}=fixture(t),before=new DatabaseSync(path);
  try{
    for(const file of CONTROL_MIGRATIONS.slice(0,21))before.exec(readFileSync(new URL('../sql/'+file,import.meta.url),'utf8'));
    before.exec('PRAGMA application_id='+CONTROL_APPLICATION_ID+'; PRAGMA user_version=21');
    const now=new Date().toISOString();
    before.prepare('INSERT INTO mcp_plugins(id,manifest,desired_state,created_at,updated_at,runtime_owner) VALUES(?,?,?,?,?,?)')
      .run(manifest.id,JSON.stringify(manifest),'disabled',now,now,'1'.repeat(32));
  }finally{before.close();chmodSync(path,0o600);}
  await store.init();
  assert.equal(store.pluginAccessRead(db=>db.prepare('PRAGMA user_version').get()?.user_version),CONTROL_SCHEMA_VERSION);
  assert.equal(store.runnerTopology(),undefined);
  store.bindRunnerTopology();
  assert.throws(()=>store.bindRunnerTopology(sealed),{status:409});
  const reader=new RunnerRegistry(path,{});
  try{assert.equal(reader.getPluginRuntime(manifest.id).owner,'1'.repeat(32));}finally{reader.close();}
});

test('only one fixed Runner may resolve an owner; wrong/old pools and a replacement daemon fail closed after WAL restart',async t=>{
  const {path,store}=fixture(t);
  await store.init();
  const legacy=new RunnerRegistry(path,{});
  assert.throws(()=>new RunnerRegistry(path,env(1)),{status:409});
  store.bindRunnerTopology(sealed);
  const registration=store.registerPlugin(manifest);
  const owner=registration.owner,slot=runnerSlot(owner,2);
  try{assert.throws(()=>legacy.getPluginRuntime(manifest.id),{status:409});}finally{legacy.close();}
  for(const query of ['DELETE FROM mcp_runner_topology',"UPDATE mcp_runner_topology SET daemon='B'",
    'INSERT OR REPLACE INTO mcp_runner_topology SELECT * FROM mcp_runner_topology']){
    assert.throws(()=>store.pluginAccessWrite(db=>db.exec(query)),/runner topology/);
  }
  await store.close();await store.init();
  assert.deepEqual(store.runnerTopology(),sealed);
  store.bindRunnerTopology(sealed);
  assert.throws(()=>store.bindRunnerTopology(),{status:409});
  assert.throws(()=>store.bindRunnerTopology({...sealed,daemon:'replacement'}),{status:409});
  assert.throws(()=>store.bindRunnerTopology({...sealed,members:3}),{status:409});
  assert.throws(()=>new RunnerRegistry(path,{}),{status:409});
  assert.throws(()=>new RunnerRegistry(path,{...env(0),...pool([...sockets].reverse())}),{status:409});
  const selected=new RunnerRegistry(path,env(slot)),other=new RunnerRegistry(path,env(1-slot));
  try{
    selected.assertDaemon('fixture-A');
    assert.throws(()=>selected.assertDaemon('changed'),{status:409});
    assert.equal(selected.getPluginRuntime(manifest.id).owner,owner);
    assert.equal(selected.idFor(owner),manifest.id);
    assert.throws(()=>other.getPluginRuntime(manifest.id),{status:409});
    assert.throws(()=>other.idFor(owner),{status:409});
    assert.throws(()=>other.resources(owner),{status:409});
  }finally{selected.close();other.close();}
});
