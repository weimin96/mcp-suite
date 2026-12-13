// End-to-end admin acceptance with a disposable DB, two edit clients and a real
// signed loopback SDK service. No Docker, product checkout or user profile needed.
import assert from 'node:assert/strict';
import {execFile,spawn} from 'node:child_process';
import {createServer,request as forward} from 'node:http';
import {once} from 'node:events';
import {generateKeyPairSync,randomBytes} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as sleep} from 'node:timers/promises';
import {promisify} from 'node:util';
import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {startPlugin,pluginManagementTag,z,registerAppTool,registerAppResource,RESOURCE_MIME_TYPE} from '@mcp-suite/plugin-sdk';
import {createReleasePackage} from '@mcp-suite/plugin-sdk/release';

const label='fixture.edit',release='fixture.release';
const random=()=>randomBytes(32).toString('hex');
const adminToken=random(),upstreamToken=random(),masterKey=random();
const directory=await mkdtemp(join(tmpdir(),'mcp-admin-flow-'));
const session='mcp-admin-'+random().slice(0,12);
const {privateKey,publicKey}=generateKeyPairSync('ed25519');
const run=promisify(execFile);
const browser=async(...args)=>{
  try{
    const {stdout}=await run('agent-browser',args,{timeout:20_000,env:{...process.env,
      AGENT_BROWSER_SESSION:session,AGENT_BROWSER_ARGS:'--use-mock-keychain',AGENT_BROWSER_DEFAULT_TIMEOUT:'8000'}});
    return stdout.trim();
  }catch(error){
    // A fill command may carry a credential. Do not dump child-process arguments.
    throw Error('Browser '+args[0]+' '+(args[1]??'')+' failed: '+(error.stderr||error.code));
  }
};
const click=name=>browser('find','role','button','click','--name',name,'--exact');
const evaluate=async code=>JSON.parse(await browser('eval',code));
async function eventually(label,check){
  for(let i=0;i<100;i++){
    const data=await check();
    if(data)return data;
    await sleep(100);
  }
  throw Error('Timed out waiting for '+label);
}
async function confirmAction(name){
  if(name!=='重新加载'){
    await click(name);
    await browser('wait','--fn',`(()=>{const b=[...document.querySelectorAll('[role=dialog] button')].find(e=>e.textContent==='确认');if(!b)return false;const r=b.getBoundingClientRect();return b.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))})()`);
    await click('确认');return;
  }
  // Keep the browser driver free to acknowledge the native confirm dialog.
  const scheduled=await evaluate('(()=>{const b=[...document.querySelectorAll("button")].find(el=>el.textContent==='+JSON.stringify(name)+'&&el.offsetWidth&&!el.disabled);if(!b)return false;setTimeout(()=>b.click(),25);return true;})()');
  assert.equal(scheduled,true,name+' not available');
  const expected=name==='重新加载'?'配置尚未保存':'短暂停止服务';
  await eventually('confirmation: '+name,async()=>(await browser('dialog','status')).includes(expected));
  await browser('dialog','accept');
}
async function layout(width){
  await browser('set','viewport',String(width),'850');
  const actual=await evaluate('({body:document.documentElement.scrollWidth,view:innerWidth})');
  assert.equal(actual.view,width);
  assert.ok(actual.body<=actual.view+1,JSON.stringify(actual));
}
let server,origin,runtime,candidate,router,delayNextCandidate,toolCalls=0;
async function api(path,method='GET',body,snapshot){
  const response=await fetch(origin+'/api/admin/'+path,{method,headers:{authorization:'Bearer '+adminToken,
    'content-type':'application/json',...(snapshot&&{'if-match':pluginManagementTag(snapshot)})},
    body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(10_000)});
  if(response.status===204)return;
  const data=await response.json();
  assert.ok(response.ok,method+' '+path+' '+response.status+': '+(data.error??'request failed'));
  return data;
}
const get=id=>api('plugins/'+id);
async function update(id,action,body,method='PUT'){
  return api('plugins/'+id+action,method,body,await get(id));
}

