import assert from 'node:assert/strict';
import {mkdtempSync,readdirSync,readFileSync,renameSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test,type TestContext} from 'node:test';
import {validatePluginManifest} from '@mcp-suite/control-contracts/plugin-manifest';
import {Store} from '../src/db.js';
import {PluginConfig} from '../src/plugin-config.js';
import {UpgradeOperation} from '../src/plugin-upgrade-operation.js';
import {RunnerRegistry} from '../src/plugin-runner-registry.js';

const id='runtime.lifecycle';
const manifest=validatePluginManifest({schemaVersion:1,id,version:'1.0.0',capabilities:['mcp'],
  runtime:{kind:'container',image:'fixture:1',port:8080}, config:[{key:'MODE',type:'string'}]});
async function setup(t:TestContext) {
  const dir=mkdtempSync(join(tmpdir(),'mcp-lifecycle-')),file=join(dir,'control.sqlite'),store=new Store(file);
  await store.init();store.registerPlugin(manifest);
  t.after(async()=>{await store.close();rmSync(dir,{recursive:true,force:true});});
  return {dir,file,store};
}

test('read callbacks cannot write around the freeze; a failed read cannot poison the next legitimate transaction',async t=>{
  const {store}=await setup(t);
  await store.freezeAndExport();
  assert.throws(()=>store.pluginAccessRead(db=>db.prepare('DELETE FROM mcp_plugins WHERE id=?').run(id)),/readonly/);
  const late=store.pluginAccessRead(db=>db.prepare('UPDATE mcp_control_state SET writes_frozen=0 WHERE singleton=1'));
  assert.throws(()=>late.run(),/readonly/);
  assert.throws(()=>store.setPluginDesiredState(id,'enabled'),{status:409});
  assert.throws(()=>late.run(),/readonly/);
  await store.thaw();
  assert.equal(store.setPluginDesiredState(id,'enabled').desiredState,'enabled');
});

test('persisted history never presents a previous generation as current or contradicts intent/daemon ownership',async t=>{
  const {store}=await setup(t);
  const {owner}=store.getPluginRuntime(id);
  assert.equal(store.notePluginObservation(id,owner,0,'ready',0),false);
  assert.equal(store.notePluginContainer(id,owner,0,'daemon-A'),false);
  assert.equal(store.notePluginObservation(id,owner,0,'stopped',0),true);
  store.setPluginDesiredState(id,'enabled');
  const history=()=>store.pluginRuntimeHistory(id,Number.MAX_SAFE_INTEGER,50);
  assert.equal(history().observation,null);
  assert.equal(store.notePluginObservation(id,owner,1,'stopped',0),false);
  assert.equal(store.notePluginObservation(id,owner,1,'ready',0),false);
  assert.equal(store.notePluginContainer(id,owner,1,'daemon-A'),true);
  assert.equal(store.notePluginContainer(id,owner,1,'daemon-B'),false);
  assert.equal(store.notePluginObservation(id,owner,1,'ready',0),true);
  store.setPluginDesiredState(id,'disabled');
  assert.equal(history().observation,null);
  assert.equal(history().events.filter(e=>e.event==='runtime_ready').length,1);
  assert.equal(store.notePluginObservation(id,owner,1,'ready',0),false);
  assert.equal(store.notePluginObservation(id,owner,2,'stopped',0),false);
  assert.equal(store.notePluginContainer(id,owner,2,null),true);
  assert.equal(store.notePluginObservation(id,owner,2,'stopped',0),true);
  assert.equal(history().observation?.phase,'stopped');
});

test('a competing connection cannot bypass a running operation without a management validator',async t=>{
  const {store,file}=await setup(t);
  const other=new Store(file,{mustExist:true});await other.init();
  t.after(()=>other.close());
  const {owner}=store.setPluginDesiredState(id,'enabled');
  const op=store.pluginAccessWrite(db=>UpgradeOperation.begin(db,id,owner,'1.0.0','2.0.0',{
    version:'1.0.0',runtimeRevision:1,checks:['initialize'],tools:1,resources:0,uiResources:0}));
  assert.throws(()=>other.restartPlugin(id),{status:409});
  assert.throws(()=>other.setPluginDesiredState(id,'disabled'),{status:409});
  const config=new PluginConfig(other);
  assert.throws(()=>config.update(id,{values:{MODE:'stale'}}),{status:409});
  assert.deepEqual(config.get(id).values,{});
  assert.equal(store.getPluginRuntime(id).revision,1);
  store.pluginAccessWrite(db=>{op.transition(db,'rolling_back');op.transition(db,'failed');});
  assert.equal(store.getPlugin(id).desiredState,'disabled');
  assert.equal(store.getPluginRuntime(id).revision,2);
  assert.equal(store.pluginUpgrade(id)?.status,'failed');
});

