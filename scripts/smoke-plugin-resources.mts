// Real Docker integration: isolated per-registration data services, with owner-scoped cleanup.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as sleep} from 'node:timers/promises';
import {Store} from '../apps/control-plane/src/db.js';
import {PluginConfig} from '../apps/control-plane/src/plugin-config.js';
import {PluginDockerDriver} from '../apps/control-plane/src/plugin-docker.js';
import {managedNetwork} from '../apps/control-plane/src/plugin-managed-resources.js';
const docker=(args:string[],input?:string)=>execFileSync('docker',args,{encoding:'utf8',input,timeout:30000,stdio:[input===undefined?'ignore':'pipe','pipe','pipe']}).trim();
const dir=await mkdtemp(join(tmpdir(),'mcp-resource-smoke-'));
const store=new Store(join(dir,'control.sqlite'));await store.init();
const driver=new PluginDockerDriver(docker(['context','inspect','--format','{{.Endpoints.docker.Host}}']),undefined,{postgres:'postgres:16-alpine',redis:'redis:7-alpine'});
const master=randomBytes(32),config=new PluginConfig(store,master);
const daemon=await driver.daemon();
const owners:string[]=[];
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
}finally{
  driver.close();await store.close();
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
