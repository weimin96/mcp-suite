import {pluginTestHeaders} from './plugin-preconditions.js';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {Store} from '../src/db.js';
import {makeApp,config} from '../src/app.js';
import {Fault} from '../src/model.js';
import {PluginRuntimeController} from '../src/plugin-runtime.js';
import type {PluginLicense} from '../src/plugin-license.js';

test('license checks apply to actual enable, single and aggregate MCP and legacy adapter authorization',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'mcp-license-gateway-'));
 const store=new Store(join(dir,'control.sqlite'));await store.init();
 const allow=new Set(['fixture.allowed']);
 const license:PluginLicense={
  assertAllowed(id){if(!allow.has(id))throw new Fault(403,'许可未授权');},
  assertCanEnable(id){this.assertAllowed(id);},
  status(){return {mode:'licensed'};},
 };
 const upstream=createServer((req,res)=>{res.writeHead(200,{'content-type':'application/json'});res.end('{}');});
 upstream.listen(0,'127.0.0.1');await once(upstream,'listening');
 const ua=upstream.address();assert.ok(ua&&typeof ua==='object');
 const runtime=new PluginRuntimeController(store,{healthProbe:async()=>{}});
 const admin='admin-fixture-secret-token-1234',adapter='adapter-fixture-secret-token-1234';
 const app=makeApp(store,config({MCP_CONTROL_ADMIN_TOKEN:admin,MCP_CONTROL_MODRA_TOKEN:adapter}),runtime,license);
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');
 const sa=server.address();assert.ok(sa&&typeof sa==='object');
 const base='http://127.0.0.1:'+sa.port;
 async function api(path:string,key:string,method='GET',payload?:unknown,session?:string){
  return fetch(base+path,{method,headers:{...pluginTestHeaders(store,path,method,payload),authorization:'Bearer '+key,accept:'application/json, text/event-stream',...(payload!==undefined?{'content-type':'application/json'}:{}),...(session?{'mcp-session-id':session}:{})},body:payload===undefined?undefined:JSON.stringify(payload),signal:AbortSignal.timeout(3000)});
 }
 const init={jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'fixture',version:'1'}}};
 try{
  for(const id of ['fixture.allowed','fixture.denied']){
   store.registerPlugin({schemaVersion:1,id,version:'1.0.0',capabilities:['mcp'],runtime:{kind:'remote',url:'http://127.0.0.1:'+ua.port+'/mcp'}});
  }
  assert.equal((await api('/api/admin/plugins/fixture.denied/desired-state',admin,'PUT',{desiredState:'enabled'})).status,403);
  assert.equal(store.getPlugin('fixture.denied').desiredState,'disabled');
  assert.equal((await api('/api/admin/plugins/fixture.allowed/desired-state',admin,'PUT',{desiredState:'enabled'})).status,200);
  // Model a previously enabled deployment losing its entitlement without mutating data.
  store.setPluginDesiredState('fixture.denied','enabled');
  const keyResponse=await api('/api/admin/plugin-keys',admin,'POST',{name:'license fixture',grants:['fixture.allowed','fixture.denied']});
  assert.equal(keyResponse.status,201);const {key}=await keyResponse.json();
  assert.equal((await api('/mcp/fixture.denied',key,'POST',init)).status,403);
  const agg=await api('/mcp',key,'POST',init);assert.equal(agg.status,200);
  const session=agg.headers.get('mcp-session-id');assert.ok(session);await agg.text();
  await api('/mcp',key,'POST',{jsonrpc:'2.0',method:'notifications/initialized'},session);
  const forbidden=await api('/mcp',key,'POST',{jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'fixture.denied--lookup',arguments:{}}},session);
  assert.equal(forbidden.status,200);assert.ok((await forbidden.json()).error);
  const old=await store.create('legacy fixture',['modra']);
  assert.equal((await api('/api/control/v1/authorize',adapter,'POST',{product:'modra',apiKey:old.key})).status,403);
  assert.equal((await api('/api/admin/plugins',admin)).status,200);
  assert.equal((await api('/api/admin/plugins/fixture.denied/desired-state',admin,'PUT',{desiredState:'disabled'})).status,200);
 }finally{
  await runtime.close();server.closeAllConnections();upstream.closeAllConnections();
  await Promise.all([new Promise<void>(r=>server.close(()=>r())),new Promise<void>(r=>upstream.close(()=>r()))]);
  await store.close();await rm(dir,{recursive:true,force:true});
 }
});
