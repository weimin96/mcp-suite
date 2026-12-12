// Real Docker integration: isolated per-registration data services, with owner-scoped cleanup.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mkdtemp,rm,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as sleep} from 'node:timers/promises';
import {Store} from '../apps/control-plane/src/db.js';
import {PluginConfig} from '../apps/control-plane/src/plugin-config.js';
import {PluginDockerDriver} from '../apps/control-plane/src/plugin-docker.js';
import {pluginDataBackup} from '../apps/control-plane/src/plugin-data-backup.js';
import {managedNetwork} from '../apps/control-plane/src/plugin-managed-resources.js';
const docker=(args:string[],input?:string)=>execFileSync('docker',args,{encoding:'utf8',input,timeout:30000,stdio:[input===undefined?'ignore':'pipe','pipe','pipe']}).trim();
const dir=await mkdtemp(join(tmpdir(),'mcp-resource-smoke-'));
const store=new Store(join(dir,'control.sqlite'));await store.init();
const driver=new PluginDockerDriver(docker(['context','inspect','--format','{{.Endpoints.docker.Host}}']),undefined,{postgres:'postgres:16-alpine',redis:'redis:7-alpine'});
const master=randomBytes(32),config=new PluginConfig(store,master);
const daemon=await driver.daemon();
const owners:string[]=[];
let fileVolume:string|undefined;
try{
  for(const id of ['fixture.resources.a','fixture.resources.b']){
    store.registerPlugin({schemaVersion:1,id,version:'1.0.0',capabilities:['mcp'],runtime:{kind:'container',image:'node:22-bookworm',port:8080},resources:{services:['postgres','redis']}});
    store.setPluginDesiredState(id,'enabled');
    owners.push(store.getPluginRuntime(id).owner);
  }
  const start=async(id:string,owner:string)=>{
    const allocations=config.managed(id,daemon,true);
    let error:unknown;
    for(let i=0;i<25;i++){
      try{assert.equal(await driver.ensureResources(owner,allocations,()=>{}),managedNetwork(owner));return allocations;}
      catch(e){error=e;await sleep(500);}
    }
    throw error;
  };
  const [a,b]=await Promise.all([start('fixture.resources.a',owners[0]),start('fixture.resources.b',owners[1])]);
  const pg=(owner:string,pass:string,sql:string)=>docker(['exec','-i','mcp-resource-'+owner+'-postgres','sh','-c','IFS= read -r PGPASSWORD; export PGPASSWORD; exec psql -X -h "$(hostname)" -U plugin -d plugin -v ON_ERROR_STOP=1 -At'],pass+'\n'+sql+'\n');
  const redis=(owner:string,pass:string,...command:string[])=>docker(['exec','-i','mcp-resource-'+owner+'-redis','sh','-c','IFS= read -r REDISCLI_AUTH; export REDISCLI_AUTH; exec redis-cli --raw --user plugin "$@"','redis',...command],pass+'\n');
  const get=(resources:typeof a,kind:string)=>resources.find(r=>r.kind===kind)!.password;
  assert.notEqual(get(a,'postgres'),get(b,'postgres'));
  assert.notEqual(get(a,'redis'),get(b,'redis'));
  const env=config.runtime('fixture.resources.a').env;
  assert.equal(new URL(env.MCP_RESOURCE_POSTGRES_URL).hostname,'mcp-resource-'+owners[0]+'-postgres');
  assert.equal(new URL(env.MCP_RESOURCE_REDIS_URL).hostname,'mcp-resource-'+owners[0]+'-redis');
  assert.equal(pg(owners[0],get(a,'postgres'),'SELECT rolsuper FROM pg_roles WHERE rolname=current_user;'),'f');
  assert.match(pg(owners[0],get(a,'postgres'),"CREATE TABLE proof (value text); INSERT INTO proof VALUES ('alpha'); SELECT value FROM proof;"),/alpha/);
  assert.equal(pg(owners[1],get(b,'postgres'),"SELECT to_regclass('public.proof') IS NULL;"),'t');
  assert.throws(()=>pg(owners[1],get(a,'postgres'),'SELECT 1;'));
  assert.equal(redis(owners[0],get(a,'redis'),'SET','proof','alpha'),'OK');
  assert.equal(redis(owners[0],get(a,'redis'),'GET','proof'),'alpha');
  assert.equal(redis(owners[1],get(b,'redis'),'GET','proof'),'');
  assert.match(redis(owners[1],get(a,'redis'),'GET','proof'),/NOAUTH|WRONGPASS/);
  for(const owner of owners)for(const kind of ['postgres','redis']){
    const proof=JSON.parse(docker(['inspect','--format','{{json .HostConfig.PortBindings}}','mcp-resource-'+owner+'-'+kind]));
    assert.ok(!proof||!Object.keys(proof).length);
  }
  await driver.stopResources(owners[0],a,()=>{});
  await start('fixture.resources.a',owners[0]);
  assert.equal(pg(owners[0],get(a,'postgres'),'SELECT value FROM proof;'),'alpha');
  assert.equal(redis(owners[0],get(a,'redis'),'GET','proof'),'alpha');
  const serialized=JSON.stringify(store.pluginAccessRead(db=>db.prepare('SELECT secret FROM mcp_plugin_resources').all()));
  assert.ok(!serialized.includes(get(a,'postgres'))&&!serialized.includes(get(a,'redis')));
  console.log('PASS real PostgreSQL role/data isolation, Redis credential/data isolation, no published resource ports, restart persistence and encrypted credentials');
  const owner=owners[0],plugin='fixture.resources.a';
  const backupDir=join(dir,'business-backup');
  const backupEnv={...process.env,MCP_CONTROL_PLUGIN_DOCKER_HOST:docker(['context','inspect','--format','{{.Endpoints.docker.Host}}'])};
  await assert.rejects(pluginDataBackup('backup',join(dir,'control.sqlite'),plugin,backupDir,backupEnv),/停用/);
  fileVolume='mcp-plugin-'+owner+'-'+'1'.repeat(32);
  docker(['volume','create','--label','io.mcp-suite.runtime.owner='+owner,fileVolume]);
  docker(['run','--rm','--network','none','--mount','type=volume,src='+fileVolume+',dst=/data','node:22-bookworm','sh','-c','printf fixture-document > /data/report.txt']);
  await driver.stopResources(owner,a,()=>{});
  store.setPluginDesiredState(plugin,'disabled');
  const lock=store.acquirePluginRuntime();
  try{await assert.rejects(pluginDataBackup('backup',join(dir,'control.sqlite'),plugin,backupDir,backupEnv),/已由其他插件运行控制器/);}finally{lock();}
  const saved=await pluginDataBackup('backup',join(dir,'control.sqlite'),plugin,backupDir,backupEnv);
  assert.equal(saved.volumes,3);
  await assert.rejects(pluginDataBackup('restore',join(dir,'control.sqlite'),plugin,backupDir,backupEnv),/已存在/);
  // Simulate loss of fixture volumes only; never remove a non-fixture resource.
  for(const kind of ['postgres','redis']){
    const name='mcp-resource-'+owner+'-'+kind;
    assert.equal(docker(['inspect','--format','{{index .Config.Labels "io.mcp-suite.resource.owner"}}',name]),owner);
    assert.equal(docker(['inspect','--format','{{.State.Running}}',name]),'false');
    docker(['rm',name]);docker(['volume','rm',name+'-data']);
  }
  docker(['volume','rm',fileVolume]);
  const archivePath=join(backupDir,fileVolume+'.tar');
  const original=await readFile(archivePath);
  const corrupted=Buffer.from(original);corrupted[0]^=1;
  await writeFile(archivePath,corrupted);
  await assert.rejects(pluginDataBackup('restore',join(dir,'control.sqlite'),plugin,backupDir,backupEnv),/校验失败/);
  await writeFile(archivePath,original);
  // Exercise a copied source registry/manifest with a different source daemon
  // identity, using the real local Docker service as the recovery target.
  // This tests rebind and physical contents, not a second Docker host.
  const sourceDaemon='fixture-source-daemon';
  const metaPath=join(backupDir,'manifest.json');
  const meta=JSON.parse(await readFile(metaPath,'utf8'));meta.daemon=sourceDaemon;
  await writeFile(metaPath,JSON.stringify(meta));
  store.pluginAccessWrite(db=>db.prepare("UPDATE mcp_plugin_resources SET daemon=? WHERE runtime_owner=? AND mode='managed'").run(sourceDaemon,owner));
  await assert.rejects(pluginDataBackup('restore',join(dir,'control.sqlite'),plugin,backupDir,backupEnv),/守护进程/);
  assert.equal((await pluginDataBackup('restore-portable',join(dir,'control.sqlite'),plugin,backupDir,backupEnv)).volumes,3);
  assert.ok(store.pluginAccessRead(db=>db.prepare("SELECT daemon FROM mcp_plugin_resources WHERE runtime_owner=? AND mode='managed'").all(owner)).every(r=>r.daemon===daemon));
  store.setPluginDesiredState(plugin,'enabled');
  await start(plugin,owner);
  assert.equal(pg(owner,get(a,'postgres'),'SELECT value FROM proof;'),'alpha');
  assert.equal(redis(owner,get(a,'redis'),'GET','proof'),'alpha');
  assert.equal(docker(['run','--rm','--network','none','--mount','type=volume,src='+fileVolume+',dst=/data,readonly','node:22-bookworm','cat','/data/report.txt']),'fixture-document');
  assert.equal(pg(owners[1],get(b,'postgres'),"SELECT to_regclass('public.proof') IS NULL;"),'t');
  console.log('PASS real cold backup, tamper rejection, no overwrite, portable daemon rebind (simulated source identity), restore PostgreSQL, Redis and file contents');

}finally{
  driver.close();await store.close();
  if(fileVolume){try{if(docker(['volume','inspect','--format','{{index .Labels "io.mcp-suite.runtime.owner"}}',fileVolume])===owners[0])docker(['volume','rm',fileVolume]);}catch{}}
  for(const owner of owners){
    for(const kind of ['postgres','redis']){
      const name='mcp-resource-'+owner+'-'+kind;
      try{if(docker(['inspect','--format','{{index .Config.Labels "io.mcp-suite.resource.owner"}}',name])===owner)docker(['rm','-f',name]);}catch{}
      const volume=name+'-data';
      try{if(docker(['volume','inspect','--format','{{index .Labels "io.mcp-suite.resource.owner"}}',volume])===owner)docker(['volume','rm',volume]);}catch{}
    }
    try{if(docker(['network','inspect','--format','{{index .Labels "io.mcp-suite.resource.owner"}}',managedNetwork(owner)])===owner)docker(['network','rm',managedNetwork(owner)]);}catch{}
  }
  await rm(dir,{recursive:true,force:true});
}
