// Real offline customer install, Runner-only Docker access, rollback and cold
// recovery. --desktop explicitly tests Docker Desktop rather than Linux host mode.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {mkdir,writeFile,copyFile,stat} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {packOfflinePlugin} from '@mcp-suite/plugin-sdk/offline';
import {deliveryFixture,docker} from './delivery-fixture.mjs';
import {kitImage,writeKit,readNativeKit} from './managed-delivery-kit.mjs';

const [option,path]=process.argv.slice(2);
const desktop=option==='--desktop',prepare=option==='--prepare',from=option==='--from';
const blocked=process.env.MCP_SMOKE_EXPECT_MANAGED_BLOCKED==='1';
assert.ok(process.argv.length===2||!blocked&&(process.argv.length===3&&desktop||process.argv.length===4&&(prepare||from)&&path),
  'usage: smoke-plugin-managed-delivery.mjs [--desktop | --prepare <new-directory> | --from <trusted-kit>]');
const output=path&&resolve(path),prepared=from?await readNativeKit(output):undefined;
const id='fixture.managed',base='plugins/'+id;
const {dir,project,origin,api,install,build,pack,compose,cleanup,signedPackage,privateKey,admin}
  =await deliveryFixture(id,desktop?'build-managed-desktop':'build-managed',{output,prepared});
const fixture='mcp-managed-app:'+project,candidate=fixture+'-candidate';
const runtimeLabel='io.mcp-suite.runtime.owner',resourceLabel='io.mcp-suite.resource.owner';
const marker=randomBytes(16).toString('hex');
let owner;
const offlineIds=new Set();
const imageLabel='io.mcp-suite.test.delivery';
const publisher=prepared?.project??project;
const manifest=(image,version,writeVersion)=>({
  schemaVersion:1,id,version,capabilities:['mcp'],runtime:{kind:'container',image,port:8080,healthPath:'/health'},
  resources:{services:['postgres','redis'],storage:{mountPath:'/data'}},
  readiness:{requiredTools:['proof']},dataSchema:{writeVersion,readVersions:[1,2]},
});
const resource=kind=>'mcp-resource-'+owner+'-'+kind;
const registry='/var/lib/mcp-control/control.sqlite';
const volumeCli=(action,directory)=>JSON.parse(compose('run','--rm','--no-deps','-T','runner','node',
  'dist/plugin-data-backup.js',action,registry,id,directory));
async function setState(desiredState){
  await api(base+'/desired-state','PUT',{desiredState});
  const target=desiredState==='enabled'?'ready':'stopped';
  let current;
  for(let i=0;i<240;i++){
    current=await api(base);
    if(current.observedState===target)return;
    await sleep(250);
  }
  throw Error('Expected '+target+', got '+current.observedState+': '+(current.error??''));
}
async function invoke(key,value){
  const client=new Client({name:'delivery-proof',version:'1.0.0'},{versionNegotiation:{mode:'legacy'}});
  const transport=new StreamableHTTPClientTransport(new URL(origin+'/mcp/'+id),{requestInit:{headers:{connection:'close',authorization:'Bearer '+key}}});
  try{
    await client.connect(transport,{timeout:10000});
    const result=await client.callTool({name:'proof',arguments:value?{value}:{}},undefined,{timeout:10000});
    assert.equal(result.content[0].text,marker);
  }finally{await transport.terminateSession().catch(()=>{});await client.close();}
}
function checkResources(write){
  const entries=JSON.parse(docker(['inspect','--format','{{json .Config.Env}}','mcp-plugin-'+owner]));
  const secret=key=>new URL(entries.find(v=>v.startsWith(key+'=')).slice(key.length+1)).password+'\n';
  const query=write?"CREATE TABLE proof(value text); INSERT INTO proof VALUES ('"+marker+"'); SELECT value FROM proof;":'SELECT value FROM proof;';
  const pg=docker(['exec','-i',resource('postgres'),'sh','-c',
    'IFS= read -r PGPASSWORD; export PGPASSWORD; exec psql -X -q -h "$(hostname)" -U plugin -d plugin -v ON_ERROR_STOP=1 -At'],
    secret('MCP_RESOURCE_POSTGRES_URL')+query+'\n');
  assert.equal(pg,marker);
  const redis=(...args)=>docker(['exec','-i',resource('redis'),'sh','-c',
    'IFS= read -r REDISCLI_AUTH; export REDISCLI_AUTH; exec redis-cli --raw --user plugin "$@"','redis',...args],secret('MCP_RESOURCE_REDIS_URL'));
  if(write)assert.equal(redis('SET','proof',marker),'OK');
  assert.equal(redis('GET','proof'),marker);
}
function removeImage(ref){
  if(!ref)return;
  const found=docker(['image','ls','-q','--filter','label='+imageLabel+'='+publisher,'--no-trunc']);
  if(!found)return;
  // The tag could have been removed after packaging. Only remove our own
  // label-bound image; never resolve a daemon's other dangling images.
  let proof;
  try{proof=docker(['image','inspect','--format','{{index .Config.Labels "'+imageLabel+'"}}',ref]);}
  catch{return;}
  assert.equal(proof,publisher);
  docker(['image','rm',ref]);
}

