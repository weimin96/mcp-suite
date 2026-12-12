import {pluginTestHeaders} from './plugin-preconditions.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {randomBytes} from 'node:crypto';
import {Store} from '../src/db.js';
import {makeApp,config} from '../src/app.js';
import {PluginRuntimeController} from '../src/plugin-runtime.js';
import {validatePluginManifest} from '@mcp-suite/control-contracts/plugin-manifest';
import {startPlugin,callPlugin,createLeasedPluginCaller,z,registerAppResource,registerAppTool,RESOURCE_MIME_TYPE} from '@mcp-suite/plugin-sdk';
import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';

test('plugin instance grants, SDK invocation, and namespaced MCP Apps are enforced through the real gateway',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'mcp-ecosystem-test-'));
 const store=new Store(join(dir,'control.sqlite'));await store.init();
 const controller=new PluginRuntimeController(store,{pollMs:50,masterKey:randomBytes(32)});
 const admin='ecosystem-test-admin-token-123456';
 const upstreamToken='ecosystem-test-upstream-token-123456';
 // Two different servers deliberately use the same resource URI.
 const uri='ui://fixture/shared';
 async function upstream(label:string){
  return startPlugin({name:label,version:'1.0.0',host:'127.0.0.1',port:0,token:upstreamToken,register(server){
   registerAppResource(server,'view',uri,{mimeType:RESOURCE_MIME_TYPE},async()=>({contents:[{uri,mimeType:RESOURCE_MIME_TYPE,text:'<h1>'+label+'</h1>'}]}));
   server.registerResource('text','file:///shared.txt',{mimeType:'text/plain'},async()=>({contents:[{uri:'file:///shared.txt',mimeType:'text/plain',text:label+' resource'}]}));
   server.registerPrompt('greeting',{description:'Greeting'},async()=>({messages:[{role:'user',content:{type:'text',text:label+' prompt'}}]}));
   registerAppTool(server,'echo',{description:'Echo',inputSchema:z.object({text:z.string()}),_meta:{ui:{resourceUri:uri}}},async({text})=>({content:[{type:'text',text}],structuredContent:{text,label}}));
  }});
 }
 const first=await upstream('first'),second=await upstream('second');
 const server=makeApp(store,config({MCP_CONTROL_ADMIN_TOKEN:admin}),controller).listen(0,'127.0.0.1');await once(server,'listening');
 const addr=server.address();assert.ok(addr&&typeof addr==='object');const base='http://127.0.0.1:'+addr.port;
 const req=(path:string,method='GET',body?:unknown,key=admin)=>fetch(base+path,{method,headers:{...pluginTestHeaders(store,path,method,body),authorization:'Bearer '+key,'content-type':'application/json',accept:'application/json, text/event-stream'},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(5000)});
 const callGrant=(sourceId:string,targetId:string)=>req('/api/admin/plugin-call-grants','POST',{sourceId,targetId});
 const invoke=(token:string,id='fixture.second')=>callPlugin({gateway:base,pluginId:id,token,tool:'echo',arguments:{text:'verified'},timeoutMs:3000});
 const clients:Client[]=[];
 try{
  // Configure the shared fixture token without using production credentials.
  for(const [id,runtime,allowed] of [['fixture.first',first,['fixture.second']],['fixture.second',second,['fixture.first']],['fixture.third',first,[]]] as const){
   const manifest=validatePluginManifest({schemaVersion:1,id,version:'1.0.0',capabilities:['mcp'],runtime:{kind:'remote',url:runtime.origin+'/mcp',healthUrl:runtime.origin+'/health'},permissions:{calls:[...allowed]},config:[{key:'MCP_UPSTREAM_TOKEN',type:'secret',required:true}]});
   assert.equal((await req('/api/admin/plugins','POST',manifest)).status,201);
  }
  for(const id of ['fixture.first','fixture.second','fixture.third']){
   assert.equal((await req('/api/admin/plugins/'+id+'/config','PUT',{values:{MCP_UPSTREAM_TOKEN:upstreamToken}})).status,200);
  }
  controller.start();
  for(const id of ['fixture.first','fixture.second','fixture.third']){controller.setDesiredState(id,'enabled');await controller.waitForState(id,'ready',3000);}
  const issued=await callGrant('fixture.first','fixture.second');assert.equal(issued.status,201,await issued.clone().text());const {key,record}=await issued.json();
  assert.equal((await callGrant('fixture.second','fixture.first')).status,409,'cycle rejected');
  assert.equal((await callGrant('fixture.third','fixture.second')).status,403,'undeclared permission rejected');
  assert.equal((await callGrant('fixture.first','fixture.second')).status,409,'duplicate grant rejected');
  for(let i=0;i<32;i++)assert.deepEqual((await invoke(key) as any).structuredContent,{text:'verified',label:'second'});
  await assert.rejects(invoke(key,'fixture.first'));
  const raw=await req('/api/admin/plugin-call-grants','GET');assert.doesNotMatch(await raw.text(),new RegExp(key));
  controller.setDesiredState('fixture.first','disabled');await controller.waitForState('fixture.first','stopped',3000);
  await assert.rejects(invoke(key));
  controller.setDesiredState('fixture.first','enabled');await controller.waitForState('fixture.first','ready',3000);
  assert.deepEqual((await invoke(key) as any).structuredContent,{text:'verified',label:'second'});
  assert.equal((await req('/api/admin/plugin-call-grants/'+record.id,'DELETE')).status,200);
  await assert.rejects(invoke(key));
  const scoped=await req('/api/admin/plugin-call-grants','POST',{sourceId:'fixture.first',targetId:'fixture.second',tools:['echo'],ttlSeconds:60});
  assert.equal(scoped.status,201);const scopedBody=await scoped.json();
  assert.deepEqual(scopedBody.record.tools,['echo']);
  assert.ok(Date.parse(scopedBody.record.expiresAt)>Date.now());
  assert.deepEqual((await invoke(scopedBody.key) as any).structuredContent,{text:'verified',label:'second'});
  const scopedClient=new Client({name:'scoped-proof',version:'1.0.0'},{versionNegotiation:{mode:'legacy'}});
  const scopedTransport=new StreamableHTTPClientTransport(new URL(base+'/mcp/fixture.second'),{requestInit:{headers:{authorization:'Bearer '+scopedBody.key}}});
  await scopedClient.connect(scopedTransport);
  try{
    assert.deepEqual((await scopedClient.listTools()).tools.map(t=>t.name),['echo']);
    await assert.rejects(scopedClient.callTool({name:'unlisted',arguments:{}}));
    await assert.rejects(scopedClient.readResource({uri}));
  }finally{await scopedTransport.terminateSession();await scopedClient.close();}
  store.pluginAccessWrite(db=>db.prepare('UPDATE mcp_plugin_call_grants SET expires_at=? WHERE id=?').run(new Date(Date.now()-1000).toISOString(),scopedBody.record.id));
  await assert.rejects(invoke(scopedBody.key));
  // Lease-only enrollments cannot be used as MCP keys, and cannot
  // delegate any authority beyond the administrator-approved tool scope.
  const enrollmentBody={sourceId:'fixture.first',targetId:'fixture.second',mode:'lease',tools:['echo'],ttlSeconds:3600};
  assert.equal((await req('/api/admin/plugin-call-grants','POST',{...enrollmentBody,tools:undefined})).status,400);
  const enroll=async()=>{
   const r=await req('/api/admin/plugin-call-grants','POST',enrollmentBody);
   assert.equal(r.status,201,await r.clone().text());assert.equal(r.headers.get('cache-control'),'no-store');
   const b=await r.json();assert.match(b.key,/^mcpenroll_/);assert.equal(b.record.mode,'lease');return b;
  };
  let registration=await enroll();
  const exchange=async(key:string,ttlSeconds=60)=>req('/api/plugin-call-leases','POST',{ttlSeconds},key);
  const lease=async()=>{
   const r=await exchange(registration.key);assert.equal(r.status,201,await r.clone().text());assert.equal(r.headers.get('cache-control'),'no-store');
   const b=await r.json();assert.match(b.key,/^mcpcall_/);assert.ok(Date.parse(b.expiresAt)<=Date.now()+60000);return b;
  };
  assert.equal((await req('/mcp/fixture.second','POST',{jsonrpc:'2.0',id:1,method:'initialize',params:{}},registration.key)).status,401);
  assert.equal((await exchange(registration.key,301)).status,400);
  assert.equal((await exchange(scopedBody.key)).status,401);
  let short=await lease();
  assert.deepEqual((await invoke(short.key) as any).structuredContent,{text:'verified',label:'second'});
  await assert.rejects(invoke(short.key,'fixture.first'));
  assert.equal((await exchange(short.key)).status,401);
  const leaseClient=new Client({name:'lease-proof',version:'1.0.0'},{versionNegotiation:{mode:'legacy'}});
  const leaseTransport=new StreamableHTTPClientTransport(new URL(base+'/mcp/fixture.second'),{requestInit:{headers:{authorization:'Bearer '+short.key}}});
  await leaseClient.connect(leaseTransport);
  try{
   assert.deepEqual((await leaseClient.listTools()).tools.map(t=>t.name),['echo']);
   await assert.rejects(leaseClient.callTool({name:'unlisted',arguments:{}}));
   await assert.rejects(leaseClient.readResource({uri}));
  }finally{await leaseTransport.terminateSession();await leaseClient.close();}
  for(let i=0;i<7;i++)await lease();
  assert.equal((await exchange(registration.key)).status,429);
  controller.setDesiredState('fixture.second','disabled');await controller.waitForState('fixture.second','stopped',3000);
  await assert.rejects(invoke(short.key));assert.equal((await exchange(registration.key)).status,401);
  controller.setDesiredState('fixture.second','enabled');await controller.waitForState('fixture.second','ready',3000);
  await assert.rejects(invoke(short.key));short=await lease();
  assert.deepEqual((await invoke(short.key) as any).structuredContent,{text:'verified',label:'second'});
  // Simulate an expired lease in the isolated test database.
  store.pluginAccessWrite(db=>db.prepare("UPDATE mcp_plugin_call_leases SET created_at=?,expires_at=? WHERE grant_id=?").run(new Date(Date.now()-120000).toISOString(),new Date(Date.now()-1000).toISOString(),registration.record.id));
  await assert.rejects(invoke(short.key));short=await lease();
  controller.setDesiredState('fixture.first','disabled');await controller.waitForState('fixture.first','stopped',3000);
  controller.setDesiredState('fixture.first','enabled');await controller.waitForState('fixture.first','ready',3000);
  await assert.rejects(invoke(short.key));assert.equal((await exchange(registration.key)).status,401);
  const grants=await (await req('/api/admin/plugin-call-grants')).json();
  assert.equal(grants.find((g:any)=>g.id===registration.record.id).stale,true);
  assert.doesNotMatch(JSON.stringify(grants),new RegExp(registration.key));
  registration=await enroll();short=await lease();
  assert.deepEqual((await invoke(short.key) as any).structuredContent,{text:'verified',label:'second'});
  assert.equal((await req('/api/admin/plugin-call-grants/'+registration.record.id,'DELETE')).status,200);
  await assert.rejects(invoke(short.key));assert.equal((await exchange(registration.key)).status,401);
  registration=await enroll();
  const caller=createLeasedPluginCaller({gateway:base,pluginId:'fixture.second',enrollment:registration.key,ttlSeconds:60});
  try{
   const results=await Promise.all([1,2,3].map(n=>caller.call({tool:'echo',arguments:{text:String(n)},timeoutMs:3000})));
   assert.deepEqual(results.map((r:any)=>r.structuredContent.text),['1','2','3']);
   const count=()=>store.pluginAccessRead(db=>Number(db.prepare('SELECT count(*) AS n FROM mcp_plugin_call_leases WHERE grant_id=?').get(registration.record.id)?.n));
   assert.equal(count(),1);
   controller.setDesiredState('fixture.second','disabled');await controller.waitForState('fixture.second','stopped',3000);
   controller.setDesiredState('fixture.second','enabled');await controller.waitForState('fixture.second','ready',3000);
   await assert.rejects(caller.call({tool:'echo',arguments:{text:'old'},timeoutMs:3000}));
   const refreshed:any=await caller.call({tool:'echo',arguments:{text:'fresh'},timeoutMs:3000});
   assert.equal(refreshed.structuredContent.text,'fresh');assert.equal(count(),1);
  }finally{caller.close();}
  await assert.rejects(caller.call({tool:'echo'}),/closed/);
  assert.equal((await req('/api/admin/plugin-call-grants/'+registration.record.id,'DELETE')).status,200);
  const created=await req('/api/admin/plugin-keys','POST',{name:'MCP Apps proof',grants:['fixture.first','fixture.second']});assert.equal(created.status,201);const access=(await created.json()).key;
  const preview=(id:string,body:unknown)=>req('/api/admin/plugins/'+id+'/mcp-preview','POST',body);
  const discovered=await preview('fixture.first',{action:'discover',key:access});
  assert.equal(discovered.status,200);assert.equal((await discovered.json()).tools[0].name,'echo');
  const opened=await preview('fixture.first',{action:'read',tool:'echo',key:access});
  assert.equal(opened.status,200);assert.equal((await opened.json()).html,'<h1>first</h1>');
  const called=await preview('fixture.second',{action:'call',tool:'echo',key:access,arguments:{text:'preview'}});
  assert.equal(called.status,200);assert.deepEqual((await called.json()).result.structuredContent,{text:'preview',label:'second'});
  assert.equal((await preview('fixture.third',{action:'discover',key:access})).status,403);
  assert.equal((await preview('fixture.first',{action:'call',tool:'unlisted',key:access,arguments:{}})).status,404);
  const sandbox=await req('/plugin-app-frame');assert.equal(sandbox.status,200);
  assert.match(sandbox.headers.get('content-security-policy')??'',/sandbox allow-scripts/);
  assert.match(sandbox.headers.get('content-security-policy')??'',/connect-src 'none'/);
  assert.equal(sandbox.headers.get('x-frame-options'),'SAMEORIGIN');
  const client=new Client({name:'apps-test',version:'1.0.0'},{versionNegotiation:{mode:'legacy'},capabilities:{extensions:{'io.modelcontextprotocol/ui':{mimeTypes:[RESOURCE_MIME_TYPE]}}}});
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(new URL(base+'/mcp'),{requestInit:{headers:{authorization:'Bearer '+access}}}));
  const tools=await client.listTools();
  const a=(tools.tools.find(t=>t.name==='fixture.first--echo')?._meta as any).ui.resourceUri;
  const b=(tools.tools.find(t=>t.name==='fixture.second--echo')?._meta as any).ui.resourceUri;
  assert.notEqual(a,b);assert.match(a,/^ui:\/\/mcp-suite\//);
  const resources=await client.listResources();
  assert.deepEqual(resources.resources.filter(r=>r.uri.startsWith('ui:')).map(r=>r.uri).sort(),[a,b].sort());
  const plain=resources.resources.filter(r=>r.uri.startsWith('mcp-suite://resource/'));
  assert.equal(plain.length,2);
  for(const item of plain){
    const content=(await client.readResource({uri:item.uri})).contents[0];
    assert.ok('text' in content);assert.equal(content.text,item.uri.includes('fixture.first')?'first resource':'second resource');
  }
  const prompts=await client.listPrompts();
  assert.deepEqual(prompts.prompts.map(p=>p.name).sort(),['fixture.first--greeting','fixture.second--greeting']);
  const greeting=await client.getPrompt({name:'fixture.second--greeting'});
  assert.deepEqual(greeting.messages,[{role:'user',content:{type:'text',text:'second prompt'}}]);
  await assert.rejects(client.getPrompt({name:'fixture.third--greeting'}));
  await assert.rejects(client.readResource({uri:'file:///shared.txt'}));
  const readHtml=async(uri:string)=>{const content=(await client.readResource({uri})).contents[0];assert.ok('text' in content);return content.text;};
  assert.equal(await readHtml(a),'<h1>first</h1>');
  assert.equal(await readHtml(b),'<h1>second</h1>');
  assert.deepEqual((await client.callTool({name:'fixture.second--echo',arguments:{text:'app'}})).structuredContent,{text:'app',label:'second'});
  await assert.rejects(client.readResource({uri:'ui://fixture/shared'}));
  const renewed=await callGrant('fixture.first','fixture.second');assert.equal(renewed.status,201);
  const renewedKey=(await renewed.json()).key;
  await first.close();await controller.recover('fixture.first');
  assert.equal(controller.get('fixture.first').observedState,'error');
  await assert.rejects(invoke(renewedKey));
  controller.setDesiredState('fixture.first','disabled');await controller.waitForState('fixture.first','stopped',3000);
  await assert.rejects(client.readResource({uri:a}));
  assert.equal(await readHtml(b),'<h1>second</h1>');
 }finally{
  for(const c of clients)await c.close();
  await controller.close();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));
  await first.close();await second.close();await store.close();await rm(dir,{recursive:true,force:true});
 }
});