test('a live Runner refuses an unlinked registry instead of continuing to authorize from its stale file descriptor',async t=>{
  const {file,dir,store}=await setup(t);
  await store.close();
  const reader=new RunnerRegistry(file);
  try {
    const current=reader.getPluginRuntime(id);
    renameSync(file,join(dir,'replaced.sqlite'));
    assert.throws(()=>reader.getPluginRuntime(id),{status:503});
    assert.throws(()=>reader.idFor(current.owner),{status:503});
  }finally{reader.close();}
});

test('an upgrade cannot acquire a fence using a stale owner, stale evidence or a different manifest',async t=>{
  const {store}=await setup(t),{owner}=store.getPluginRuntime(id);
  const proof={version:'1.0.0',runtimeRevision:0,checks:['initialize'],tools:1,resources:0,uiResources:0};
  const begin=(who:string,from:string,evidence:typeof proof)=>store.pluginAccessWrite(db=>
    UpgradeOperation.begin(db,id,who,from,'2.0.0',evidence));
  assert.throws(()=>begin('0'.repeat(32),'1.0.0',proof),{status:409});
  assert.throws(()=>begin(owner,'1.1.0',{...proof,version:'1.1.0'}),{status:409});
  assert.throws(()=>begin(owner,'1.0.0',{...proof,version:'1.1.0'}),{status:409});
  assert.throws(()=>begin(owner,'1.0.0',{...proof,checks:[]}),{status:409});
  store.setPluginDesiredState(id,'enabled');
  assert.throws(()=>begin(owner,'1.0.0',proof),{status:409});
  assert.equal(store.pluginUpgrade(id),null);
  const active=begin(owner,'1.0.0',{...proof,runtimeRevision:1});
  store.interruptPluginUpgrades();
  assert.equal(store.pluginUpgrade(id)?.status,'interrupted');
  const after=store.getPluginRuntime(id);
  assert.equal(after.registration.desiredState,'disabled');
  assert.equal(after.revision,2);
  assert.equal(after.registration.configRevision,3);
  store.interruptPluginUpgrades();
  assert.deepEqual(store.getPluginRuntime(id),after);
  assert.throws(()=>store.pluginAccessWrite(db=>active.transition(db,'checkpointing')),{status:409});
});

test('a checkpoint rejects even a valid operation ID outside its exact phase before invoking the Docker driver',async t=>{
  const {store,dir}=await setup(t);
  const {owner}=store.getPluginRuntime(id);
  const op=store.pluginAccessWrite(db=>UpgradeOperation.begin(db,id,owner,'1.0.0','2.0.0',{
    version:'1.0.0',runtimeRevision:0,checks:['initialize'],tools:1,resources:0,uiResources:0}));
  const {pluginDataBackup}=await import('../src/plugin-data-backup.js');
  await assert.rejects(pluginDataBackup('backup',store,id,join(dir,'backup'),
    {MCP_CONTROL_PLUGIN_DOCKER_HOST:'unix://'+join(dir,'unused.sock')},
    {operationId:op.operationId,signal:new AbortController().signal}),/升级备份上下文已失效/);
});

test('one edit and runtime generation per release/portable restore, with atomic allocation fencing',async t=>{
  const {store}=await setup(t),original=store.getPluginRuntime(id);
  const {PluginRepository}=await import('../src/plugins.js');
  const target=validatePluginManifest({...manifest,version:'1.1.0'});
  const change=(from:typeof original,to:typeof manifest)=>store.pluginAccessWrite(db=>
    new PluginRepository(db).switchRelease(from,to));
  assert.throws(()=>change(original,{...target,id:'another.plugin'}),{status:409});
  assert.deepEqual(store.getPluginRuntime(id),original);
  change(original,target);
  const changed=store.getPluginRuntime(id);
  assert.equal(changed.owner,original.owner);
  assert.equal(changed.registration.configRevision,original.registration.configRevision+1);
  assert.equal(changed.revision,original.revision+1);
  assert.equal(changed.registration.manifest.version,'1.1.0');
  assert.throws(()=>change(original,target),{status:412});

  store.pluginAccessWrite(db=>db.prepare(`INSERT INTO mcp_plugin_resources
    (plugin_id,runtime_owner,kind,resource_id,endpoint,account_identity,secret,mode,daemon,created_at)
    VALUES (?,?,'redis','id','fixture','account','fixture','managed','source',?)`).run(id,original.owner,new Date().toISOString()));
  const restore=(snapshot:typeof original,count:number)=>store.restorePluginPortable(snapshot,'source','target',count,'fixture');
  assert.throws(()=>restore(original,1),{status:412});
  assert.throws(()=>restore(changed,2),{status:409});
  assert.throws(()=>restore({...changed,revision:changed.revision+1},1),{status:409});
  assert.equal(store.resources(original.owner)[0].daemon,'source');
  assert.deepEqual(store.getPluginRuntime(id),changed);
  restore(changed,1);
  const restored=store.getPluginRuntime(id);
  assert.equal(restored.registration.configRevision,changed.registration.configRevision+1);
  assert.equal(restored.revision,changed.revision+1);
  assert.equal(store.resources(original.owner)[0].daemon,'target');
  assert.throws(()=>restore(changed,1),{status:412});
  const {events}=store.pluginRuntimeHistory(id,Number.MAX_SAFE_INTEGER,50);
  assert.equal(events.filter(e=>e.event==='portable_restored').length,1);
  assert.equal(events.filter(e=>e.event==='release_switched').length,1);
});

