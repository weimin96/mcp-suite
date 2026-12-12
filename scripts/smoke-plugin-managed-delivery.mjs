// Real managed bundle installation. Linux host networking is required;
// a known unsupported local Docker Desktop can verify the fail-closed gate.
import assert from 'node:assert/strict';
import {generateKeyPairSync,randomBytes,sign,createHash} from 'node:crypto';
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdtemp,mkdir,writeFile,readFile,chmod,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createServer} from 'node:net';
import {once} from 'node:events';
import {pluginManagementTag} from '../packages/plugin-sdk/src/index.mjs';
const expectBlocked=process.env.MCP_SMOKE_EXPECT_MANAGED_BLOCKED==='1';
const dir=await mkdtemp(join(tmpdir(),'mcp-managed-delivery-')),bundle=join(dir,'bundle'),root=join(dir,'install');
const project='mcp-managed-fixture-'+randomBytes(5).toString('hex');
const tag='mcp-suite/control-plane:managed-offline',fixture='mcp-managed-app:'+project;
const run=(bin,args,options={})=>execFileSync(bin,args,{encoding:'utf8',timeout:240000,stdio:'pipe',...options});
let exists=false;
try{run('docker',['image','inspect',tag]);exists=true;}catch{}
if(exists){await rm(dir,{recursive:true,force:true});throw Error('Refuse to overwrite an existing managed offline tag');}
const portServer=createServer().listen(0,'127.0.0.1');await once(portServer,'listening');
const port=portServer.address().port;await new Promise(r=>portServer.close(r));
const admin=randomBytes(32).toString('base64url'),master=randomBytes(32).toString('hex');
const keys=generateKeyPairSync('ed25519'),pub=keys.publicKey.export({type:'spki',format:'pem'}).toString();
const payload=Buffer.from(JSON.stringify({customer:'Managed fixture',installationId:project,issuedAt:new Date(Date.now()-1000).toISOString(),expiresAt:new Date(Date.now()+3600000).toISOString(),entitlements:['fixture.managed']}));
const license={payload:payload.toString('base64url'),signature:sign(null,payload,keys.privateKey).toString('base64url')};
const signingKeys=generateKeyPairSync('ed25519');
const canonical=v=>Array.isArray(v)?'['+v.map(canonical).join(',')+']':v&&typeof v==='object'?'{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonical(v[k])).join(',')+'}':JSON.stringify(v);
const signedPackage=async manifest=>{
 const staging=join(dir,'release');await mkdir(staging);await mkdir(join(staging,'package'));await writeFile(join(staging,'package','plugin-manifest.json'),JSON.stringify(manifest));
 const archive=execFileSync('tar',['--format','ustar','-czf','-','-C',staging,'package']);
 const digest=createHash('sha256').update(archive).digest('hex');
 return {package:archive.toString('base64'),signature:sign(null,Buffer.from(canonical({manifest,digest})),signingKeys.privateKey).toString('base64'),publicKey:signingKeys.publicKey.export({type:'spki',format:'pem'}).toString()};
};
const env={...process.env,MCP_CONTROL_INSTALL_DIR:root,MCP_CONTROL_COMPOSE_PROJECT:project};
const composeArgs=['compose','-p',project,'--project-directory',root,'--env-file',join(root,'.env'),'-f',join(root,'compose.yml')];
const compose=(...args)=>run('docker',[...composeArgs,...args]);
let owner;
try{
  const imageDir=join(dir,'image');await mkdir(imageDir);
  await writeFile(join(imageDir,'Dockerfile'),'FROM node:22-bookworm\nCOPY app.cjs /app.cjs\nCMD ["node","/app.cjs"]\n');
  await writeFile(join(imageDir,'app.cjs'),`const {createServer}=require('node:http');const {connect}=require('node:net');
createServer(async(q,r)=>{
 if(q.url==='/mcp'&&q.method==='POST'){
  let text='';for await(const chunk of q)text+=chunk;
  const {id,method}=JSON.parse(text);
  if(method==='notifications/initialized'){r.writeHead(202).end();return;}
  if(method!=='initialize'&&method!=='tools/list'){r.writeHead(400).end();return;}
  const result=method==='initialize'?{protocolVersion:'2025-11-25',serverInfo:{name:'managed',version:'1'},capabilities:{tools:{}}}:{tools:[]};
  r.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({jsonrpc:'2.0',id,result}));return;
 }
 if(q.url!='/health'){r.writeHead(404);r.end();return}
 try{for(const key of ['MCP_RESOURCE_POSTGRES_URL','MCP_RESOURCE_REDIS_URL']){const url=new URL(process.env[key]);await new Promise((ok,bad)=>{const s=connect({host:url.hostname,port:Number(url.port)});s.setTimeout(1500);s.once('connect',()=>{s.destroy();ok()});s.once('error',bad);s.once('timeout',()=>{s.destroy();bad(Error('timeout'))})})}r.end('ok')}catch{r.writeHead(503);r.end('not ready')}
}).listen(8080,'0.0.0.0')`);
  run('docker',['build','--pull=false','-t',fixture,imageDir],{stdio:'inherit'});
  run(process.execPath,['scripts/plugin-delivery.mjs','build-managed',bundle,fixture],{stdio:'inherit'});
  run(process.execPath,['scripts/plugin-delivery.mjs','verify',bundle],{stdio:'inherit'});
  const gid=run('docker',['run','--rm','--pull','never','--mount','type=bind,src=/var/run/docker.sock,dst=/var/run/docker.sock,readonly','--entrypoint','sh','docker:29-cli','-c','stat -c %g /var/run/docker.sock']).trim();
  assert.match(gid,/^\d+$/);
  await mkdir(root,{mode:0o700});
  await writeFile(join(root,'.env'),[
    'MCP_CONTROL_PORT='+port,
    'MCP_CONTROL_ADMIN_TOKEN='+admin,
    'MCP_CONTROL_PLUGIN_MASTER_KEY='+master,
    'MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS='+JSON.stringify([signingKeys.publicKey.export({type:'spki',format:'der'}).toString('base64')]),
    'MCP_CONTROL_INSTALLATION_ID='+project,
    'MCP_CONTROL_DOCKER_GID='+gid,
    'MCP_CONTROL_PLUGIN_LICENSE_PUBLIC_KEY="'+pub.replace(/\n/g,'\\n')+'"'
  ].join('\n')+'\n',{mode:0o600});
  await writeFile(join(root,'license.json'),JSON.stringify(license),{mode:0o644});await chmod(join(root,'license.json'),0o644);
  const installed=spawnSync('sh',[join(bundle,'install.sh'),'install'],{cwd:bundle,env,encoding:'utf8',timeout:180000,maxBuffer:2*1024*1024});
  if(expectBlocked){
    assert.notEqual(installed.status,0);
    assert.match(installed.stderr??'',/Managed installation requires working Docker host networking/);
    assert.equal(compose('ps','--status','running','-q','control-plane').trim(),'');
    assert.ok(compose('ps','--all','-q','control-plane').trim());
    console.log('PASS managed bundle assembled; installed controller rejected incompatible host networking and stopped safely');
  }else{
    assert.equal(installed.status,0,installed.stderr);
    // Use the controller itself for the local admin call, even on hosts that
    // cannot expose the host network outside their VM.
    const api=(path,method='GET',body,expected)=>JSON.parse(compose('exec','-T','control-plane','node','-e','const [path,method,body,tag]=process.argv.slice(1);fetch("http://127.0.0.1:"+process.env.MCP_CONTROL_PORT+"/api/admin/"+path,{method,headers:{Authorization:"Bearer "+process.env.MCP_CONTROL_ADMIN_TOKEN,"content-type":"application/json",...(tag&&{"If-Match":tag})},...(body?{body}:{})}).then(async r=>{const text=await r.text();if(!r.ok)throw Error(text);console.log(text)})',path,method,body===undefined?'':JSON.stringify(body),expected?pluginManagementTag(expected):''));
    const pinned=run('docker',['image','inspect','--format','{{index .RepoDigests 0}}',fixture]).trim();
    api('plugin-packages','POST',{package:await signedPackage({schemaVersion:1,id:'fixture.managed',version:'1.0.0',capabilities:['mcp'],runtime:{kind:'container',image:pinned,port:8080,healthPath:'/health'},resources:{services:['postgres','redis']}})});
    api('plugins/fixture.managed/desired-state','PUT',{desiredState:'enabled'},api('plugins/fixture.managed'));
    const wait=async(state)=>{for(let i=0;i<160;i++){const r=api('plugins/fixture.managed');if(r.observedState===state)return r;await new Promise(r=>setTimeout(r,250));}throw Error('plugin did not reach '+state);};
    await wait('ready');
    const resources=api('plugins/fixture.managed/resources');assert.equal(resources.filter(r=>r.mode==='managed').length,2);
    owner=new URL(resources.find(r=>r.kind==='postgres').endpoint).hostname.match(/^mcp-resource-([a-f0-9]{32})-postgres$/)?.[1];assert.ok(owner);
    api('plugins/fixture.managed/desired-state','PUT',{desiredState:'disabled'},api('plugins/fixture.managed'));await wait('stopped');
    console.log('PASS managed offline deployment, automatic resource allocation, readiness and coordinated stop');
  }
}finally{
  try{compose('down','-v');}catch{}
  if(owner&&/^[a-f0-9]{32}$/.test(owner)){
    for(const label of ['io.mcp-suite.runtime.owner','io.mcp-suite.resource.owner']){
      for(const id of run('docker',['ps','-aq','--filter','label='+label+'='+owner]).trim().split(/\s+/).filter(Boolean))run('docker',['rm','-f',id]);
      for(const name of run('docker',['volume','ls','-q','--filter','label='+label+'='+owner]).trim().split(/\s+/).filter(Boolean))run('docker',['volume','rm',name]);
      for(const id of run('docker',['network','ls','-q','--filter','label='+label+'='+owner]).trim().split(/\s+/).filter(Boolean))run('docker',['network','rm',id]);
    }
  }
  for(const image of [tag,fixture])try{run('docker',['image','rm',image]);}catch{}
  await rm(dir,{recursive:true,force:true});
}