async function exerciseEdits(manifest){
  const input='.plugin-setting input[type=text]';
  await click(manifest.name);
  await browser('wait',input);
  await browser('fill',input,'unsaved draft');
  await update(label,'/config',{values:{DISPLAY_NAME:'concurrent update'}});
  await click('保存配置');
  await browser('wait','.plugin-conflict:not([hidden])');
  assert.equal(await browser('get','value',input),'unsaved draft');
  assert.equal((await api('plugins/'+label+'/config')).values.DISPLAY_NAME,'concurrent update');
  assert.equal(await evaluate('document.querySelector(".plugin-detail-body").inert'),true);
  await confirmAction('重新加载');
  await browser('wait','--fn','document.querySelector(".plugin-setting input[type=text]")?.value==="concurrent update"');
  await browser('fill',input,'new draft');
  const previous=await get(label);
  await update(label,'',undefined,'DELETE');
  await api('plugins','POST',manifest);
  await update(label,'/config',{values:{DISPLAY_NAME:'new owner'}});
  const replacement=await get(label);
  assert.notEqual(replacement.owner,previous.owner);
  assert.equal(replacement.configRevision,previous.configRevision);
  await browser('click','[data-part=refresh]');
  await browser('wait','.plugin-conflict:not([hidden])');
  assert.equal(await browser('get','value',input),'new draft');
  await confirmAction('重新加载');
  await browser('wait','--fn','document.querySelector(".plugin-setting input[type=text]")?.value==="new owner"');
  await browser('fill',input,'confirmed');
  await click('保存配置');
  await browser('wait','--text','配置已保存');
  await browser('wait','--fn','document.querySelector(".plugin-setting input[type=text]")?.value==="confirmed"');
  assert.equal((await api('plugins/'+label+'/config')).values.DISPLAY_NAME,'confirmed');
  console.log('PASS concurrent editors, same-ID replacement, explicit reload and save');
}

async function callEcho(key){
  const client=new Client({name:'fixture',version:'1.0.0'},{versionNegotiation:{mode:'legacy'}});
  const transport=new StreamableHTTPClientTransport(new URL('/mcp/'+release,origin),{
    requestInit:{headers:{authorization:'Bearer '+key}}});
  const marker='private-'+random();
  try{
    await client.connect(transport,{timeout:10_000});
    const result=await client.callTool({name:'echo',arguments:{text:marker}},undefined,{timeout:10_000});
    assert.equal(result.content[0].text,marker);
  }finally{
    try{await transport.terminateSession();}
    finally{await client.close();}
  }
  return marker;
}

async function exerciseTrace(){
  const {key}=await api('plugin-keys','POST',{name:'UI fixture',grants:[release]});
  const marker=await callEcho(key);
  const trace=await eventually('direct trace',async()=>(await api('plugin-traces?pluginId='+release))
    .find(t=>t.method==='tools/call'&&t.status==='ok'));
  assert.equal(trace.plugins[0].pluginId,release);
  for(const secret of [marker,key,adminToken,upstreamToken])assert.ok(!JSON.stringify(trace).includes(secret));
  await browser('click','.plugin-traces>summary');
  await browser('wait','[aria-label="追踪 ID"]');
  await browser('fill','[aria-label="追踪 ID"]',trace.traceId);
  await browser('click','.plugin-traces form button');
  await browser('wait','--fn','document.querySelectorAll(".plugin-trace").length===1');
  await browser('click','.plugin-trace>summary');
  await browser('wait','.plugin-trace .trace-upstream');
  const text=await browser('get','text','.plugin-trace');
  assert.ok(text.includes(trace.traceId)&&text.includes(release)&&text.includes('1.0.0'));
  assert.equal(trace.plugins[0].toolDispatches,1);
  assert.equal(trace.plugins[0].toolFingerprints.length,1);
  assert.ok(text.includes('派发工具 1 次')&&text.includes(trace.plugins[0].toolFingerprints[0].slice(0,12)));
  for(const secret of [marker,key,adminToken,upstreamToken,'echo'])assert.ok(!text.includes(secret));
  assert.ok(Number(await browser('get','count','.trace-timing dt'))>=2);
  await layout(390);
  await layout(780);
  await layout(1280);
  const preview='[data-part=detail] details:has([aria-label="MCP App 工具"])';
  await browser('click',preview+' summary');
  await browser('fill',preview+' input[type=password]',key);
  await click('发现界面');
  await browser('wait',preview+' select:not([hidden])');
  await click('打开界面');
  await browser('wait','--text','界面已就绪');
  assert.equal(await browser('get','attr','.plugin-app-preview','sandbox'),'allow-scripts');
  await browser('click',preview+' summary');
  await browser('wait','--fn','!document.querySelector(".plugin-app-preview")');
  console.log('PASS live SDK call, trace dispatch fingerprint, redaction, timings, responsive layout and sandboxed App preview');
  return {trace,key};
}

