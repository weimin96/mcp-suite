import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,readdirSync,readFileSync,rmSync,chmodSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes,randomUUID} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {validatePluginManifest,type PluginManifest} from '@mcp-suite/control-contracts/plugin-manifest';
import {CONTROL_APPLICATION_ID,CONTROL_SCHEMA_VERSION} from '../src/control-schema.js';
import {Store} from '../src/db.js';
import {PluginRuntimeController} from '../src/plugin-runtime.js';
import {RunnerRegistry} from '../src/plugin-runner-registry.js';
import {assertRunnerWorkload} from '../src/plugin-runner.js';
import {UpgradeOperation} from '../src/plugin-upgrade-operation.js';
import {buildUpgradePlan} from '../src/plugin-upgrade-plan.js';

const manifest:PluginManifest={schemaVersion:1,id:'upgrade.fixture',version:'1.0.0',capabilities:['mcp'],
  runtime:{kind:'remote',url:'http://127.0.0.1:1/mcp',healthUrl:'http://127.0.0.1:1/health'}};

test('v18 → current preserves active and terminal upgrades and history exactly once; interruption cannot silently resume',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'upgrade-migrate-')),path=join(dir,'fixture.sqlite'),old=new DatabaseSync(path);
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const sql=new URL('../sql/',import.meta.url),active=randomUUID(),done=randomUUID();
  try{
    const files=readdirSync(sql).filter(file=>/^\d{3}-.+\.sql$/.test(file)&&Number(file.slice(0,3))<=18).sort();
    assert.equal(files.length,18);
    for(const file of files)old.exec(readFileSync(new URL(file,sql),'utf8'));
    old.exec('PRAGMA application_id='+CONTROL_APPLICATION_ID+'; PRAGMA user_version=18');
    for(const [id,operation,phase,status] of [['active',active,'starting','running'],['done',done,'completed','succeeded']]){
      const owner=randomBytes(16).toString('hex'),now=new Date().toISOString();
      old.prepare('INSERT INTO mcp_plugins(id,manifest,desired_state,created_at,updated_at,runtime_owner,runtime_revision) VALUES(?,?,?,?,?,?,7)')
        .run(id,JSON.stringify({...manifest,id}),id==='active'?'enabled':'disabled',now,now,owner);
      old.prepare('INSERT INTO mcp_plugin_upgrades(plugin_id,operation_id,runtime_owner,from_version,to_version,status,phase,updated_at,checkpoint) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(id,operation,owner,'0.9.0','1.0.0',status,phase,now,'/synthetic/checkpoint/'+id);
    }
  }finally{old.close();chmodSync(path,0o600);}
  assert.throws(()=>new RunnerRegistry(path),'Runner may not bootstrap a v18 file');
  const untouched=new DatabaseSync(path,{readOnly:true});
  try{assert.equal(untouched.prepare('PRAGMA user_version').get()?.user_version,18);}finally{untouched.close();}
  const store=new Store(path,{mustExist:true});
  await store.init();
  const controller=new PluginRuntimeController(store);
  try{
    assert.equal(store.pluginAccessRead(db=>db.prepare('PRAGMA user_version').get()?.user_version),CONTROL_SCHEMA_VERSION);
    assert.equal(store.pluginUpgrade('active')?.operationId,active);
    assert.equal(store.pluginUpgrade('done')?.operationId,done);
    assert.equal(store.pluginUpgrade('done')?.checkpoint,'/synthetic/checkpoint/done');
    for(const set of [
      "desired_state='disabled'","runtime_owner=lower(hex(randomblob(16)))","id='renamed'",
      "manifest=json_set(manifest,'$.version','1.1.0')","runtime_revision=6","runtime_revision=9",
    ]){
      assert.throws(()=>store.pluginAccessWrite(db=>db.exec("UPDATE mcp_plugins SET "+set+" WHERE id='active'")),/invalid plugin runtime generation/);
    }
    assert.equal(store.getPluginRuntime('active').revision,7);
    assert.equal(store.pluginRuntimeHistory('active',Number.MAX_SAFE_INTEGER,10).events.filter(e=>e.event==='upgrade_started').length,1);
    assert.deepEqual(store.pluginAccessRead(db=>db.prepare('PRAGMA foreign_key_check').all()),[]);
    assert.throws(()=>store.pluginAccessWrite(db=>db.exec("UPDATE mcp_plugin_upgrades SET status='succeeded' WHERE plugin_id='active'")),/CHECK/);
    assert.throws(()=>store.pluginAccessWrite(db=>db.exec("UPDATE mcp_plugin_upgrades SET proof='[]' WHERE plugin_id='done'")),/CHECK/);
    controller.start();
    assert.equal(store.pluginUpgrade('active')?.status,'interrupted');
    assert.equal(store.pluginUpgrade('active')?.checkpoint,'/synthetic/checkpoint/active');
    assert.equal(store.getPluginRuntime('active').revision,8);
    assert.equal(store.getPlugin('active').desiredState,'disabled');
    await assert.rejects(controller.resolve('active'),{status:503});
    assert.equal(store.pluginUpgrade('done')?.status,'succeeded');
    assert.equal(store.getPluginRuntime('done').revision,7);
    assert.equal(store.getPlugin('active').configRevision,2);
    assert.equal(store.getPlugin('done').configRevision,1);
    await controller.close();controller.start();
    assert.equal(store.getPluginRuntime('active').revision,8,'startup recovery is idempotent');
    const history=store.pluginRuntimeHistory('active',Number.MAX_SAFE_INTEGER,50).events;
    assert.equal(history.filter(event=>event.event==='upgrade_completed').length,1);
  } finally {await controller.close();await store.close();}
});