test('a missing declared volume is not a stateless upgrade, even when another volume is present',async t=>{
  const {store}=await setup(t);
  const {assertVolumeCoverage,runtimeVolumeName}=await import('../src/plugin-runtime-volumes.js');
  const current=store.getPluginRuntime(id);
  const managed=[{kind:'redis',mode:'managed',daemon:'a'}] as const;
  assert.doesNotThrow(()=>assertVolumeCoverage(current,[],[]));
  assert.throws(()=>assertVolumeCoverage(current,[...managed],[]),/托管资源卷缺失/);
  const manifest=validatePluginManifest({...current.registration.manifest,resources:{storage:{mountPath:'/data'}}});
  const stored={...current,registration:{...current.registration,manifest}};
  const redis={name:'redis',kind:'redis'};
  assert.throws(()=>assertVolumeCoverage(stored,[...managed],[redis,{name:runtimeVolumeName(current.owner,'/old')}]),/插件数据卷缺失/);
  assert.doesNotThrow(()=>assertVolumeCoverage(stored,[...managed],[redis,{name:runtimeVolumeName(current.owner,'/data')}]));
});

// Compile-only capabilities: accidentally widening a projection or allowing
// I/O to outlive BEGIN IMMEDIATE must fail the normal workspace typecheck.
function transactionBoundaries(store:Store,runner:RunnerRegistry,reader:import('../src/plugin-data-backup.js').BackupRegistry){
  // @ts-expect-error a Promise can commit before its rejection
  store.pluginAccessWrite(async db=>db.prepare('SELECT 1').get());
  // @ts-expect-error the read snapshot also ends at return
  store.pluginAccessRead(async db=>db.prepare('SELECT 1').get());
  // @ts-expect-error isolated Runner never owns writable registry access
  runner.pluginAccessWrite;
  // @ts-expect-error checkpointing cannot run arbitrary registration queries
  reader.pluginAccessRead;
}

test('a failed Runner configuration cannot leave a SQLite lease blocking the next launch',async t=>{
  const {startPluginRunner}=await import('../src/plugin-runner.js');
  const dir=mkdtempSync('/tmp/mcp-runner-lock-');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const env={MCP_CONTROL_RUNNER_SOCKET:join(dir,'runner.sock'),MCP_CONTROL_PLUGIN_DOCKER_HOST:'invalid'};
  await assert.rejects(startPluginRunner(env),/DOCKER_HOST/);
  await assert.rejects(startPluginRunner(env),/DOCKER_HOST/);
  for(const key of ['MCP_CONTROL_MANAGED_RESOURCES','MCP_CONTROL_PLUGIN_OFFLINE']){
    await assert.rejects(startPluginRunner({MCP_CONTROL_RUNNER_SOCKET:env.MCP_CONTROL_RUNNER_SOCKET,[key]:'yes'}),new RegExp(key));
  }
});

test('platform boundaries: only the registry mutates lifecycle rows, controllers do not select transports or issue SQL',()=>{
  const root=new URL('../src/',import.meta.url);
  const source=(path:string)=>readFileSync(new URL(path,root),'utf8');
  const writers=readdirSync(root,{recursive:true,encoding:'utf8'})
    .filter(file=>file.endsWith('.ts')&&/\b(?:UPDATE|REPLACE\s+INTO|INSERT\s+INTO|DELETE\s+FROM)\s+mcp_plugins\b/i.test(source(file)));
  assert.deepEqual(writers,['plugins.ts']);
  for(const path of ['plugin-runtime.ts','plugin-container-reconciler.ts','plugin-upgrade-service.ts']){
    assert.doesNotMatch(source(path),/\.prepare\s*\(|\b(?:PluginRunnerClient|PluginDockerDriver)\b/,path);
  }
  for(const path of ['plugin-runner.ts','plugin-runner-registry.ts']){
    assert.doesNotMatch(source(path),/['"]\.\/db\.js['"]|\bnew\s+Store\b|\.pluginAccess(?:Read|Write)\b/,path);
  }
});