async function exerciseUpgrade(){
  const previousCalls=toolCalls;

  await click('检查版本');
  await browser('wait','.release-plan:not([hidden]) .release-facts');
  assert.match(await browser('get','text','.release-plan'),/1\.0\.0 → 1\.1\.0/);
  await click('影子验证');
  await browser('wait','--text','协议验证通过');
  assert.equal((await get(release)).manifest.version,'1.0.0');
  assert.ok((await browser('get','text','.release-plan')).includes('候选版本'));
  const input='.release-plan [aria-label="工具与字段名"]';
  await browser('click','.release-plan details:has(textarea) summary');
  const disabled='[...document.querySelectorAll(".release-plan button")].find(b=>b.textContent==="确认升级").disabled';
  await browser('fill',input,'echo text');
  let resume;
  delayNextCandidate=new Promise(resolve=>{resume=resolve;});
  try{
    await click('影子验证');
    await eventually('held candidate request',()=>!delayNextCandidate);
    await browser('fill',input,'echo text unexpected');
  }finally{resume();}
  await browser('wait','--fn','[...document.querySelectorAll(".release-plan button")].some(b=>b.textContent==="影子验证"&&!b.disabled)');
  assert.equal(await evaluate(disabled),true,'a previous green result must not enable changed samples');
  assert.ok(!(await browser('get','text','.release-plan')).includes('参数结构匹配'));
  await click('影子验证');
  await browser('wait','--text','基线未声明该字段');
  assert.equal(await evaluate(disabled),true);
  await layout(390);
  await layout(780);
  await browser('fill',input,'echo text');
  assert.equal(await evaluate(disabled),true);
  await click('影子验证');
  await browser('wait','--text','参数结构匹配 1 / 1');
  assert.equal(await evaluate(disabled),false);
  assert.equal(toolCalls,previousCalls,'shadow regression must never issue business calls');
  assert.equal((await get(release)).manifest.version,'1.0.0');
  console.log('PASS signed sample regression, in-flight edits invalidate prior proof, zero extra tools/call');
  await layout(390);
  await layout(1280);
  await confirmAction('确认升级');
  await browser('wait','--text','升级成功');
  const overview=await api('plugins/'+release+'/releases/overview');
  assert.equal(overview.installedVersion,'1.1.0');
  assert.equal(overview.previousVersion,'1.0.0');
  assert.equal(overview.operation.status,'succeeded');
  assert.equal(overview.operation.proof.candidate.tools,1);
  assert.deepEqual(overview.operation.proof.toolDiff.incompatible,[]);
  await browser('wait','.release-operation details');
  await browser('click','.release-operation details:first-of-type summary');
  assert.ok((await browser('get','text','.release-operation details:first-of-type')).includes('工具发现'));
  assert.equal(overview.operation.proof.candidate.uiResources,1);
  console.log('PASS signed release plan, read-only shadow preflight, upgrade and persisted proof');
}

async function exerciseWorkspace(){
  await browser('click','nav a[href="/admin/keys"]');
  await browser('click','#collaboration summary');
  await browser('wait','#workspace .workspace-layout');
  await layout(390);
  await browser('click','nav a[href="/admin/plugins"]');
  await browser('wait','.plugin-detail-body');
  assert.equal(await browser('get','count','#workspace *'),'0');
  await browser('click','#signout');
  await browser('wait','#login');
  assert.equal(await browser('get','count','#plugins *'),'0');
  console.log('PASS project workspace mount, navigation cleanup and sign-out');
}

