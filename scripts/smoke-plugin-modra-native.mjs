// Native product acceptance: disposable control DB, real container, scoped key,
// browser Viewer, work persistence, revocation and restart. No deployed data.
import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {generateKeyPairSync,randomBytes} from 'node:crypto';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {createReadStream,statSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {createServer} from 'node:net';
import {once} from 'node:events';
import {DatabaseSync} from 'node:sqlite';
import {request} from 'node:http';
import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {packOfflinePlugin} from '../packages/plugin-sdk/src/offline.mjs';

const id='modra.mcp',random=randomBytes(8).toString('hex');
const image=process.env.MCP_SMOKE_MODRA_IMAGE;assert.ok(image,'Set MCP_SMOKE_MODRA_IMAGE to a locally built native Modra image');
const dir=await mkdtemp('/tmp/modra-native-'),runnerDir=await mkdtemp('/tmp/modra-native-r-');
const socket=join(runnerDir,'r.sock'),dbPath=join(dir,'control.sqlite'),staging=join(dir,'staging');
const adminToken=randomBytes(32).toString('hex'),secret=randomBytes(32).toString('hex');
const pair=generateKeyPairSync('ed25519'),key=pair.privateKey.export({type:'pkcs8',format:'pem'});
const trusted=JSON.stringify([pair.publicKey.export({type:'spki',format:'der'}).toString('base64')]);
const docker=args=>execFileSync('docker',args,{encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:120000}).trim();
const host=docker(['context','inspect','--format','{{.Endpoints.docker.Host}}']);
const children=[],clients=[],browsers=[];
let owner,base;
const wait=async(label,predicate,timeout=30000)=>{
 let last;const until=Date.now()+timeout;
 do{try{const value=await predicate();if(value)return value;}catch(e){last=e;}await sleep(200);}while(Date.now()<until);
 throw Error('Timed out '+label,{cause:last});
};
const launch=(entry,env,pattern)=>{
 const child=spawn(process.execPath,[entry],{env:{PATH:process.env.PATH,...env},stdio:['ignore','pipe','pipe']});
 children.push(child);let log='';
 child.stdout.on('data',b=>log+=b);child.stderr.on('data',b=>log+=b);
 return wait('start '+entry,()=>{if(child.exitCode!==null)throw Error(log);return pattern.exec(log);},15000);
};
async function admin(path,method='GET',body,status=200){
 const res=await fetch(base+'/api/admin/'+path,{method,headers:{authorization:'Bearer '+adminToken,...(body===undefined?{}:{'content-type':'application/json'})},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(180000)});
 const result=await res.json();assert.equal(res.status,status,JSON.stringify(result));return result;
}
async function connect(key,session='native-test'){
 const c=new Client({name:'native-cesium-proof',version:'1'},{versionNegotiation:{mode:'legacy'}});
 const transport=new StreamableHTTPClientTransport(new URL(base+'/mcp/'+id+'?sessionId='+session),{requestInit:{headers:{authorization:'Bearer '+key}}});
 await c.connect(transport);clients.push({c,transport});return c;
}
async function tool(c,name,args={}){
 const r=await c.callTool({name,arguments:args},undefined,{timeout:25000});
 assert.notEqual(r.isError,true,JSON.stringify(r));return r.structuredContent??JSON.parse(r.content[0].text);
}
function browser(session,origin,...args){
 return execFileSync('agent-browser',['--session',session,'--args','--use-mock-keychain,--no-proxy-server,--host-resolver-rules=MAP *.apps.example.test 127.0.0.1',...args],{encoding:'utf8',timeout:30000,stdio:['ignore','pipe','pipe'],env:{...process.env,AGENT_BROWSER_SESSION:session,AGENT_BROWSER_ARGS:'--use-mock-keychain',AGENT_BROWSER_DOWNLOAD_PATH:dir}}).trim();
}
async function closeClients(){
 for(const {c,transport} of clients.splice(0)){await transport.terminateSession().catch(()=>{});await c.close().catch(()=>{});}
}
function wire(url,cookie,options={}){
 return new Promise((resolve,reject)=>{
  const u=new URL(url),dest=new URL(u.pathname+u.search,base);
  const q=request(dest,{method:options.method??'GET',headers:{host:u.host,...(cookie?{cookie}:{}),...options.headers}},res=>{
   const chunks=[];res.on('data',c=>chunks.push(c));res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(chunks).toString('utf8')}));
  });q.setTimeout(10000,()=>q.destroy(Error('wire timeout')));q.on('error',reject);q.end(options.body);
 });
}
try{
 const input=JSON.parse(await readFile('products/modra/plugin/plugin-manifest.json','utf8'));
 const bundle=join(dir,'modra.mcpoffline');
 await packOfflinePlugin({...input,runtime:{...input.runtime,image}},key,bundle);
 const probe=createServer().listen(0,'127.0.0.1');await once(probe,'listening');const port=probe.address().port;await new Promise(r=>probe.close(r));
 const env={MCP_CONTROL_SQLITE_PATH:dbPath,MCP_CONTROL_RUNNER_SOCKET:socket,MCP_CONTROL_OFFLINE_BUNDLE_DIR:staging,MCP_CONTROL_PLUGIN_OFFLINE:'1',MCP_CONTROL_PLUGIN_REQUIRE_SIGNED:'1',MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS:trusted};
 await launch('apps/control-plane/dist/plugin-runner.js',{...env,MCP_CONTROL_PLUGIN_DOCKER_HOST:host},/Plugin Runner ready/);
 base=(await launch('apps/control-plane/dist/main.js',{...env,MCP_CONTROL_HOST:'127.0.0.1',MCP_CONTROL_PORT:String(port),MCP_CONTROL_ADMIN_TOKEN:adminToken,MCP_CONTROL_PLUGIN_MASTER_KEY:randomBytes(32).toString('hex'),MCP_CONTROL_PLUGIN_DOCKER_ENABLED:'1',MCP_CONTROL_PLUGIN_DOCKER_HOST:'unix:///unavailable-control.sock',MCP_CONTROL_APPLICATION_ORIGIN:'http://apps.example.test:'+port,MCP_CONTROL_PUBLIC_ORIGIN:'http://127.0.0.1:'+port},/Control Plane listening at (http:\/\/127\.0\.0\.1:\d+)/))[1];
 const uploaded=await fetch(base+'/api/admin/plugin-packages/offline',{method:'POST',headers:{authorization:'Bearer '+adminToken,'content-type':'application/vnd.mcp-suite.offline','content-length':String(statSync(bundle).size)},body:createReadStream(bundle),duplex:'half',signal:AbortSignal.timeout(180000)});
 assert.equal(uploaded.status,201,await uploaded.clone().text());
 const db=new DatabaseSync(dbPath,{readOnly:true});try{owner=String(db.prepare('SELECT runtime_owner FROM mcp_plugins WHERE id=?').get(id).runtime_owner);}finally{db.close();}
 await admin('plugins/'+id+'/config','PUT',{values:{MCP_UPSTREAM_TOKEN:secret,MODRA_WORKERS:1}});
 await admin('plugins/'+id+'/desired-state','PUT',{desiredState:'enabled'});
 await wait('native runtime ready',async()=>{const r=await admin('plugins/'+id);if(r.observedState==='error')throw Error(JSON.stringify(r));return r.observedState==='ready';});
 const grantA=await admin('plugin-keys','POST',{name:'native A',grants:[id]},201),grantB=await admin('plugin-keys','POST',{name:'native B',grants:[id]},201);
 const replacement=await admin('plugin-keys','POST',{name:'same space replacement',grants:[id],spaceId:grantA.record.spaceId},201);
 assert.notEqual(grantA.record.id,grantA.record.spaceId);
 assert.equal(replacement.record.spaceId,grantA.record.spaceId);
 assert.notEqual(grantB.record.spaceId,grantA.record.spaceId);
 let a=await connect(grantA.key),b=await connect(grantB.key);
 const project=await tool(a,'project_create',{name:'原生建模验收'});
 assert.ok(project.id);assert.equal(project.objects.length,1);
 assert.equal((await tool(b,'project_list')).length,0);
 const denied=await b.callTool({name:'project_get',arguments:{projectId:project.id}});assert.equal(denied.isError,true);
 const model=await tool(a,'model_inspect',{projectId:project.id});
 assert.ok(model);
 const exportInfo=await tool(a,'model_export',{projectId:project.id,format:'glb'});
 const entryA=await tool(a,'open_workbench'),entryB=await tool(b,'open_workbench');
 const app=new URL(entryA.viewerUrl);assert.match(app.pathname,/^\/__suite__\/native\/mcpscope_/);
 assert.equal((await wire(new URL('/',app).href)).status,401);
 const other=await wire(entryB.viewerUrl);assert.equal(other.status,303);
 const otherCookie=other.headers['set-cookie'][0].split(';')[0];
 assert.equal((await wire(entryB.viewerUrl)).status,401);
 assert.equal((await wire(new URL('/api/projects/'+project.id,app).href,otherCookie)).status,404);
 const session='modra-native-'+random;browsers.push(session);
 browser(session,app.origin,'open',entryA.viewerUrl);
 await wait('Chromium native workbench project loaded',()=>browser(session,app.origin,'eval','document.body.innerText.includes("原生建模验收")&&Boolean(document.querySelector("canvas"))')==='true',60000);
 const glb=browser(session,app.origin,'eval',`fetch(${JSON.stringify(exportInfo.downloadPath)}).then(async r=>({status:r.status,type:r.headers.get('content-type'),magic:new TextDecoder().decode((await r.arrayBuffer()).slice(0,4))}))`);
 const artifact=JSON.parse(glb);assert.deepEqual(artifact,{status:200,type:'model/gltf-binary',magic:'glTF'});
 assert.equal(browser(session,app.origin,'eval',`![...document.querySelectorAll('[aria-label]')].some(e=>e.getAttribute('aria-label')==='分享当前版本')`),'true');
 console.log('PASS Modra native signed installation, Chromium workbench, Rust GLB export, distinct Space scopes');
 await closeClients();
 await admin('plugins/'+id+'/desired-state','PUT',{desiredState:'disabled'});
 await wait('stopped',async()=> (await admin('plugins/'+id)).observedState==='stopped');
 await admin('plugins/'+id+'/desired-state','PUT',{desiredState:'enabled'});
 await wait('restarted',async()=> (await admin('plugins/'+id)).observedState==='ready');
 a=await connect(grantA.key);b=await connect(grantB.key);
 assert.deepEqual(await tool(a,'project_get',{projectId:project.id}),project);
 assert.equal((await tool(b,'project_list')).length,0);
 const reopened=await tool(a,'open_workbench');
 browser(session,app.origin,'open',reopened.viewerUrl);
 await wait('restarted workbench',()=>browser(session,app.origin,'eval','document.body.innerText.includes("原生建模验收")&&Boolean(document.querySelector("canvas"))')==='true',60000);
 // Capture a separate scoped event stream. Revoking A must close an active
 // HTTP stream, while B remains authorized to its own projects.
 const streamEntry=await tool(a,'open_workbench');
 const exchanged=await wire(streamEntry.viewerUrl);assert.equal(exchanged.status,303);
 const cookie=exchanged.headers['set-cookie'][0].split(';')[0];
 const stream=await new Promise((resolve,reject)=>{
  const path='/api/projects/'+project.id+'/events';
  const q=request(new URL(path,base),{headers:{host:app.host,cookie,accept:'text/event-stream'}},res=>{
   if(res.statusCode!==200){res.resume();reject(Error('SSE status '+res.statusCode));return;}
   let received='';let ended=false;res.on('end',()=>ended=true);res.on('close',()=>ended=true);res.on('error',()=>ended=true);
   res.on('data',chunk=>{received+=chunk;if(received.includes('event: revision'))resolve({ended:()=>ended,close:()=>q.destroy()});});
  });q.on('error',reject);q.setTimeout(15000,()=>q.destroy(Error('SSE timeout')));q.end();
 });
 try{
  await admin('plugin-keys/'+grantA.record.id,'DELETE');
  await wait('revoked SSE stream closed',stream.ended,12000);
  assert.equal((await wire(new URL('/api/projects',app).href,cookie)).status,401);
  await assert.rejects(connect(grantA.key));
  const replacementClient=await connect(replacement.key);
  assert.deepEqual(await tool(replacementClient,'project_get',{projectId:project.id}),project);
  assert.equal((await tool(b,'project_list')).length,0);
 }finally{stream.close();}
 console.log('PASS Modra persisted project after restart, revoked browser access and active SSE closed, other Key unaffected');
 await closeClients();
 await admin('plugins/'+id+'/desired-state','PUT',{desiredState:'disabled'});
 await wait('stopped',async()=> (await admin('plugins/'+id)).observedState==='stopped');
}finally{
 for(const session of browsers)try{browser(session,'','close');}catch{}
 await closeClients();
 for(const child of children.reverse())if(child.exitCode===null){child.kill('SIGTERM');await Promise.race([once(child,'close'),sleep(5000)]);if(child.exitCode===null)child.kill('SIGKILL');}
 if(owner&&/^[a-f0-9]{32}$/.test(owner)){
  for(const c of docker(['ps','-aq','--filter','label=io.mcp-suite.runtime.owner='+owner]).split(/\s+/).filter(Boolean))try{docker(['rm','-f',c]);}catch{}
  for(const v of docker(['volume','ls','-q','--filter','label=io.mcp-suite.runtime.owner='+owner]).split(/\s+/).filter(Boolean))try{docker(['volume','rm',v]);}catch{}
 }
 await rm(dir,{recursive:true,force:true});await rm(runnerDir,{recursive:true,force:true});
}
