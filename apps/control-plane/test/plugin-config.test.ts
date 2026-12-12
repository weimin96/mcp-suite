import {CONTROL_SCHEMA_VERSION} from '../src/control-schema.js';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {chmod,mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {validatePluginManifest} from '@mcp-suite/control-contracts/plugin-manifest';
import {Store} from '../src/db.js';
import {PluginConfig,pluginMasterKey} from '../src/plugin-config.js';
import {snapshot} from '../src/snapshot.js';

const input = {
  schemaVersion: 1, id: 'sample.plugin', version: '1.0.0', capabilities: ['mcp'],
  runtime: {kind: 'container', image: 'sample:1', port: 8000, mcpPath: 'api/mcp', healthPath: '/health'},
  config: [
    {key: 'RETRIES', label: '重试次数', type: 'number', default: 2, min: 1, max: 3, options: [1,2,3]},
    {key: 'FEATURE', type: 'boolean'},
    {key: 'PASSWORD', type: 'secret', required: true},
    {key: 'MCP_UPSTREAM_TOKEN', type: 'secret'},
  ],
};
const manifest = validatePluginManifest(input);

test('manifest accepts v1 endpoints and bounded config declarations', () => {
  assert.deepEqual(manifest, input);
  for (const runtime of [
    {kind: 'container', image: 'sample:1', port: 0},
    {kind: 'container', image: 'sample:1', port: 65536},
    {kind: 'container', image: 'sample:1', mcpPath: '//evil.invalid/mcp'},
    {kind: 'container', image: 'sample:1', appPath: '/a/../b'},
    {kind: 'container', image: 'sample:1', healthPath: '/a?token=abc'},
    {kind: 'container', image: 'sample:1', cmd: ['sh']},
    {kind: 'container', image: 'sample:1', volumes: ['/var/run/docker.sock']},
    {kind: 'remote', url: 'http://localhost', healthUrl: 'http://user:pass@localhost'},
  ]) assert.throws(() => validatePluginManifest({...input, runtime}));
  for (const config of [
    [{key: 'PASSWORD', type: 'secret', options: ['secret']}],
    [{key: 'PASSWORD', type: 'secret', default: 'secret'}],
    [{key: 'RATE', type: 'number', min: 2, max: 1}],
    [{key: 'RATE', type: 'number', default: 2, options: [1,3]}],
  ]) assert.throws(() => validatePluginManifest({...input, config}));
});

test('configuration is transactional, frozen writes are rejected, and secrets remain encrypted across restore', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mcp-plugin-config-'));
  const path = join(dir,'db.sqlite');
  const store = new Store(path);
  const restored = new Store(join(dir,'backup.sqlite'), {mustExist: true});
  t.after(async () => {await store.close(); await restored.close(); await rm(dir,{recursive:true,force:true});});
  await store.init();
  store.registerPlugin(manifest);
  store.registerPlugin({...manifest,id:'second.plugin'});
  assert.notEqual(store.getPluginRuntime(manifest.id).owner,store.getPluginRuntime('second.plugin').owner);
  assert.deepEqual(store.listPluginRuntimes({limit:1,offset:1}),[{...store.getPluginRuntime('second.plugin'),hasManaged:false}]);
  const secret = randomBytes(24).toString('hex');
  const masterKey = randomBytes(32);
  assert.deepEqual(pluginMasterKey({MCP_CONTROL_PLUGIN_MASTER_KEY:masterKey.toString('hex')}), masterKey);
  assert.throws(() => pluginMasterKey({MCP_CONTROL_PLUGIN_MASTER_KEY:'invalid'}), /MCP_CONTROL_PLUGIN_MASTER_KEY/);
  const config = new PluginConfig(store,masterKey);
  const {owner}=store.getPlugin(manifest.id);
  assert.deepEqual(config.get(manifest.id), {owner,configRevision:1,values:{RETRIES:2},secrets:[]});
  assert.throws(() => config.runtime(manifest.id), /必填/);
  assert.throws(() => new PluginConfig(store).update(manifest.id,{values:{PASSWORD:secret}}), /主密钥|MASTER_KEY/);
  assert.throws(() => config.update(manifest.id,{values:{FEATURE:true,RETRIES:0}}), /声明/);
  assert.deepEqual(config.get(manifest.id), {owner,configRevision:1,values:{RETRIES:2},secrets:[]});
  assert.deepEqual(config.update(manifest.id,{values:{PASSWORD:secret,RETRIES:3,FEATURE:false}}),
    {owner,configRevision:2,values:{RETRIES:3,FEATURE:false},secrets:['PASSWORD']});
  assert.equal(config.runtime(manifest.id).env.PASSWORD,secret);
  const revision = store.getPluginRuntime(manifest.id).revision;
  config.update(manifest.id,{values:{RETRIES:3}});
  assert.equal(store.getPluginRuntime(manifest.id).revision,revision);
  assert.throws(() => config.update(manifest.id,{values:{PASSWORD:null}}), /必填/);
  assert.throws(() => config.update(manifest.id,{values:{PASSWORD:'fake\nADDED=value'}}), /声明/);
  assert.throws(() => config.update(manifest.id,JSON.parse('{"values":{"__proto__":{"leaked":true}}}')), /配置键/);
  config.update(manifest.id,{values:{FEATURE:null,RETRIES:null}});
  assert.deepEqual(config.get(manifest.id), {owner,configRevision:3,values:{RETRIES:2},secrets:['PASSWORD']});
  await store.freezeAndExport();
  assert.throws(() => config.update(manifest.id,{values:{FEATURE:true}}), /冻结/);
  await snapshot(path,join(dir,'backup.sqlite'));
  assert.equal((await readFile(join(dir,'backup.sqlite'))).includes(secret),false);
  await restored.init();
  assert.deepEqual(new PluginConfig(restored).get(manifest.id), {owner,configRevision:3,values:{RETRIES:2},secrets:['PASSWORD']});
  assert.equal(new PluginConfig(restored,masterKey).runtime(manifest.id).env.PASSWORD,secret);
  assert.throws(() => new PluginConfig(restored,randomBytes(32)).runtime(manifest.id), /无法解密/);
});