test('Runner only receives versioned registry projections and checks workload ownership/revision',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'runner-registry-')),path=join(dir,'test.sqlite'),store=new Store(path);
  try{
    assert.throws(()=>new RunnerRegistry(path));assert.equal(existsSync(path),false);
    await store.init();store.registerPlugin(manifest);
    const reader=new RunnerRegistry(path);
    try{
      const {owner,revision}=reader.getPluginRuntime(manifest.id);
      assert.equal(reader.idFor(owner),manifest.id);
      assert.equal('pluginAccessRead' in reader,false);assert.equal('pluginAccessWrite' in reader,false);
      assert.equal('init' in reader,false);
      const projection=store.pluginAccessRead(db=>db.prepare('PRAGMA table_info(mcp_runner_resources_v1)').all().map(row=>row.name));
      assert.deepEqual(projection,['runtime_owner','kind','mode','daemon']);
      store.setPluginDesiredState(manifest.id,'enabled');
      const active=reader.getPluginRuntime(manifest.id);
      assert.equal(active.revision,revision+1);
      const identity={MCP_WORKLOAD_IDENTITY:'mcpwork_'+owner+'.'+active.revision+'.'+'a'.repeat(43)};
      assert.doesNotThrow(()=>assertRunnerWorkload(identity,true,owner,active.revision));
      assert.throws(()=>assertRunnerWorkload(identity,true,owner,revision),{status:409});
      assert.throws(()=>assertRunnerWorkload(identity,true,'0'.repeat(32),active.revision),{status:409});
      assert.throws(()=>assertRunnerWorkload(identity,false,owner,active.revision),{status:400});
      store.setPluginDesiredState(manifest.id,'disabled');store.unregisterPlugin(manifest.id);
      store.registerPlugin(manifest);
      assert.equal(reader.idFor(owner),undefined);assert.notEqual(reader.getPluginRuntime(manifest.id).owner,owner);
    }finally{reader.close();}
  }finally{await store.close();rmSync(dir,{recursive:true,force:true});}
});

test('illegal operation jumps, stale owners, stale operation IDs and success without proof fail atomically',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'upgrade-invariant-')),store=new Store(join(dir,'test.sqlite'));
  try{
    await store.init();const {id}=manifest,{owner}=store.registerPlugin(manifest);
    const proof={version:'1.0.0',runtimeRevision:0,checks:['initialize'],tools:1,resources:0,uiResources:0};
    const op=store.pluginAccessWrite(db=>UpgradeOperation.begin(db,id,owner,'1.0.0','1.1.0',proof));
    assert.throws(()=>store.pluginAccessWrite(db=>op.transition(db,'starting')),{status:409});
    assert.throws(()=>store.pluginAccessWrite(db=>new UpgradeOperation(id,owner,randomUUID()).ensure(db)),{status:409});
    assert.throws(()=>store.pluginAccessWrite(db=>new UpgradeOperation(id,'0'.repeat(32),op.operationId).ensure(db)),{status:409});
    assert.throws(()=>store.pluginAccessWrite(db=>UpgradeOperation.begin(db,id,owner,'1.0.0','1.2.0',proof)),{status:409});
    assert.throws(()=>store.pluginAccessWrite(db=>op.saveCheckpoint(db,'/synthetic')),{status:409});
    assert.equal(store.pluginUpgrade(id)?.phase,'stopping');
    store.pluginAccessWrite(db=>{
      op.transition(db,'checkpointing');op.saveCheckpoint(db,'/synthetic');op.transition(db,'switching');
      op.transition(db,'starting');op.transition(db,'verifying');
    });
    assert.throws(()=>store.pluginAccessWrite(db=>op.transition(db,'succeeded')),{status:409});
    assert.throws(()=>store.pluginAccessWrite(db=>op.transition(db,'succeeded',{candidate:proof})),{status:409});
    assert.throws(()=>store.pluginAccessWrite(db=>op.transition(db,'succeeded',{candidate:{...proof,version:'1.1.0'}})),{status:409});
    assert.equal(store.pluginUpgrade(id)?.status,'running');
    store.pluginAccessWrite(db=>{op.transition(db,'rolling_back',{},'probe failed');op.transition(db,'failed');});
    assert.throws(()=>store.pluginAccessWrite(db=>op.transition(db,'rolled_back',{rollback:proof})),{status:409});
    assert.equal(store.pluginUpgrade(id)?.status,'failed');
    assert.equal(store.pluginUpgrade(id)?.error,'probe failed');
  }finally{await store.close();rmSync(dir,{recursive:true,force:true});}
});

