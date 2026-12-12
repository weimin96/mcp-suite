import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {Store} from '../apps/control-plane/src/db.js';
import {PluginConfig} from '../apps/control-plane/src/plugin-config.js';
import {PluginResourcePool} from '../apps/control-plane/src/plugin-resource-pool.js';
const id='mcp-pool-smoke-'+randomBytes(6).toString('hex'),pg=id+'-pg',redis=id+'-redis';
const docker=(args:string[],input?:string)=>execFileSync('docker',args,{encoding:'utf8',input,timeout:30000,stdio:[input===undefined?'ignore':'pipe','pipe','pipe']}).trim();
const dir=await mkdtemp(join(tmpdir(),'mcp-shared-pool-'));
const store=new Store(join(dir,'control.sqlite'));await store.init();
const config=new PluginConfig(store,randomBytes(32)),pool=new PluginResourcePool(store,config,['postgres','redis']);
const secrets=[randomBytes(24).toString('hex'),randomBytes(24).toString('hex')];
const password=()=>randomBytes(32).toString('hex');
const wait=async(fn:()=>string,expected:string)=>{for(let i=0;i<40;i++){try{if(fn()===expected)return;}catch{}await sleep(500);}throw Error('fixture service not ready');};
try{
 docker(['network','create','--label','io.mcp-suite.test='+id,id]);
 docker(['run','-d','--rm','--name',pg,'--label','io.mcp-suite.test='+id,'--network',id,'--env-file','/dev/stdin','postgres:16-alpine'],'POSTGRES_PASSWORD='+password()+'\nPOSTGRES_INITDB_ARGS=--auth-host=scram-sha-256 --auth-local=trust\n');
 docker(['run','-d','--rm','--name',redis,'--label','io.mcp-suite.test='+id,'--network',id,'redis:7-alpine','redis-server','--save','','--appendonly','no']);
 await wait(()=>docker(['exec',pg,'pg_isready','-h','127.0.0.1','-U','postgres']), '127.0.0.1:5432 - accepting connections');
 await wait(()=>docker(['exec',redis,'redis-cli','ping']),'PONG');
 const redisAdmin=password();
 assert.equal(docker(['exec','-i',redis,'redis-cli','--raw'],'ACL SETUSER pool_admin reset on >'+redisAdmin+' ~* &* +@all\nACL SETUSER default off\n'),'OK\nOK');
 const redisAcl=(acl:string)=>docker(['exec','-i',redis,'sh','-c','IFS= read -r REDISCLI_AUTH; export REDISCLI_AUTH; exec redis-cli --raw --user pool_admin'],redisAdmin+'\n'+acl);
 const psql=(sql:string)=>docker(['exec','-i',pg,'psql','-X','-U','postgres','-d','postgres','-v','ON_ERROR_STOP=1','-At'],sql);
 psql('REVOKE CONNECT ON DATABASE postgres FROM PUBLIC; REVOKE CONNECT ON DATABASE template1 FROM PUBLIC;');
 for(let i=0;i<2;i++){
   const n=i?'b':'a',user='pool_'+n,db='db_'+n,ns='p_1234567'+i+':';
   psql("CREATE ROLE "+user+" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD '"+secrets[i]+"';\nCREATE DATABASE "+db+" OWNER "+user+";\nREVOKE CONNECT ON DATABASE "+db+" FROM PUBLIC;\n");
   const acl="ACL SETUSER "+user+" reset on >"+secrets[i]+" ~"+ns+"* -@all +ping +get +set\n";
   assert.equal(redisAcl(acl),'OK');
   pool.add({kind:'postgres',endpoint:'postgresql://'+user+'@'+pg+':5432/'+db,credential:secrets[i]});
   pool.add({kind:'redis',endpoint:'redis://'+user+'@'+redis+':6379/0',credential:secrets[i],namespace:ns});
   const plugin='fixture.pool.'+n;
   store.registerPlugin({schemaVersion:1,id:plugin,version:'1.0.0',capabilities:['mcp'],runtime:{kind:'container',image:'node:22-bookworm',port:8080},resources:{services:['postgres','redis']}});
   store.setPluginDesiredState(plugin,'enabled');
   const record=store.getPluginRuntime(plugin);pool.allocate(plugin,record.owner,record.revision);
 }
 const a=config.runtime('fixture.pool.a').env,b=config.runtime('fixture.pool.b').env;
 const query=(uri:string,sql:string,override?:string)=>{
   const u=new URL(uri);if(override)u.pathname='/'+override;
   return docker(['exec','-i',pg,'sh','-c','IFS= read -r PGPASSWORD; export PGPASSWORD; exec psql -X -h "$1" -U "$2" -d "$3" -v ON_ERROR_STOP=1 -At','psql',u.hostname,u.username,u.pathname.slice(1)],decodeURIComponent(u.password)+'\n'+sql);
 };
 const cmd=(uri:string,...args:string[])=>{
   const u=new URL(uri);
   return docker(['exec','-i',redis,'sh','-c','IFS= read -r REDISCLI_AUTH; export REDISCLI_AUTH; host="$1"; user="$2"; shift 2; exec redis-cli --raw -h "$host" --user "$user" "$@"','redis',u.hostname,u.username,...args],decodeURIComponent(u.password)+'\n');
 };
 assert.match(query(a.MCP_RESOURCE_POSTGRES_URL,"CREATE TABLE proof(value text); INSERT INTO proof VALUES ('alpha'); SELECT value FROM proof;"),/alpha/);
 assert.equal(query(b.MCP_RESOURCE_POSTGRES_URL,"SELECT to_regclass('public.proof') IS NULL;"),'t');
 assert.throws(()=>query(a.MCP_RESOURCE_POSTGRES_URL,'SELECT 1;','db_b'));
 assert.equal(cmd(a.MCP_RESOURCE_REDIS_URL,'SET',a.MCP_RESOURCE_REDIS_PREFIX+'proof','alpha'),'OK');
 assert.equal(cmd(a.MCP_RESOURCE_REDIS_URL,'GET',a.MCP_RESOURCE_REDIS_PREFIX+'proof'),'alpha');
 assert.match(cmd(b.MCP_RESOURCE_REDIS_URL,'GET',a.MCP_RESOURCE_REDIS_PREFIX+'proof'),/NOPERM/);
 assert.match(cmd(b.MCP_RESOURCE_REDIS_URL,'FLUSHALL'),/NOPERM/);
 assert.match(docker(['exec',redis,'redis-cli','GET','p_12345670:proof']),/NOAUTH/);
 assert.doesNotMatch(JSON.stringify(pool.list()),new RegExp(secrets.join('|')));
 console.log('PASS shared PostgreSQL: separate roles and databases; shared Redis: ACL namespace, no cross-key access or FLUSHALL; transactional account assignment');
}finally{
 await store.close();
 for(const name of [pg,redis])try{if(docker(['inspect','--format','{{index .Config.Labels "io.mcp-suite.test"}}',name])===id)docker(['rm','-f',name]);}catch{}
 try{if(docker(['network','inspect','--format','{{index .Labels "io.mcp-suite.test"}}',id])===id)docker(['network','rm',id]);}catch{}
 await rm(dir,{recursive:true,force:true});
}
