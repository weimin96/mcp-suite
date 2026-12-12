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

const id='cesium.mcp',random=randomBytes(8).toString('hex');
const image=process.env.MCP_SMOKE_CESIUM_IMAGE;assert.ok(image,'Set MCP_SMOKE_CESIUM_IMAGE to a locally built native Cesium image');
const dir=await mkdtemp('/tmp/ce-native-'),runnerDir=await mkdtemp('/tmp/ce-native-r-');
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
 const input=JSON.parse(await readFile('products/cesium-mcp/plugin/plugin-manifest.json','utf8'));
 const bundle=join(dir,'cesium.mcpoffline');
 await packOfflinePlugin({...input,runtime:{...input.runtime,image}},key,bundle);
 const probe=createServer().listen(0,'127.0.0.1');await once(probe,'listening');const port=probe.address().port;await new Promise(r=>probe.close(r));
 const env={MCP_CONTROL_SQLITE_PATH:dbPath,MCP_CONTROL_RUNNER_SOCKET:socket,MCP_CONTROL_OFFLINE_BUNDLE_DIR:staging,MCP_CONTROL_PLUGIN_OFFLINE:'1',MCP_CONTROL_PLUGIN_REQUIRE_SIGNED:'1',MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS:trusted};
 await launch('apps/control-plane/dist/plugin-runner.js',{...env,MCP_CONTROL_PLUGIN_DOCKER_HOST:host},/Plugin Runner ready/);
 base=(await launch('apps/control-plane/dist/main.js',{...env,MCP_CONTROL_HOST:'127.0.0.1',MCP_CONTROL_PORT:String(port),MCP_CONTROL_ADMIN_TOKEN:adminToken,MCP_CONTROL_PLUGIN_MASTER_KEY:randomBytes(32).toString('hex'),MCP_CONTROL_PLUGIN_DOCKER_ENABLED:'1',MCP_CONTROL_PLUGIN_DOCKER_HOST:'unix:///unavailable-control.sock',MCP_CONTROL_APPLICATION_ORIGIN:'http://apps.example.test:'+port,MCP_CONTROL_PUBLIC_ORIGIN:'http://127.0.0.1:'+port},/Control Plane listening at (http:\/\/127\.0\.0\.1:\d+)/))[1];
 const uploaded=await fetch(base+'/api/admin/plugin-packages/offline',{method:'POST',headers:{authorization:'Bearer '+adminToken,'content-type':'application/vnd.mcp-suite.offline','content-length':String(statSync(bundle).size)},body:createReadStream(bundle),duplex:'half',signal:AbortSignal.timeout(180000)});
 assert.equal(uploaded.status,201,await uploaded.clone().text());
 const db=new DatabaseSync(dbPath,{readOnly:true});try{owner=String(db.prepare('SELECT runtime_owner FROM mcp_plugins WHERE id=?').get(id).runtime_owner);}finally{db.close();}
 await admin('plugins/'+id+'/config','PUT',{values:{MCP_UPSTREAM_TOKEN:secret,CESIUM_DEFAULT_LAYERS_JSON:JSON.stringify({schemaVersion:1,product:'cesium',nodes:[{kind:'group',id:'native',name:'原生插件图层',children:[]}]})}});
 await admin('plugins/'+id+'/desired-state','PUT',{desiredState:'enabled'});
 await wait('native runtime ready',async()=>{const r=await admin('plugins/'+id);if(r.observedState==='error')throw Error(JSON.stringify(r));return r.observedState==='ready';});
 const grantA=await admin('plugin-keys','POST',{name:'native A',grants:[id]},201),grantB=await admin('plugin-keys','POST',{name:'native B',grants:[id]},201);
 const replacement=await admin('plugin-keys','POST',{name:'same space replacement',grants:[id],spaceId:grantA.record.spaceId},201);
 assert.notEqual(grantA.record.id,grantA.record.spaceId);
 assert.equal(replacement.record.spaceId,grantA.record.spaceId);
 assert.notEqual(grantB.record.spaceId,grantA.record.spaceId);
 let a=await connect(grantA.key),b=await connect(grantB.key);
 const mapA=await tool(a,'showMap'),mapB=await tool(b,'showMap');
 assert.notEqual(mapA.sessionId,mapB.sessionId);assert.match(mapA.viewerUrl,/\/__suite__\/native\/mcpscope_/);
 assert.doesNotMatch(mapA.viewerUrl,new RegExp(secret+'|'+grantA.key));
 const app=new URL(mapA.viewerUrl);
 const unauth=await wire(new URL('/',app).href);assert.equal(unauth.status,401);
 const other=await wire(mapB.viewerUrl);assert.equal(other.status,303);
 const otherCookie=other.headers['set-cookie'][0].split(';')[0];
 assert.equal((await wire(mapB.viewerUrl)).status,401);
 const ticketA=new URLSearchParams(app.hash.slice(1)).get('nativeTicket');
 const stolen=await wire(new URL('/api/works?session='+mapA.sessionId,app).href,otherCookie,{headers:{authorization:'Bearer '+ticketA}});
 assert.equal(stolen.status,401,'wrong native app cookie must not reuse another viewer ticket');
 const session='ce-native-'+random;browsers.push(session);
 browser(session,app.origin,'open',mapA.viewerUrl);
 await wait('Chromium native Viewer connected',async()=> (await tool(a,'getMapContext')).connected);
 assert.equal(browser(session,app.origin,'eval','typeof Cesium !== "undefined"'),'true');
 assert.equal(browser(session,app.origin,'eval','[...document.scripts].some(s=>s.src.endsWith("/cesium-static/Cesium.js"))'),'true');
 assert.equal(browser(session,app.origin,'eval','document.querySelector("#shareControl")===null'),'true');
 const marker=await tool(a,'addMarker',{longitude:113.26,latitude:23.13,label:'原生验证点'});
 const state=await tool(a,'getMapContext');assert.ok(state.revision>0);
 assert.equal((await tool(b,'getMapContext')).entities.length,0);
 const work=await tool(a,'work_save',{title:'原生插件作品'});
 assert.ok(work.work?.workId);
 assert.equal((await tool(b,'work_list')).works.length,0);
 const opened=await tool(a,'work_open',{workId:work.work.workId});
 assert.match(opened.sessionId,/^work-/);
 const restored=await connect(grantA.key,opened.sessionId);
 assert.ok((await tool(restored,'getMapContext')).entities.length>0);
 assert.ok((await tool(a,'work_list')).works.some(w=>w.workId===work.work.workId));
 console.log('PASS Cesium native signed installation, real browser, MCP mutation, distinct Space scopes and persisted work');
 await closeClients();
 await admin('plugins/'+id+'/desired-state','PUT',{desiredState:'disabled'});
 await wait('stopped',async()=> (await admin('plugins/'+id)).observedState==='stopped');
 await admin('plugins/'+id+'/desired-state','PUT',{desiredState:'enabled'});
 await wait('restarted',async()=> (await admin('plugins/'+id)).observedState==='ready');
 a=await connect(grantA.key);b=await connect(grantB.key);
 assert.equal((await tool(a,'getMapContext')).revision,state.revision);
 assert.ok((await tool(a,'work_list')).works.some(w=>w.workId===work.work.workId));
 assert.equal((await tool(b,'work_list')).works.length,0);
 const reopened=await tool(a,'showMap');
 browser(session,app.origin,'open',reopened.viewerUrl);
 await wait('restarted Viewer connected',async()=> (await tool(a,'getMapContext')).connected);
 const container=docker(['ps','-q','--filter','label=io.mcp-suite.runtime.owner='+owner]);
 assert.match(container,/^[a-f0-9]{12,64}$/);
 const disconnectMarker='浏览器断开: session='+reopened.sessionId;
 // Docker writes Runtime diagnostics to stderr, so explicitly capture both streams.
 const disconnectCount=()=>execFileSync('/bin/sh',['-c','docker logs "$1" 2>&1','fixture',container],{encoding:'utf8',timeout:10000}).split(disconnectMarker).length-1;
 const beforeDisconnect=disconnectCount();
 await admin('plugin-keys/'+grantA.record.id,'DELETE');
 await wait('revoked Viewer admission',async()=>{const result=browser(session,app.origin,'eval',"fetch('/api/works?session='+new URLSearchParams(location.search).get('sessionId')).then(r=>r.status)");return result==='401';});
 await wait('revocation closes actual Viewer connection',()=>disconnectCount()>beforeDisconnect);
 await assert.rejects(connect(grantA.key));
 const replacementClient=await connect(replacement.key);
 assert.equal((await tool(replacementClient,'getMapContext')).revision,state.revision);
 assert.ok((await tool(replacementClient,'work_list')).works.some(w=>w.workId===work.work.workId));
 const volumes=docker(['volume','ls','-q','--filter','label=io.mcp-suite.runtime.owner='+owner]);
 assert.ok(volumes);
 console.log('PASS revoked Key rejects Viewer HTTP and disconnects Chromium; restart keeps isolated named volume');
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