async function upload(file,{imageId}){
  assert.throws(()=>docker(['image','inspect',imageId]));
  offlineIds.add(imageId);
  const response=await fetch(origin+'/api/admin/plugin-packages/offline',{method:'POST',redirect:'error',duplex:'half',
    headers:{connection:'close',authorization:'Bearer '+admin,'content-type':'application/vnd.mcp-suite.offline','content-length':String((await stat(file)).size)},
    body:createReadStream(file),signal:AbortSignal.timeout(180000)});
  const uploaded=await response.json();
  assert.equal(response.status,201,uploaded.error);
  assert.equal(uploaded.imageId,imageId);assert.equal(uploaded.alreadyPresent,false);
  offlineIds.add(uploaded.daemonImageId);
}

async function drill(){
  assert.equal((await api('plugin-license')).mode,'licensed');
  const controller=compose('ps','-q','control-plane').trim(),runner=compose('ps','-q','runner').trim();
  assert.ok(controller&&runner&&controller!==runner);
  const mounts=id=>JSON.parse(docker(['inspect','--format','{{json .Mounts}}',id]));
  assert.ok(!mounts(controller).some(m=>m.Destination==='/var/run/docker.sock'));
  assert.ok(mounts(runner).some(m=>m.Destination==='/var/run/docker.sock'));
  assert.equal(docker(['inspect','--format','{{.HostConfig.NetworkMode}}',runner]),'none');
  compose('exec','-T','runner','node','-e','if(process.env.MCP_CONTROL_ADMIN_TOKEN||process.env.MCP_CONTROL_PLUGIN_MASTER_KEY)process.exit(1)');
  assert.equal(docker(['inspect','--format','{{.HostConfig.NetworkMode}}',controller]),desktop?'bridge':'host');
  if(prepared)await upload(kitImage(output,0),prepared.images[0]);
  else{
    const pinned=docker(['image','inspect','--format','{{index .RepoDigests 0}}',fixture]);
    await api('plugin-packages','POST',{package:signedPackage(manifest(pinned,'1.0.0',1))},201);
  }
  owner=(await api(base)).owner;assert.match(owner,/^[a-f0-9]{32}$/);
  await setState('enabled');
  const {key}=await api('plugin-keys','POST',{name:'delivery',grants:[id]},201);
  assert.equal((await api(base+'/resources')).filter(r=>r.mode==='managed').length,2);
  await invoke(key,marker);checkResources(true);
  console.log('PASS '+(desktop?'Docker Desktop bridge':'Docker host network')+' Compose: isolated Runner, authenticated MCP tool, PostgreSQL, Redis and file writes');

  if(prepared)await upload(kitImage(output,1),prepared.images[1]);
  else{
    const file=join(dir,'candidate.mcpoffline');
    const packed=await packOfflinePlugin(manifest(candidate,'1.1.0',2),privateKey,file);
    removeImage(candidate);
    await upload(file,packed);
  }
  const plan=await api(base+'/releases/1.1.0/upgrade-plan');
  assert.ok(plan.automaticAllowed&&plan.requiresCheckpoint&&plan.checkpointAvailable);
  console.log('PASS signed offline candidate imported from absent image through controller and Runner');
  const rolled=await api(base+'/releases/upgrade','POST',{version:'1.1.0',confirmBackwardCompatible:true},503);
  assert.equal(rolled.status,'rolled_back',rolled.error);assert.match(rolled.error,/initialize HTTP 503/);
  assert.ok(rolled.proof.rollback.checks.includes('tools/list'));
  assert.equal(rolled.checkpoint,'/var/lib/mcp-control/checkpoints/'+rolled.operationId);
  assert.equal((await api(base)).manifest.version,'1.0.0');
  await invoke(key);checkResources(false);
  console.log('PASS HTTP 200 but MCP initialize 503 rolled back; same key, three original data values');

  // Only throw away exactly three new fixture volumes after proving both
  // their owner labels and the complete backup. Never overwrite any volume.
  await setState('disabled');
  const checkpoint=JSON.parse(compose('exec','-T','runner','cat',rolled.checkpoint+'/manifest.json'));
  assert.equal(checkpoint.owner,owner);assert.equal(checkpoint.pluginId,id);
  assert.equal(checkpoint.volumes.length,3);
  compose('stop');
  const manual='/var/lib/mcp-control/manual-backup';
  assert.equal(volumeCli('backup',manual).volumes,3);
  assert.throws(()=>volumeCli('restore',manual),/已存在/);
  for(const kind of ['postgres','redis']){
    const name=resource(kind);
    assert.equal(docker(['inspect','--format','{{index .Config.Labels "'+resourceLabel+'"}} {{.State.Running}}',name]),owner+' false');
    docker(['rm',name]);
  }
  for(const v of checkpoint.volumes){
    assert.ok([runtimeLabel,resourceLabel].includes(v.label));
    assert.equal(docker(['volume','inspect','--format','{{index .Labels "'+v.label+'"}}',v.name]),owner);
    docker(['volume','rm',v.name]);
  }
  // Corrupt a disposable copy, not the upgrade checkpoint. The last bad file
  // must reject the entire set before any of the three volumes is recreated.
  compose('run','--rm','--no-deps','-T','runner','node','-e',
    'const f=require("node:fs"),d=process.argv[1],v=JSON.parse(f.readFileSync(d+"/manifest.json")).volumes.at(-1);'+
    'if(!/^[a-z0-9-]+[.]tar$/.test(v.file))process.exit(1);f.appendFileSync(d+"/"+v.file,"bad");',manual);
  assert.throws(()=>volumeCli('restore',manual),/归档校验失败/);
  const existing=new Set(docker(['volume','ls','--filter','name='+owner,'-q']).split(/\s+/));
  for(const v of checkpoint.volumes)assert.ok(!existing.has(v.name));
  assert.equal(volumeCli('restore',rolled.checkpoint).volumes,3);
  install('start');
  await setState('enabled');await invoke(key);checkResources(false);
  await setState('disabled');
  console.log('PASS standalone backup CLI, refusal to overwrite or partially restore corrupt data, cold checkpoint recovery and reads from all three recreated volumes');
}