// Synthetic regression fixtures are the only targets of these read-only calls.
// Nothing from the trace ledger, user input or real services is replayed.
async function verifyReadOnlyFixture(target,version){
  const client=new Client({name:'isolated-sample',version:'1.0.0'},{versionNegotiation:{mode:'legacy'}});
  const transport=new StreamableHTTPClientTransport(new URL('/mcp',target.origin),{
    requestInit:{headers:{authorization:'Bearer '+upstreamToken}}});
  try{
    await client.connect(transport,{timeout:5000});
    assert.equal(client.getServerVersion().version,version);
    const {tools}=await client.listTools();
    assert.equal(tools.length,1);assert.equal(tools[0].name,'echo');assert.equal(tools[0].annotations.readOnlyHint,true);
    for(const text of ['synthetic fixture','只读样本']){
      const result=await client.callTool({name:'echo',arguments:{text}},undefined,{timeout:5000});
      assert.equal(result.content[0].text,text);
    }
  }finally{await client.close();}
}

async function startControl(){
  server=spawn(process.execPath,['apps/control-plane/dist/main.js'],{env:{
    PATH:process.env.PATH,MCP_CONTROL_HOST:'127.0.0.1',MCP_CONTROL_PORT:'0',
    MCP_CONTROL_ADMIN_TOKEN:adminToken,MCP_CONTROL_PLUGIN_MASTER_KEY:masterKey,MCP_CONTROL_PLUGIN_DOCKER_ENABLED:'0',
    MCP_CONTROL_SQLITE_PATH:join(directory,'control.sqlite'),
    MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS:JSON.stringify([publicKey.export({format:'der',type:'spki'}).toString('base64')]),
  },stdio:['ignore','pipe','pipe']});
  let stdout='';
  server.stdout.on('data',buffer=>stdout+=buffer);
  server.stderr.resume();
  origin=await eventually('control plane startup',()=>/Control Plane listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(stdout)?.[1]);
}

async function exerciseRecovery({trace,key}){
  await eventually('durable trace',async()=>{
    const {storage}=await api('plugin-traces/status');
    return storage.mode==='sqlite'&&!storage.degraded&&!storage.dropped&&!storage.pending&&storage.delivered;
  });
  // Only the disposable child above, never an existing host service or PID.
  assert.ok(server.pid&&server.exitCode===null&&server.signalCode===null&&server.spawnfile===process.execPath);
  assert.deepEqual(server.spawnargs,[process.execPath,'apps/control-plane/dist/main.js']);
  const closed=once(server,'close');
  assert.ok(server.kill('SIGKILL'));
  assert.deepEqual(await closed,[null,'SIGKILL']);
  await startControl();
  const health=await api('plugin-traces/status');
  assert.ok(health.restored>0&&!health.storage.degraded);
  assert.deepEqual(await api('plugin-traces?traceId='+trace.traceId),[trace]);
  await eventually('recovered SDK readiness',async()=>(await get(release)).observedState==='ready');
  await browser('open',origin+'/admin/plugins');
  await browser('fill','#token',adminToken);
  await browser('click','#login button');
  await browser('wait','.plugin-detail-body');
  await click('升级验收');
  await browser('wait','--fn','document.querySelector("#plugin-details h2")?.textContent==="升级验收"');
  await browser('wait','.plugin-traces');
  await browser('click','.plugin-traces>summary');
  await browser('wait','[aria-label="追踪 ID"]');
  await browser('wait','--text','启动恢复');
  await browser('fill','[aria-label="追踪 ID"]',trace.traceId);
  await browser('click','.plugin-traces form button');
  await browser('wait','--fn','document.querySelectorAll(".plugin-trace").length===1');
  await browser('click','.plugin-trace>summary');
  assert.ok((await browser('get','text','.plugin-trace')).includes(trace.traceId));
  const lock=new DatabaseSync(join(directory,'control.sqlite.gateway-traces.sqlite'));
  try{
    lock.exec('BEGIN IMMEDIATE');
    await callEcho(key);
    await eventually('trace write degradation',async()=>{
      const {storage}=await api('plugin-traces/status');
      return storage.degraded&&storage.dropped>0&&!storage.pending;
    });
    await browser('click','.plugin-traces form button');
    await browser('wait','--text','未持久化');
    await layout(390);
    await layout(1280);
  }finally{lock.close();}
  await callEcho(key);
  await eventually('trace write recovery',async()=>!(await api('plugin-traces/status')).storage.degraded);
  console.log('PASS abrupt restart, exact trace recovery, visible SQLite write failure without lost MCP calls and recovery');
}

