// Real, isolated Docker acceptance. Only removes fixture-owned resources.
import assert from 'node:assert/strict';
import {randomBytes,generateKeyPairSync,createHash,sign} from 'node:crypto';
import {execFileSync, spawn} from 'node:child_process';
import {mkdtemp, mkdir, writeFile, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {DatabaseSync} from 'node:sqlite';
import {request as unixRequest} from 'node:http';
import {pluginManagementTag} from '../packages/plugin-sdk/src/index.mjs';
const fixture=randomBytes(8).toString('hex');
const image='mcp-suite-fixture:'+fixture;
const signed=process.env.MCP_SMOKE_SIGNED_UPGRADE==='1';
const dataSchema=signed&&process.env.MCP_SMOKE_DATA_SCHEMA==='1';
const extraImages=[];
const licenseTest=process.env.MCP_SMOKE_LICENSE_STOP==='1';
const licenseKeys=licenseTest?generateKeyPairSync('ed25519'):undefined;
const makeLicense=(entitlements,issuedAt)=>{const payload=Buffer.from(JSON.stringify({customer:'Fixture',installationId:fixture,issuedAt:new Date(issuedAt).toISOString(),expiresAt:new Date(Date.now()+3600000).toISOString(),entitlements}));return {payload:payload.toString('base64url'),signature:sign(null,payload,licenseKeys.privateKey).toString('base64url')};};
const pair=signed?generateKeyPairSync('ed25519'):undefined;
const canonical=v=>Array.isArray(v)?'['+v.map(canonical).join(',')+']':v&&typeof v==='object'?'{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonical(v[k])).join(',')+'}':JSON.stringify(v);
const dir=await mkdtemp(join(tmpdir(),'mcp-suite-container-'));
const path=join(dir,'control.sqlite');
const token=randomBytes(32).toString('base64url');
const logSecret=randomBytes(32).toString('hex');
const pluginId='fixture.container';
const managed=process.env.MCP_SMOKE_MANAGED_RESOURCES==='1';
const isolated=process.env.MCP_SMOKE_PRIVATE_NETWORK==='1';
if(managed&&isolated)throw Error('Separate managed and private fixtures');
const docker=(args,opts={})=>execFileSync('docker',args,{encoding:'utf8',timeout:120000,stdio:['ignore','pipe','pipe'],...opts}).trim();
const socket=docker(['context','inspect','--format','{{.Endpoints.docker.Host}}']);
const isolatedRunner=process.env.MCP_SMOKE_ISOLATED_RUNNER==='1';
const runnerDir=isolatedRunner?await mkdtemp('/tmp/mcp-runner-'):undefined;
const runnerSocket=runnerDir&&join(runnerDir,'r.sock');
let control,runner,owner,origin;
async function request(url,method='GET',payload,key=token,session,expected){
 const response=await fetch(origin+url,{method,headers:{authorization:'Bearer '+key,accept:'application/json, text/event-stream',...(expected&&{'If-Match':pluginManagementTag(expected)}),...(payload===undefined?{}:{'content-type':'application/json'}),...(session?{'mcp-session-id':session}: {})},body:payload===undefined?undefined:JSON.stringify(payload),signal:AbortSignal.timeout(method==='POST'&&(url.endsWith('/restart')||url.endsWith('/upgrade'))?180000:10000),redirect:'error'});
 const text=await response.text();
 let data;try{data=JSON.parse(text)}catch{}
 return {status:response.status,data,session:response.headers.get('mcp-session-id')};
}
async function admin(path,method='GET',payload,status=200){
 const snapshot=method!=='GET'&&path.startsWith('plugins/'+pluginId)?await admin('plugins/'+pluginId):undefined;
 const result=await request('/api/admin/'+path,method,payload,token,undefined,snapshot);assert.equal(result.status,status,JSON.stringify(result.data));return result.data;
}
async function wait(state){
 let last;
 for(let i=0;i<160;i++){
  const r=await admin('plugins/'+pluginId);
  if(r.observedState===state)return r;
  last=r;
  await sleep(250);
 }
 throw Error('timeout '+state+' '+JSON.stringify(last));
}
async function stop(){
 if(control?.exitCode===null){control.kill('SIGTERM');await Promise.race([new Promise(r=>control.once('close',r)),sleep(5000)]);if(control.exitCode===null)control.kill('SIGKILL');}
}
try{
 docker(['image','inspect','node:22-bookworm']);
 await writeFile(join(dir,'Dockerfile'), 'FROM node:22-bookworm\nCOPY server.mjs /server.mjs\nARG FIXTURE_VERSION=1\nENV FIXTURE_VERSION=$FIXTURE_VERSION\nRUN mkdir /data && chown node:node /data\nVOLUME ["/data"]\nUSER node\nEXPOSE 8080\nCMD ["node","/server.mjs"]\n');
 await writeFile(join(dir,'server.mjs'), `import {createServer} from 'node:http';
import {existsSync,readFileSync,writeFileSync} from 'node:fs';
import {connect} from 'node:net';
async function checkResources(){
 for(const variable of ['MCP_RESOURCE_POSTGRES_URL','MCP_RESOURCE_REDIS_URL']){
  if(!process.env[variable])continue;
  const url=new URL(process.env[variable]);
  await new Promise((resolve,reject)=>{const socket=connect({host:url.hostname,port:Number(url.port)});socket.setTimeout(1500);socket.once('connect',()=>{socket.destroy();resolve()});socket.once('error',reject);socket.once('timeout',()=>{socket.destroy();reject(Error('resource timeout'))})});
 }
}
console.log('fixture startup proof');console.error('fixture stderr proof '+process.env.LOG_PROOF_TOKEN);
const f='/data/counter';const count=Number(existsSync(f)?readFileSync(f,'utf8'):0)+1;writeFileSync(f,String(count));
const server=createServer(async(req,res)=>{
 if(req.url==='/health'){try{await checkResources();res.end('ok')}catch{res.writeHead(503);res.end('resource unavailable')}return;}
 if(req.url!=='/mcp'){res.writeHead(404);res.end();return;}
 if(req.method==='GET'){res.writeHead(405);res.end();return;}
 let body='';for await(const c of req)body+=c;const q=JSON.parse(body);
 if(process.env.FIXTURE_VERSION==='bad'&&q.method==='initialize'){res.writeHead(503);res.end('not ready');return;}
 if(q.id===undefined){res.writeHead(202);res.end();return;}
 const result=q.method==='initialize'?{protocolVersion:'2025-11-25',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}}:q.method==='tools/list'?{tools:[{name:'counter',inputSchema:{type:'object'}}]}:{content:[{type:'text',text:String(count)}]};
 res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({jsonrpc:'2.0',id:q.id,result}));
}).listen(8080,'0.0.0.0');
process.once('SIGTERM',()=>{server.closeAllConnections();server.close(()=>process.exit(0));});`);
 docker(['build','--pull=false','-t',image,dir]);
 const baseManifest={schemaVersion:1,id:pluginId,name:'Docker fixture',version:'1.0.0',capabilities:['mcp'],config:[{key:'LOG_PROOF_TOKEN',type:'secret',required:true}],runtime:{kind:'container',image,port:8080,healthPath:'/health'},...(managed?{resources:{services:['postgres','redis']}}:{}),...(isolated?{permissions:{network:'private'}}:{})};
 const packages=[];
 if(signed){
  await mkdir(join(dir,'package'));
  for(const [version,value] of [['1.0.0','1'],['1.1.0','2'],['1.2.0','bad']]){
   let tag=image;
   if(value!=='1'){tag=image+'-'+value;extraImages.push(tag);docker(['build','--pull=false','--build-arg','FIXTURE_VERSION='+value,'-t',tag,dir]);}
   const pinned=docker(['image','inspect','--format','{{index .RepoDigests 0}}',tag]);assert.match(pinned,/@sha256:[a-f0-9]{64}$/);
   const manifest={...baseManifest,version,runtime:{...baseManifest.runtime,image:pinned},...(dataSchema?{resources:{...baseManifest.resources,storage:{mountPath:'/data'}},dataSchema:{writeVersion:version==='1.0.0'?1:version==='1.1.0'?2:3,readVersions:[1,2,3]}}:{})};
   await writeFile(join(dir,'package','plugin-manifest.json'),JSON.stringify(manifest));
   const archive=execFileSync('tar',['--format','ustar','-czf','-','-C',dir,'package']);
   const digest=createHash('sha256').update(archive).digest('hex');
   packages.push({package:archive.toString('base64'),signature:sign(null,Buffer.from(canonical({manifest,digest})),pair.privateKey).toString('base64'),publicKey:pair.publicKey.export({type:'spki',format:'pem'}).toString()});
  }
 }
 let log='';
 if(isolatedRunner){
  let runnerLog='';
  runner=spawn(process.execPath,['apps/control-plane/dist/plugin-runner.js'],{env:{PATH:process.env.PATH,MCP_CONTROL_SQLITE_PATH:path,MCP_CONTROL_RUNNER_SOCKET:runnerSocket,MCP_CONTROL_PLUGIN_DOCKER_HOST:socket,...(managed?{MCP_CONTROL_MANAGED_RESOURCES:'1'}:{}),...(signed?{MCP_CONTROL_UPGRADE_BACKUP_DIR:join(dir,'checkpoints'),MCP_CONTROL_PLUGIN_REQUIRE_SIGNED:'1',MCP_CONTROL_PLUGIN_OFFLINE:'1',MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS:JSON.stringify([pair.publicKey.export({type:'spki',format:'der'}).toString('base64')])}:{})},stdio:['ignore','pipe','pipe']});
  runner.stdout.on('data',b=>runnerLog+=b);runner.stderr.on('data',b=>runnerLog+=b);
  for(let i=0;i<100&&!runnerLog.includes('Plugin Runner ready');i++){if(runner.exitCode!==null)break;await sleep(100);}
  assert.match(runnerLog,/Plugin Runner ready/);
 }
 control=spawn(process.execPath,['apps/control-plane/dist/main.js'],{env:{PATH:process.env.PATH,MCP_CONTROL_HOST:'127.0.0.1',MCP_CONTROL_PORT:'0',MCP_CONTROL_SQLITE_PATH:path,MCP_CONTROL_ADMIN_TOKEN:token,MCP_CONTROL_PLUGIN_DOCKER_ENABLED:'1',MCP_CONTROL_PLUGIN_DOCKER_HOST:isolatedRunner?'unix:///unavailable/for-control-plane.sock':socket,...(isolatedRunner?{MCP_CONTROL_RUNNER_SOCKET:runnerSocket}:{}),MCP_CONTROL_PLUGIN_MASTER_KEY:randomBytes(32).toString('hex'),...(licenseTest?{MCP_CONTROL_INSTALLATION_ID:fixture,MCP_CONTROL_PLUGIN_LICENSE:JSON.stringify(makeLicense([pluginId],Date.now()-5000)),MCP_CONTROL_PLUGIN_LICENSE_PUBLIC_KEY:licenseKeys.publicKey.export({type:'spki',format:'pem'}).toString()}:{}),...(signed?{MCP_CONTROL_UPGRADE_BACKUP_DIR:join(dir,'checkpoints'),MCP_CONTROL_PLUGIN_REQUIRE_SIGNED:'1',MCP_CONTROL_PLUGIN_OFFLINE:'1',MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS:JSON.stringify([pair.publicKey.export({type:'spki',format:'der'}).toString('base64')])}:{}),...(managed?{MCP_CONTROL_MANAGED_RESOURCES:'1',MCP_CONTROL_PLUGIN_MASTER_KEY:randomBytes(32).toString('hex')}:{})},stdio:['ignore','pipe','pipe']});
 control.stdout.on('data',b=>log+=b);control.stderr.on('data',b=>log+=b);
 for(let i=0;i<100;i++){const m=/Control Plane listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(log);if(m){origin=m[1];break;}if(control.exitCode!==null)break;await sleep(100);}
 assert.ok(origin,log);
 if(signed){for(const pkg of packages)await admin('plugin-packages','POST',{package:pkg},201);}else await admin('plugins','POST',baseManifest,201);
 const db=new DatabaseSync(path,{readOnly:true});try{owner=db.prepare('SELECT runtime_owner FROM mcp_plugins WHERE id=?').get(pluginId).runtime_owner;}finally{db.close();}
 await admin('plugins/'+pluginId+'/config','PUT',{values:{LOG_PROOF_TOKEN:logSecret}});
 await admin('plugins/'+pluginId+'/desired-state','PUT',{desiredState:'enabled'});await wait('ready');console.log('PASS initial Docker plugin ready');
 if(isolatedRunner){
  const invoke=(method,args)=>new Promise((resolve,reject)=>{
    const req=unixRequest({socketPath:runnerSocket,path:'/v1/operation',method:'POST',headers:{'content-type':'application/json'}},res=>{res.resume();res.on('end',()=>resolve(res.statusCode));});
    req.on('error',reject);req.end(JSON.stringify({method,args}));
  });
  assert.equal(await invoke('exec',{command:'docker ps'}),400);
  assert.equal(await invoke('stop',{fence:{id:pluginId,owner,revision:0}}),409);
  assert.equal(await invoke('stop',{fence:{id:pluginId,owner:'0'.repeat(32),revision:1}}),409);
  assert.equal((await admin('plugins/'+pluginId)).observedState,'ready');
  console.log('PASS independent Runner IPC, rejected arbitrary commands and stale/wrong ownership');
 }
 if(isolated){
  const info=JSON.parse(docker(['inspect','mcp-plugin-'+owner]));
  assert.deepEqual(Object.keys(info[0].NetworkSettings.Networks),['mcp-private-'+owner]);
  assert.equal(Object.keys(info[0].HostConfig.PortBindings??{}).length,0);
  // Test against a deliberately created external bridge peer, not an internet service.
  const peer='mcp-p2-peer-'+fixture;
  try{
   docker(['run','-d','--name',peer,'--network','bridge','node:22-bookworm','node','-e','require("http").createServer((q,r)=>r.end("external")).listen(8080,"0.0.0.0")']);
   const ip=docker(['inspect','--format','{{.NetworkSettings.Networks.bridge.IPAddress}}',peer]);
   assert.ok(ip);
   const blocked=docker(['exec','mcp-plugin-'+owner,'node','-e','fetch("http://"+process.argv[1]+":8080",{signal:AbortSignal.timeout(1000)}).then(()=>{console.log("REACHED");process.exitCode=1}).catch(()=>console.log("BLOCKED"))',ip]);
   assert.equal(blocked,'BLOCKED');
  }finally{try{docker(['rm','-f',peer]);}catch{}}
  console.log('PASS private application network, fixed inbound relay and blocked external bridge connection');
 }
 const metrics=await admin('plugins/'+pluginId+'/metrics');
 assert.equal(metrics.containers.length,managed?3:1);
 for(const item of metrics.containers){assert.equal(item.state,'running');assert.match(item.cpu,/^\d+(?:\.\d+)?%$/);assert.match(item.memory,/\//);}
 const usage=await admin('plugins/'+pluginId+'/volumes');assert.equal(usage.volumes.length,managed?3:1);
 assert.ok(usage.volumes.every(item=>item.name.includes(owner)&&typeof item.size==='string'));
 const logs=await admin('plugins/'+pluginId+'/logs?tail=100');
 assert.equal(logs.available,true);assert.match(logs.text,/fixture startup proof/);assert.match(logs.text,/fixture stderr proof \[REDACTED\]/);assert.ok(!logs.text.includes(logSecret));
 await admin('plugins/'+pluginId+'/logs?tail=999','GET',undefined,400);
 assert.equal((await request('/api/admin/plugins/'+pluginId+'/metrics','GET',undefined,'wrong')).status,401);
 console.log('PASS actual CPU/memory metrics, owner-scoped disk usage, bounded redacted stdout/stderr and admin authorization');
 const resourceCredentials=()=>{
  const entries=JSON.parse(docker(['inspect','--format','{{json .Config.Env}}','mcp-plugin-'+owner]));
  const read=(name)=>new URL(entries.find(value=>value.startsWith(name+'=')).slice(name.length+1)).password;
  return {postgres:read('MCP_RESOURCE_POSTGRES_URL'),redis:read('MCP_RESOURCE_REDIS_URL')};
 };
 const pg=(pass,sql)=>docker(['exec','-i','mcp-resource-'+owner+'-postgres','sh','-c','IFS= read -r PGPASSWORD; export PGPASSWORD; exec psql -X -h "$(hostname)" -U plugin -d plugin -v ON_ERROR_STOP=1 -At'],{input:pass+'\n'+sql+'\n',stdio:['pipe','pipe','pipe']});
 const redis=(pass,...args)=>docker(['exec','-i','mcp-resource-'+owner+'-redis','sh','-c','IFS= read -r REDISCLI_AUTH; export REDISCLI_AUTH; exec redis-cli --user plugin "$@"','redis',...args],{input:pass+'\n',stdio:['pipe','pipe','pipe']});
 let previousCredentials;
 if(managed){
  previousCredentials=resourceCredentials();
  assert.match(pg(previousCredentials.postgres,"CREATE TABLE rotation_probe(value text); INSERT INTO rotation_probe VALUES ('retained');"),/INSERT 0 1/);
  assert.equal(redis(previousCredentials.redis,'SET','rotation_probe','retained'),'OK');
  await admin('plugins/'+pluginId+'/resources/postgres/rotate','POST',undefined,409);
 }

 const {key}=await admin('plugin-keys','POST',{name:'fixture',grants:[pluginId]},201);
 async function count(){
  const endpoint='/mcp/'+pluginId;
  const init=await request(endpoint,'POST',{jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'fixture',version:'1'}}},key);
  assert.equal(init.status,200);assert.ok(init.session);
  const notified=await request(endpoint,'POST',{jsonrpc:'2.0',method:'notifications/initialized'},key,init.session);assert.equal(notified.status,202);
  const call=await request(endpoint,'POST',{jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'counter',arguments:{}}},key,init.session);
  assert.equal(call.status,200);return call.data.result.content[0].text;
 }
 assert.equal(await count(),'1');console.log('PASS MCP tool call');
 if(!managed&&!isolated){
  const actual=JSON.parse(docker(['inspect','--format','{{json .NetworkSettings.Networks}}','mcp-plugin-'+owner]));
  assert.deepEqual(Object.keys(actual),['mcp-outbound-'+owner]);
  console.log('PASS default per-plugin outbound bridge');
 }
 const quotas=JSON.parse(docker(['inspect','--format','{{json .HostConfig}}','mcp-plugin-'+owner]));
 assert.equal(quotas.NanoCpus,1000000000);assert.equal(quotas.Memory,512*1024*1024);
 console.log('PASS default application CPU and memory quotas');
 if(licenseTest){
  await admin('plugin-license','PUT',makeLicense(['fixture.other'],Date.now()-2000));
  assert.equal((await request('/mcp/'+pluginId,'POST',{jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'fixture',version:'1'}}},key)).status,403);
  await wait('error');
  assert.equal(docker(['ps','-aq','--filter','label=io.mcp-suite.runtime.owner='+owner]),'');
  assert.equal((await admin('plugins/'+pluginId)).desiredState,'enabled');
  if(managed)for(const kind of ['postgres','redis'])assert.equal(docker(['inspect','--format','{{.State.Running}}','mcp-resource-'+owner+'-'+kind]),'false');
  await admin('plugin-license','PUT',makeLicense([pluginId],Date.now()-1000));
  await wait('ready');assert.equal(await count(),'2');
  console.log('PASS license revocation stops application and managed resources, renewal restores desired state');
  await admin('plugins/'+pluginId+'/desired-state','PUT',{desiredState:'disabled'});await wait('stopped');
 }else{

 await admin('plugins/'+pluginId+'/restart','POST');await wait('ready');assert.equal(await count(),'2');console.log('PASS restart persisted volume');
 await admin('plugins/'+pluginId+'/desired-state','PUT',{desiredState:'disabled'});await wait('stopped');console.log('PASS stopped container');
 assert.equal(docker(['ps','-aq','--filter','label=io.mcp-suite.runtime.owner='+owner]),'');
 await admin('plugins/'+pluginId+'/desired-state','PUT',{desiredState:'enabled'});await wait('ready');assert.equal(await count(),'3');
 if(signed){
  const upgrade='plugins/'+pluginId+'/releases/upgrade';
  if(dataSchema){
   const plan=await admin('plugins/'+pluginId+'/releases/1.1.0/data-plan');
   assert.partialDeepStrictEqual(plan,{status:'compatible',from:1,to:2,requiresCheckpoint:true,currentVersion:'1.0.0',targetVersion:'1.1.0',automaticAllowed:true});
  }
  const updated=await admin(upgrade,'POST',{version:'1.1.0',confirmBackwardCompatible:true});
  assert.equal(updated.status,'succeeded');assert.equal(await count(),'4');
  assert.ok(updated.checkpoint);const checkpoint=JSON.parse(await readFile(join(updated.checkpoint,'manifest.json'),'utf8'));assert.equal(checkpoint.pluginVersion,'1.0.0');assert.equal(checkpoint.owner,owner);assert.ok(checkpoint.volumes.length>0);
  const rolled=await admin(upgrade,'POST',{version:'1.2.0',confirmBackwardCompatible:true},503);
  assert.equal(rolled.status,'rolled_back');
  assert.match(rolled.error,/initialize HTTP 503/);
  assert.ok(rolled.proof.rollback.checks.includes('tools/list'));
  assert.ok(rolled.checkpoint&&rolled.checkpoint!==updated.checkpoint);
  assert.equal((await admin('plugins/'+pluginId)).manifest.version,'1.1.0');
  assert.equal(await count(),'6');
  console.log('PASS signed update and automatic initialize-failure rollback despite healthy HTTP; preserved volume and key');
  if(dataSchema)console.log('PASS signed mutually readable data schema transitions require cold checkpoints');
 }
 await admin('plugins/'+pluginId+'/desired-state','PUT',{desiredState:'disabled'});await wait('stopped');
 if(managed){
  const resources=await admin('plugins/'+pluginId+'/resources');
  assert.equal(resources.filter(row=>row.mode==='managed').length,2);
  for(const kind of ['postgres','redis'])assert.equal(docker(['inspect','--format','{{.State.Running}}','mcp-resource-'+owner+'-'+kind]),'false');
  console.log('PASS automatic resource provisioning, plugin network connectivity and coordinated stop');
  for(const kind of ['postgres','redis']){
   const result=await admin('plugins/'+pluginId+'/resources/'+kind+'/rotate','POST');
   assert.equal(result.applyOnNextEnable,true);assert.ok(!Object.hasOwn(result,'password'));
   await wait('stopped');
  }
  await admin('plugins/'+pluginId+'/desired-state','PUT',{desiredState:'enabled'});await wait('ready');
  const next=resourceCredentials();
  assert.notEqual(next.postgres,previousCredentials.postgres);assert.notEqual(next.redis,previousCredentials.redis);
  assert.throws(()=>pg(previousCredentials.postgres,'SELECT 1;'));
  assert.match(redis(previousCredentials.redis,'GET','rotation_probe'),/NOAUTH|WRONGPASS/);
  assert.equal(pg(next.postgres,'SELECT value FROM rotation_probe;'),'retained');
  assert.equal(redis(next.redis,'GET','rotation_probe'),'retained');
  await admin('plugins/'+pluginId+'/desired-state','PUT',{desiredState:'disabled'});await wait('stopped');
  console.log('PASS managed PostgreSQL and Redis credential rotation, old credentials denied and data retained');

 }
 console.log('PASS real Docker create/health/MCP/restart/stop and persistent volume');
 }
}finally{
 await stop();
 if(runner?.exitCode===null){runner.kill('SIGTERM');await Promise.race([new Promise(r=>runner.once('close',r)),sleep(5000)]);if(runner.exitCode===null)runner.kill('SIGKILL');}
 if(runnerDir)await rm(runnerDir,{recursive:true,force:true});
 if(owner&&/^[a-f0-9]{32}$/.test(owner)){
  for(const id of docker(['ps','-aq','--filter','label=io.mcp-suite.runtime.owner='+owner]).split(/\s+/).filter(Boolean))docker(['rm','-f',id]);
  for(const name of docker(['volume','ls','-q','--filter','label=io.mcp-suite.runtime.owner='+owner]).split(/\s+/).filter(Boolean))docker(['volume','rm',name]);
  for(const name of docker(['network','ls','-q','--filter','label=io.mcp-suite.outbound.owner='+owner]).split(/\s+/).filter(Boolean))docker(['network','rm',name]);
  if(managed){
   for(const id of docker(['ps','-aq','--filter','label=io.mcp-suite.resource.owner='+owner]).split(/\s+/).filter(Boolean))docker(['rm','-f',id]);
   for(const name of docker(['volume','ls','-q','--filter','label=io.mcp-suite.resource.owner='+owner]).split(/\s+/).filter(Boolean))docker(['volume','rm',name]);
   for(const id of docker(['network','ls','-q','--filter','label=io.mcp-suite.resource.owner='+owner]).split(/\s+/).filter(Boolean))docker(['network','rm',id]);
  }
 }
 if(owner&&isolated){
   for(const id of docker(['ps','-aq','--filter','label=io.mcp-suite.private.owner='+owner]).split(/\s+/).filter(Boolean))docker(['rm','-f',id]);
   for(const id of docker(['network','ls','-q','--filter','label=io.mcp-suite.private.owner='+owner]).split(/\s+/).filter(Boolean))docker(['network','rm',id]);
 }
 for(const tag of [image,...extraImages])try{docker(['image','rm',tag])}catch{}
 await rm(dir,{recursive:true,force:true});
}
