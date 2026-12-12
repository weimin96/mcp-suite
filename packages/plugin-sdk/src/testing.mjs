// Shared disposable native-plugin acceptance harness. Product-specific scenarios
// receive an installed runtime and never know platform startup or package details.
import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {generateKeyPairSync,randomBytes} from 'node:crypto';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {createReadStream,statSync} from 'node:fs';
import {join,isAbsolute} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {createServer} from 'node:net';
import {once} from 'node:events';
import * as sdk from './index.mjs';
import {request} from 'node:http';
import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {packOfflinePlugin} from './offline.mjs';
import {validatePluginManifest} from '../dist/plugin-manifest.js';

export async function withNativePluginFixture({manifestPath,image,config={},controlDist:platform=process.env.MCP_SUITE_CONTROL_DIST},scenario){
 assert.ok(platform&&isAbsolute(platform),'Set MCP_SUITE_CONTROL_DIST to an absolute built platform dist directory');
 assert.ok(manifestPath instanceof URL || (typeof manifestPath==='string' && isAbsolute(manifestPath)),'Set an absolute plugin manifest path');
 const manifest=validatePluginManifest(JSON.parse(await readFile(manifestPath,'utf8')));
 assert.equal(manifest.runtime.kind,'container','Native fixture requires a container plugin');
 const docker=args=>execFileSync('docker',args,{encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:120000}).trim();
 const host=docker(['context','inspect','--format','{{.Endpoints.docker.Host}}']);
 image??=manifest.runtime.image;
 const id=manifest.id,random=randomBytes(8).toString('hex');
 const dir=await mkdtemp('/tmp/mcp-sdk-native-'),runnerDir=await mkdtemp('/tmp/mcp-sdk-runner-');
const socket=join(runnerDir,'r.sock'),dbPath=join(dir,'control.sqlite'),staging=join(dir,'staging');
const adminToken=randomBytes(32).toString('hex'),secret=randomBytes(32).toString('hex');
const pair=generateKeyPairSync('ed25519'),key=pair.privateKey.export({type:'pkcs8',format:'pem'});
const trusted=JSON.stringify([pair.publicKey.export({type:'spki',format:'der'}).toString('base64')]);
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
async function admin(path,method='GET',body,status=200,expected){
 const target=method!=='GET'&&/^plugins\/([a-z0-9._-]+)(?:\/|$)/.exec(path);
 const headers={authorization:'Bearer '+adminToken};
 if(target){
  const snapshot=expected??await admin('plugins/'+target[1]);
  if(target[1]===id)assert.equal(snapshot.owner,owner,'Native fixture registration was replaced');
  headers['If-Match']=sdk.pluginManagementTag(snapshot);
 }
 const res=await fetch(base+'/api/admin/'+path,{method,headers:{...headers,...(body===undefined?{}:{'content-type':'application/json'})},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(180000)});
 const result=res.status===204?undefined:await res.json();
 assert.equal(res.status,status,'Fixture admin '+method+' '+path+': '+(result?.error??res.status));
 return result;
}
async function connect(key,session='native-test'){
 const c=new Client({name:'native-plugin-proof',version:'1'},{versionNegotiation:{mode:'legacy'}});
 const transport=new StreamableHTTPClientTransport(new URL(base+'/mcp/'+id+(manifest.runtime.identity==='scoped-v2'?'?sessionId='+encodeURIComponent(session):'')),{requestInit:{headers:{authorization:'Bearer '+key}}});
 await c.connect(transport);clients.push({c,transport});return c;
}
async function tool(c,name,args={}){
 const r=await c.callTool({name,arguments:args},undefined,{timeout:25000});
 assert.notEqual(r.isError,true,JSON.stringify(r));if(r.structuredContent!==undefined)return r.structuredContent;
 if(r.content?.length===1&&r.content[0].type==='text'){try{return JSON.parse(r.content[0].text);}catch{}}
 return r.content;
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
 const bundle=join(dir,'plugin.mcpoffline');
 await packOfflinePlugin({...manifest,runtime:{...manifest.runtime,image}},key,bundle);
 const probe=createServer().listen(0,'127.0.0.1');await once(probe,'listening');const port=probe.address().port;await new Promise(r=>probe.close(r));
 const env={MCP_CONTROL_SQLITE_PATH:dbPath,MCP_CONTROL_RUNNER_SOCKET:socket,MCP_CONTROL_OFFLINE_BUNDLE_DIR:staging,MCP_CONTROL_PLUGIN_OFFLINE:'1',MCP_CONTROL_PLUGIN_REQUIRE_SIGNED:'1',MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS:trusted};
 await launch(join(platform,'plugin-runner.js'),{...env,MCP_CONTROL_PLUGIN_DOCKER_HOST:host},/Plugin Runner ready/);
 base=(await launch(join(platform,'main.js'),{...env,MCP_CONTROL_HOST:'127.0.0.1',MCP_CONTROL_PORT:String(port),MCP_CONTROL_ADMIN_TOKEN:adminToken,MCP_CONTROL_PLUGIN_MASTER_KEY:randomBytes(32).toString('hex'),MCP_CONTROL_PLUGIN_DOCKER_ENABLED:'1',MCP_CONTROL_PLUGIN_DOCKER_HOST:'unix:///unavailable-control.sock',MCP_CONTROL_APPLICATION_ORIGIN:'http://apps.example.test:'+port,MCP_CONTROL_PUBLIC_ORIGIN:'http://127.0.0.1:'+port},/Control Plane listening at (http:\/\/127\.0\.0\.1:\d+)/))[1];
 const uploaded=await fetch(base+'/api/admin/plugin-packages/offline',{method:'POST',headers:{authorization:'Bearer '+adminToken,'content-type':'application/vnd.mcp-suite.offline','content-length':String(statSync(bundle).size)},body:createReadStream(bundle),duplex:'half',signal:AbortSignal.timeout(180000)});
 assert.equal(uploaded.status,201,await uploaded.clone().text());
 const registration=await admin('plugins/'+id);
 owner=registration.owner;
 assert.match(owner,/^[a-f0-9]{32}$/);
 await admin('plugins/'+id+'/config','PUT',{values:{MCP_UPSTREAM_TOKEN:secret,...config}},200,registration);
 await admin('plugins/'+id+'/desired-state','PUT',{desiredState:'enabled'});
 await wait('native runtime ready',async()=>{const r=await admin('plugins/'+id);if(r.observedState==='error')throw Error(JSON.stringify(r));return r.observedState==='ready';});
 await scenario({id,random,secret,owner,base,admin,connect,tool,wait,browser,browsers,wire,docker,closeClients});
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
}