async function buildImages(){
  const imageDir=join(dir,'image');await mkdir(imageDir);
  await copyFile('scripts/fixtures/managed-delivery.cjs',join(imageDir,'app.cjs'));
  await writeFile(join(imageDir,'Dockerfile'),[
    'FROM node:24-bookworm-slim','COPY app.cjs /app.cjs','ARG BROKEN=0','ENV BROKEN=$BROKEN',
    'LABEL '+imageLabel+'='+project,'RUN mkdir /data && chown node:node /data','USER node','CMD ["node","/app.cjs"]','',
  ].join('\n'));
  for(const image of [fixture,candidate]){
    docker(['build','--pull=false','--build-arg','BROKEN='+(image===candidate?'1':'0'),'-t',image,imageDir]);
  }
}

try{
  if(prepare)await mkdir(output,{mode:0o700});
  if(!blocked&&!prepared)await buildImages();
  if(prepare){
    await pack();
    await writeKit(output,project,privateKey,[manifest(fixture,'1.0.0',1),manifest(candidate,'1.1.0',2)]);
    console.log('Prepared signed offline fixture; run --from on an empty, same-architecture Linux daemon');
  }else if(blocked){
    await build();
    assert.throws(()=>install('install'),/Managed installation requires working Docker host networking/);
    assert.equal(compose('ps','--status','running','-q').trim(),'');
    assert.ok(compose('ps','--all','-q','control-plane').trim());
    console.log('PASS incompatible Linux host networking blocked; controller and Runner stopped, volume retained');
  }else{
    await build(...(prepared?[]:[fixture]));
    if(!prepared)removeImage(fixture);
    install('install');await drill();
  }
}finally{
  try{await cleanup();}
  finally{
    if(owner&&/^[a-f0-9]{32}$/.test(owner)){
      for(const label of [runtimeLabel,resourceLabel]){
        const owned=['--filter','label='+label+'='+owner];
        for(const id of docker(['ps','-aq',...owned]).split(/\s+/).filter(Boolean))docker(['rm','-f',id]);
        for(const name of docker(['volume','ls','-q',...owned]).split(/\s+/).filter(Boolean))docker(['volume','rm',name]);
        for(const id of docker(['network','ls','-q',...owned]).split(/\s+/).filter(Boolean))docker(['network','rm',id]);
      }
    }
    for(const ref of [fixture,candidate,...offlineIds])removeImage(ref);
  }
}
