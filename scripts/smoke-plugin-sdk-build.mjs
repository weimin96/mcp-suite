import * as sdk from '../packages/plugin-sdk/src/index.mjs';
import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {generateKeyPairSync,randomBytes} from 'node:crypto';
import {mkdtemp,mkdir,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
const dir=await mkdtemp(join(tmpdir(),'mcp-p2-build-'));
const suffix=randomBytes(5).toString('hex');
const root=process.cwd(),cli=join(root,'scripts/plugin-dev.mjs');
const token=randomBytes(32).toString('hex'),master=randomBytes(32).toString('hex');
const admin=randomBytes(32).toString('hex');
const keys=generateKeyPairSync('ed25519'),pub=keys.publicKey.export({type:'spki',format:'der'}).toString('base64');
const keyFile=join(dir,'key.pem');await writeFile(keyFile,keys.privateKey.export({type:'pkcs8',format:'pem'}),{mode:0o600});
const docker=(args,options={})=>execFileSync('docker',args,{encoding:'utf8',timeout:300000,stdio:['ignore','pipe','pipe'],...options}).trim();
const cliRun=(args,env={})=>execFileSync(process.execPath,['--import','tsx',cli,...args],{cwd:root,env:{...process.env,...env},timeout:300000,stdio:'inherit'});
const images=[],ids=[],owners=[];
const browserTest=process.env.MCP_SMOKE_SDK_BROWSER==='1';
const browserSession='mcp-p2-sdk-'+suffix;
const browser=(...args)=>execFileSync('agent-browser',args,{encoding:'utf8',timeout:30000,env:{...process.env,AGENT_BROWSER_SESSION:browserSession,AGENT_BROWSER_ARGS:'--use-mock-keychain'},stdio:['ignore','pipe','pipe']}).trim();
let control,base,log='';
const api=async(path,method='GET',body,expected=200)=>{
 const target=method!=='GET'&&/^plugins\/([a-z0-9._-]+)(?:\/|$)/.exec(path);
 const headers={authorization:'Bearer '+admin,'content-type':'application/json'};
 if(target)headers['If-Match']=sdk.pluginManagementTag(await api('plugins/'+target[1]));
 const response=await fetch(base+'/api/admin/'+path,{method,headers,body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(15000)});
 const data=await response.json();assert.equal(response.status,expected,JSON.stringify(data));return data;
};
async function wait(id,desired){
 let last;
 for(let i=0;i<160;i++){last=await api('plugins/'+id);if(last.observedState===desired)return last;await sleep(250);}
 throw Error('Plugin did not become '+desired+': '+JSON.stringify(last));
}
try{
 const socket=docker(['context','inspect','--format','{{.Endpoints.docker.Host}}']);
 control=spawn(process.execPath,['apps/control-plane/dist/main.js'],{env:{PATH:process.env.PATH,MCP_CONTROL_HOST:'127.0.0.1',MCP_CONTROL_PORT:'0',MCP_CONTROL_SQLITE_PATH:join(dir,'control.sqlite'),MCP_CONTROL_ADMIN_TOKEN:admin,MCP_CONTROL_PLUGIN_MASTER_KEY:master,MCP_CONTROL_PLUGIN_DOCKER_ENABLED:'1',MCP_CONTROL_PLUGIN_DOCKER_HOST:socket,MCP_CONTROL_PLUGIN_OFFLINE:'1',MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS:JSON.stringify([pub])},stdio:['ignore','pipe','pipe']});
 control.stdout.on('data',b=>log+=b);control.stderr.on('data',b=>log+=b);
 for(let i=0;i<100;i++){const match=/Control Plane listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(log);if(match){base=match[1];break;}await sleep(100);}
 assert.ok(base);
 const envelopes=[];
 for(const engine of browserTest?['js']:['js','binary','wasm']){
  const id='fixture.p2-'+engine+'-'+suffix,project=join(dir,engine),envelope=join(dir,engine+'.json');
  ids.push(id);images.push('mcp-suite/'+id+':0.1.0');
  cliRun(['init',project,id,engine]);
  if(browserTest){
   // The fixture exercises the normal guest-to-host protocol, not direct frame access.
   // A second request proves that the guest actually received the approved result.
   const file=join(project,'app.mjs');
   const source=await readFile(file,'utf8');
   const marker=".then(()=>parent.postMessage({jsonrpc:'2.0',method:'ui/notifications/initialized'},'*'))";
   assert.ok(source.includes(marker));
   await writeFile(file,source.replace(marker,`.then(async()=>{parent.postMessage({jsonrpc:'2.0',method:'ui/notifications/initialized'},'*');const r=await rpc('tools/call',{name:'echo',arguments:{text:'interactive fixture'}});if(r.structuredContent?.text==='interactive fixture')await rpc('tools/call',{name:'echo',arguments:{text:'roundtrip confirmed'}});})`));
  }
  cliRun(['validate',project]);cliRun(['build',project]);cliRun(['sign',project,keyFile,envelope]);
  envelopes.push(envelope);
  cliRun(['install',envelope,base],{MCP_CONTROL_ADMIN_TOKEN:admin});
  const registration=await api('plugins/'+id);
  assert.match(registration.owner,/^[a-f0-9]{32}$/);
  owners.push(registration.owner);
  await api('plugins/'+id+'/config','PUT',{values:{MCP_UPSTREAM_TOKEN:token}});
  await api('plugins/'+id+'/desired-state','PUT',{desiredState:'enabled'});
  await wait(id,'ready');
  const grant=await api('plugin-keys','POST',{name:engine+' fixture',grants:[id]},201);
  const client=new Client({name:'p2-sdk-fixture',version:'1.0.0'},{versionNegotiation:{mode:'legacy'}});
  try{
   await client.connect(new StreamableHTTPClientTransport(new URL(base+'/mcp/'+id),{requestInit:{headers:{Authorization:'Bearer '+grant.key}}}),{timeout:10000});
   assert.ok((await client.listTools()).tools.some(t=>t.name==='echo'));
   const result=await client.callTool({name:'echo',arguments:{text:'P2 real proof'}},undefined,{timeout:15000});
   assert.equal(result.isError,undefined,JSON.stringify(result));
   assert.equal(engine==='js'?result.structuredContent.text:result.structuredContent.echo.text,'P2 real proof');
   console.log('PASS '+engine+' scaffold, built image, signed install, private runtime and real MCP invocation');
  }finally{await client.close();}
  if(browserTest){
   browser('open',base+'/admin/plugins');browser('fill','#token',admin);browser('click','#login button');
   const preview='[data-part=detail] details:has([aria-label="MCP App 工具"])';
   browser('wait',preview+' summary');browser('click',preview+' summary');
   browser('fill',preview+' input[type=password]',grant.key);browser('click',preview+' button:first-of-type');
   browser('wait',preview+' select:not([hidden])');browser('click',preview+' button:nth-of-type(2)');
   browser('wait','.plugin-app-preview');
   browser('wait','--text','界面已就绪');
   browser('wait','--text','interactive fixture');
   browser('wait','.plugin-app-approval:not([hidden])');
   browser('click','.plugin-app-approval button:first-of-type');
   browser('wait','--text','roundtrip confirmed');
   browser('click','.plugin-app-approval button:last-of-type');
   browser('wait','--text','已拒绝工具调用');
   browser('set','viewport','390','844');
   const layout=JSON.parse(browser('eval','({width:document.documentElement.scrollWidth,viewport:innerWidth})'));
   assert.ok(layout.width<=layout.viewport+1,JSON.stringify(layout));
   console.log('PASS actual browser MCP App rendered in sandbox, explicitly approved fixture tool call and mobile layout');
  }
  await api('plugins/'+id+'/desired-state','PUT',{desiredState:'disabled'});await wait(id,'stopped');
 }
 const registry=join(dir,'registry');cliRun(['publish',envelopes[0],registry,...envelopes.slice(1)],{MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS:JSON.stringify([pub])});
 assert.equal(JSON.parse(await readFile(join(registry,'index.json'),'utf8')).entries.length,browserTest?1:3);
 console.log('PASS static registry publish with '+envelopes.length+' signed versions');
}finally{
 if(browserTest)try{browser('close')}catch{}
 if(control?.exitCode===null){control.kill('SIGTERM');await Promise.race([new Promise(r=>control.once('close',r)),sleep(5000)]);if(control.exitCode===null)control.kill('SIGKILL');}
 for(const owner of owners)if(/^[a-f0-9]{32}$/.test(owner)){
  for(const label of ['io.mcp-suite.runtime.owner','io.mcp-suite.private.owner']){
   for(const id of docker(['ps','-aq','--filter','label='+label+'='+owner]).split(/\s+/).filter(Boolean))try{docker(['rm','-f',id]);}catch{}
   for(const id of docker(['network','ls','-q','--filter','label='+label+'='+owner]).split(/\s+/).filter(Boolean))try{docker(['network','rm',id]);}catch{}
   for(const name of docker(['volume','ls','-q','--filter','label='+label+'='+owner]).split(/\s+/).filter(Boolean))try{docker(['volume','rm',name]);}catch{}
  }
 }
 for(const image of images)try{docker(['image','rm',image]);}catch{}
 await rm(dir,{recursive:true,force:true});
}