test('v6 and v7 SQLite snapshots preserve manifests and migrate to the current schema', async t => {
  const dir = await mkdtemp(join(tmpdir(),'mcp-plugin-upgrade-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  for (const version of [6,7]) {
    const path = join(dir,'legacy-'+version+'.sqlite');
    const backup = join(dir,'restore-'+version+'.sqlite');
    const old = new DatabaseSync(path);
    try {
      const migration = [
        '001-registry','002-default-layers','003-spaces','004-catalog-epoch','005-shares','006-plugins',
      ];
      for (const name of migration) old.exec(await readFile(new URL('../sql/'+name+'.sql',import.meta.url),'utf8'));
      const legacyManifest = {schemaVersion:1,id:'legacy',version:'1.0.0',capabilities:['mcp'],runtime:{kind:'container',image:'sample:1'}};
      old.prepare("INSERT INTO mcp_plugins(id,manifest,desired_state,created_at,updated_at) VALUES(?,?,'enabled',?,?)")
        .run('legacy',JSON.stringify(legacyManifest),'2026-12-01T00:00:00.000Z','2026-12-01T00:00:00.000Z');
      if (version === 7) old.exec(await readFile(new URL('../sql/007-plugin-runtime.sql',import.meta.url),'utf8'));
      old.exec('PRAGMA application_id=1296257107; PRAGMA user_version='+version);
    } finally {old.close();}
    await chmod(path,0o600);
    await snapshot(path,backup);
    const store = new Store(backup,{mustExist:true});
    try {
      await store.init();
      assert.equal(store.getPlugin('legacy').desiredState,'enabled');
      assert.deepEqual(store.getPlugin('legacy').manifest.runtime,{kind:'container',image:'sample:1'});
      assert.match(store.getPluginRuntime('legacy').owner,/^[a-f0-9]{32}$/);
      assert.equal(store.pluginAccessRead(db=>db.prepare('PRAGMA user_version').get()?.user_version),CONTROL_SCHEMA_VERSION);
      assert.equal(store.pluginAccessRead(db=>db.prepare('SELECT count(*) AS count FROM mcp_plugin_keys').get()?.count),0);
    } finally {await store.close();}
  }
});

test('readiness is a bounded MCP contract or an explicit plugin-local read-only check',()=>{
  const readiness={requiredTools:['reports.read'],uiResources:['ui://reports/index.html'],selfTest:{method:'GET',path:'/ready',readOnly:true}};
  assert.deepEqual(validatePluginManifest({...input,readiness}).readiness,readiness);
  for(const candidate of [{},{requiredTools:[]},{requiredTools:['a','a']},{uiResources:['https://example.test']},
    {selfTest:{method:'GET',path:'/',readOnly:true}},{selfTest:{method:'POST',path:'/ready',readOnly:true}},
    {selfTest:{method:'GET',path:'/ready'}},{selfTest:{method:'GET',path:'/ready?mode=all',readOnly:true}}]){
    assert.throws(()=>validatePluginManifest({...input,readiness:candidate}),/readiness/);
  }
  assert.throws(()=>validatePluginManifest({...input,config:[{key:'MCP_WORKLOAD_IDENTITY',type:'secret'}]}),/config/);
});

test('SQLite write fences protect concurrent administrators, including unchanged runtime generations',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'mcp-config-fence-'));
  const db=join(dir,'control.sqlite'),left=new Store(db),right=new Store(db);
  t.after(async()=>{await left.close();await right.close();await rm(dir,{recursive:true,force:true});});
  await left.init();await right.init();
  const id='sample.remote',remote=validatePluginManifest({...input,id,runtime:{kind:'remote',url:'http://localhost:65000/mcp'}});
  left.registerPlugin(remote);
  const first=new PluginConfig(left),second=new PluginConfig(right);
  const original=first.get(id),other=second.get(id);
  assert.deepEqual(original,other);
  const modified=first.update(id,{values:{RETRIES:3}},original);
  assert.equal(modified.configRevision,2);
  assert.equal(left.getPluginRuntime(id).revision,0);
  assert.throws(()=>second.update(id,{values:{RETRIES:1}},other),{status:412});
  assert.throws(()=>right.setPluginDesiredState(id,'enabled',other),{status:412});
  assert.deepEqual(second.update(id,{values:{RETRIES:3}},modified),modified);
  const running=left.setPluginDesiredState(id,'enabled',modified);
  assert.equal(running.configRevision,3);
  assert.throws(()=>right.restartPlugin(id,modified),{status:412});
  const stopped=right.setPluginDesiredState(id,'disabled',running);
  assert.throws(()=>left.unregisterPlugin(id,undefined,undefined,running),{status:412});
  left.unregisterPlugin(id,undefined,undefined,stopped);
  const replacement=right.registerPlugin({...remote,version:'1.0.1'});
  assert.equal(replacement.configRevision,original.configRevision);
  assert.notEqual(replacement.owner,original.owner);
  assert.throws(()=>first.update(id,{values:{RETRIES:1}},original),{status:412});
  assert.throws(()=>first.rotateManaged(id,'postgres',replacement.owner,0,original),{status:412});
  assert.deepEqual(second.get(id).values,{RETRIES:2});
});