try{
  const fixture=version=>startPlugin({name:'signed-service',version,port:0,token:upstreamToken,register(server){
    const uri='ui://fixture/echo.html';
    const html='<!doctype html><html><body><p>本地验收</p><script>parent.postMessage({jsonrpc:"2.0",id:1,method:"ui/initialize",params:{appInfo:{name:"Fixture",version:"1.0.0"},appCapabilities:{},protocolVersion:"2026-01-26"}},"*")</script></body></html>';
    registerAppResource(server,'Echo UI',uri,{mimeType:RESOURCE_MIME_TYPE},async()=>({contents:[{uri,mimeType:RESOURCE_MIME_TYPE,text:html}]}));
    registerAppTool(server,'echo',{inputSchema:z.object({text:z.string()}),annotations:{readOnlyHint:true},_meta:{ui:{resourceUri:uri}}},
      async({text})=>{toolCalls++;return {content:[{type:'text',text}]};});
  }});
  runtime=await fixture('1.0.0');
  candidate=await fixture('1.1.0');
  await verifyReadOnlyFixture(runtime,'1.0.0');
  await verifyReadOnlyFixture(candidate,'1.1.0');
  assert.equal(toolCalls,4);
  console.log('PASS two explicit read-only examples against two isolated SDK runtimes');
  // Only the two loopback processes above are reachable from this router.
  router=createServer(async(req,res)=>{
    if(req.url==='/health'){res.writeHead(200).end();return;}
    const target=req.url==='/mcp'?runtime:req.url==='/next'?candidate:null;
    if(!target){res.writeHead(404).end();return;}
    if(target===candidate&&delayNextCandidate){
      const gate=delayNextCandidate;delayNextCandidate=undefined;await gate;
    }
    const url=new URL('/mcp',target.origin);
    const upstream=forward(url,{method:req.method,headers:{...req.headers,host:url.host}},response=>{
      res.writeHead(response.statusCode,response.headers);
      response.pipe(res);
    });
    upstream.on('error',()=>{if(!res.headersSent)res.writeHead(503);res.end();});
    req.pipe(upstream);
  }).listen(0,'127.0.0.1');
  await once(router,'listening');
  const local='http://127.0.0.1:'+router.address().port;
  await startControl();
  const endpoint={kind:'remote',url:local+'/mcp',healthUrl:local+'/health'};
  const editable={schemaVersion:1,id:label,name:'编辑验收',version:'1.0.0',capabilities:['mcp'],runtime:endpoint,
    config:[{key:'DISPLAY_NAME',type:'string',label:'显示名称'}]};
  await api('plugins','POST',editable);
  for(const version of ['1.0.0','1.1.0']){
    const {envelope}=createReleasePackage({schemaVersion:1,id:release,name:'升级验收',version,capabilities:['mcp'],
      runtime:version==='1.0.0'?endpoint:{...endpoint,url:local+'/next'},config:[{key:'MCP_UPSTREAM_TOKEN',type:'secret',required:true}]},
      privateKey.export({type:'pkcs8',format:'pem'}));
    await api('plugin-packages','POST',{package:envelope});
  }
  await update(release,'/config',{values:{MCP_UPSTREAM_TOKEN:upstreamToken}});
  await update(release,'/desired-state',{desiredState:'enabled'});
  await eventually('SDK service readiness',async()=>(await get(release)).observedState==='ready');
  await browser('open',origin+'/admin/plugins');
  await browser('fill','#token',adminToken);
  await browser('click','#login button');
  await browser('wait','.plugin-detail-body');
  await exerciseEdits(editable);
  await click('升级验收');
  await browser('wait','.plugin-releases .plugin-release-row');
  const saved=await exerciseTrace();
  await exerciseUpgrade();
  await exerciseWorkspace();
  await exerciseRecovery(saved);
  assert.equal(await browser('errors'),'');
}finally{
  try{await browser('close');}catch{}
  if(server&&server.exitCode===null&&server.signalCode===null){
    const closed=new Promise(resolve=>server.once('close',resolve));
    server.kill('SIGTERM');
    if(!await Promise.race([closed.then(()=>true),sleep(3000,false,{ref:false})]))server.kill('SIGKILL');
  }
  if(router){router.closeAllConnections();await new Promise(resolve=>router.close(resolve));}
  await Promise.all([runtime?.close(),candidate?.close()]);
  await rm(directory,{recursive:true,force:true});
}