test('upgrade plan compares reversible config, capability, permission and data constraints independently',()=>{
  const base:PluginManifest={...manifest,capabilities:['mcp','app'],runtime:{kind:'container',port:8000,image:'fixture:1'},
    permissions:{calls:['one','two']},resources:{storage:{mountPath:'/data'}},config:[{key:'OLD',type:'secret'}],
    dataSchema:{writeVersion:1,readVersions:[1,2]}};
  const target:PluginManifest={...base,version:'2.0.0',config:[{key:'NEW',type:'secret'}],permissions:{calls:['two','one']},
    configMigration:{fromVersion:'1.0.0',rename:{OLD:'NEW'}},dataSchema:{writeVersion:2,readVersions:[2,1]}};
  const context={registration:{manifest:base,owner:'0'.repeat(32),configRevision:1,desiredState:'enabled' as const,observedState:'ready' as const,createdAt:'',updatedAt:''},
    target,busy:false,stopped:false,verified:true,checkpointConfigured:true,externalResources:false};
  const decision=buildUpgradePlan(context);
  assert.equal(decision.plan.allowed,true);assert.equal(decision.plan.requiresCheckpoint,true);
  assert.deepEqual(decision.plan.configChanges,[{kind:'renamed',key:'OLD',to:'NEW'}]);
  assert.equal(decision.plan.manualAllowed,false);
  const unverified=buildUpgradePlan({...context,verified:false}).plan;
  assert.equal(unverified.automaticAllowed,false);assert.equal(unverified.blockers[0].code,'proof_required');
  assert.equal(buildUpgradePlan({...context,externalResources:true}).plan.allowed,false);
  assert.equal(buildUpgradePlan({...context,target:{...target,capabilities:['mcp']}}).plan.allowed,false);
  assert.equal(buildUpgradePlan({...context,target:{...target,permissions:{}}}).plan.requiresReauthorization,true);
  assert.equal(buildUpgradePlan({...context,target:{...target,configMigration:undefined}}).plan.allowed,false);
  const reverse=buildUpgradePlan({...context,registration:{...context.registration,manifest:target},target:base});
  assert.equal(reverse.rename.get('NEW'),'OLD');assert.equal(reverse.plan.allowed,true);
  assert.throws(()=>validatePluginManifest({...manifest,readiness:{selfTest:{method:'POST',path:'/check',readOnly:true}}}));
  assert.throws(()=>validatePluginManifest({...manifest,readiness:{selfTest:{method:'GET',path:'//other.example',readOnly:true}}}));
});

test('idle ticks never re-read all 500 plugins; event-tail recovery and bounded scheduling service every dirty registration',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'schedule-invariant-')),store=new Store(join(dir,'test.sqlite'));
  await store.init();
  let probes=0,inflight=0,maxActive=0;
  const controller=new PluginRuntimeController(store,{pollMs:20,retryDelaysMs:[],healthProbe:async()=>{
    probes++;inflight++;maxActive=Math.max(inflight,maxActive);await sleep(5);inflight--;throw Error('fixture unavailable');
  }});
  try{
    for(let index=0;index<500;index++)store.registerPlugin({...manifest,id:'schedule.'+index});
    const reads:string[]=[],read=store.getPluginRuntime.bind(store);
    store.getPluginRuntime=(id:string)=>{reads.push(id);return read(id);};
    controller.start();
    assert.equal(controller.list().length,500);
    assert.equal(controller.list({limit:10,offset:50}).length,10);
    await sleep(100);
    assert.equal(reads.length,0);assert.equal(probes,0);
    // Direct DB writes (other CLI process) do not call controller.schedule.
    for(let n=0;n<25;n++)store.setPluginDesiredState('schedule.'+n,'enabled');
    const deadline=Date.now()+3000;
    while(probes<25&&Date.now()<deadline)await sleep(10);
    assert.equal(probes,25);assert.ok(maxActive>0&&maxActive<=8);
    assert.equal(new Set(reads).size,25);
    assert.ok(reads.every(id=>Number(id.split('.')[1])<25));
  }finally{await controller.close();await store.close();rmSync(dir,{recursive:true,force:true});}
});
