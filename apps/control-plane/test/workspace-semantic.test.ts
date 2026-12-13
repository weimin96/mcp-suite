import assert from 'node:assert/strict';
import {once} from 'node:events';
import {test,type TestContext} from 'node:test';
import express from 'express';
import {config} from '../src/app.js';
import {revokePluginKey} from '../src/plugin-access.js';
import {discoveryModel} from '../src/workspace-semantic.js';
import {tools} from './workspace-discovery-eval.js';
import {base,fixture,ids} from './workspace-fixture.js';

const catalog=base+'/capabilities',search=catalog+'/search';
const query='拼补破口',task={query,mode:'hybrid'};
const settings={MCP_CONTROL_ADMIN_TOKEN:'fixture-only-local-admin-token',MCP_CONTROL_DISCOVERY_MODEL:'fixture-v1'};
const allow=async()=>true;
type Reply=(req:express.Request,res:express.Response)=>unknown;
const reply:Reply=(req,res)=>{
  const data=req.body.input.map((text:string,index:number)=>({index,
    embedding:text===query||text==='exportModelGLB'||text.includes('网格修复')?[2,0]:[0,3]}));
  return res.json({model:req.body.model,data:data.reverse()});
};

// Deterministic transport fixture, not evidence for model quality.
async function local(t:TestContext,handler:Reply=reply){
  const calls:{headers:express.Request['headers'];body:{input:string[];model:string}}[]=[];
  const app=express();
  app.post('/v1/embeddings',express.json({limit:'256kb'}),async(req,res)=>{
    calls.push({headers:req.headers,body:req.body});
    await handler(req,res);
  });
  const server=app.listen(0,'127.0.0.1');
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));});
  await once(server,'listening');
  const address=server.address();
  assert.ok(address&&typeof address==='object');
  const url='http://127.0.0.1:'+address.port+'/v1/embeddings';
  const {discovery}=config({...settings,MCP_CONTROL_DISCOVERY_EMBEDDINGS:url});
  assert.ok(discovery);
  return {calls,discovery,url};
}

test('hybrid opt-in sends only the filtered projection, never credentials, arguments or unauthorized peers',async t=>{
  const {calls,discovery}=await local(t);
  const f=await fixture(t,{discovery,tools});
  const before=await f.api(search,f.narrow.key,'POST',{query});
  assert.deepEqual(before.results,[]);
  assert.equal(before.ranking,undefined);
  assert.equal((await f.api(catalog,f.editor.key)).plugins.length,3);
  for(const body of [{...task,mode:'auto'},{mode:'hybrid',query:' '},{...task,endpoint:'ignored'}])
    await f.api(search,f.editor.key,'POST',body,400);
  await f.api(search,f.narrow.key,'POST',{...task,pluginId:ids[0]},403);
  await f.api(catalog+'/'+ids[0]+'/inspectHeight',f.narrow.key,'GET',undefined,403);
  assert.equal(calls.length,0);
  const response=await f.raw(search,f.narrow.key,'POST',{...task,tags:['拓扑']},{cookie:'fixture-cookie=ignored'});
  const result=await response.json();
  assert.deepEqual(result.ranking,{mode:'hybrid',accepted:true});
  assert.equal(result.results[0].name,'meshRepair');
  assert.equal(result.results.length,1);
  assert.equal(result.results[0].inputSchema,undefined);
  assert.equal(calls.length,1);
  assert.deepEqual(calls[0].body,{model:settings.MCP_CONTROL_DISCOVERY_MODEL,encoding_format:'float',
    input:[query,'网格修复。缝合网格裂隙及修复重叠面。网格。拓扑']});
  for(const name of ['cookie','authorization','x-mcp-trace-id','traceparent','x-mcp-workspace-key-id'])
    assert.equal(calls[0].headers[name],undefined);
  const trace=await f.api('/api/admin/plugin-traces?traceId='+response.headers.get('x-mcp-trace-id'),f.admin);
  assert.equal(trace.length,1);
  for(const secret of [query,'网格修复',f.narrow.key,'meshRepair','fixture-cookie'])assert.ok(!JSON.stringify(trace).includes(secret));
  const detail=catalog+'/'+ids[1]+'/meshRepair';
  assert.deepEqual((await f.api(detail,f.narrow.key)).tool,tools(ids[1])[2]);
  const exact=await f.api(search,f.narrow.key,'POST',{...task,query:'exportModelGLB',limit:1});
  assert.equal(exact.results[0].name,'exportModelGLB');
  assert.equal(calls.length,5);
  const inputs=calls.slice(1).flatMap(call=>call.body.input);
  assert.equal(inputs.length,201);
  assert.ok(!inputs.some(text=>text.includes('地籍')||text.includes('演讲')));
  revokePluginKey(f.store,f.narrow.record.id);
  assert.notEqual((await f.raw(detail,f.narrow.key)).status,200);
  assert.deepEqual(f.calls,[]);
});

test('model authorization is rechecked before every batch and again before return, even after a failure',async t=>{
  for(const single of [false,true]){
    const localModel=await local(t,(req,res)=>{
      revokePluginKey(f.store,f.editor.record.id);
      if(single)return res.status(503).json({error:'fixture-only'});
      return reply(req,res);
    });
    const f=await fixture(t,{discovery:localModel.discovery,tools});
    const result=await f.api(search,f.editor.key,'POST',{...task,...(single&&{tags:['拓扑']})},403);
    assert.equal(result.results,undefined);
    assert.equal(localModel.calls.length,1);
    assert.deepEqual(f.calls,[]);
  }
});

test('runtime restart invalidates the entire model ranking and removes the stale plugin from fallback',async t=>{
  const model=await local(t,async(req,res)=>{
    f.store.setPluginDesiredState(ids[1],'disabled');
    f.store.setPluginDesiredState(ids[1],'enabled');
    await f.ready(ids[1]);
    return reply(req,res);
  });
  const f=await fixture(t,{discovery:model.discovery,tools});
  const result=await f.api(search,f.editor.key,'POST',{...task,query:'建筑'});
  assert.deepEqual(result.ranking,{mode:'lexical',reason:'scope_changed'});
  assert.equal(result.unavailable,1);
  assert.ok(result.results.length&&result.results.every((r:{pluginId:string})=>r.pluginId!==ids[1]));
  assert.equal(model.calls.length,1);
  assert.deepEqual(f.calls,[]);
});

test('no model, model ambiguity, missing tags and rejected transport do not execute or widen the search',async t=>{
  const a=await fixture(t,{tools});
  const request={...task,query:'网格修复'};
  const expected=(await a.api(search,a.editor.key,'POST',{query:request.query})).results;
  const disabled=await a.api(search,a.editor.key,'POST',request);
  assert.deepEqual(disabled.ranking,{mode:'lexical',reason:'disabled'});
  assert.deepEqual(disabled.results,expected);
  let redirect=false;
  const {calls,discovery,url}=await local(t,(req,res)=>redirect?res.redirect(307,url):
    res.json({data:req.body.input.map((_:string,index:number)=>({index,embedding:[0,1]}))}));
  const f=await fixture(t,{tools,discovery});
  const empty=await f.api(search,f.editor.key,'POST',{...task,tags:['没有此标签']});
  assert.deepEqual(empty.results,[]);
  assert.equal(calls.length,0);
  const tied=await f.api(search,f.editor.key,'POST',request);
  assert.deepEqual(tied.ranking,{mode:'hybrid',accepted:false});
  assert.deepEqual(tied.results,expected);
  assert.equal(calls.length,4);
  assert.equal(calls.flatMap(c=>c.body.input).length,213);
  redirect=true;
  const unavailable=await f.api(search,f.editor.key,'POST',request);
  assert.deepEqual(unavailable.ranking,{mode:'lexical',reason:'unavailable'});
  assert.deepEqual(unavailable.results,expected);
  assert.equal(calls.length,5);
  assert.deepEqual(f.calls,[]);
});

test('loopback-only configuration and bounded capacity, concurrency and cancellation',async t=>{
  assert.equal(discoveryModel({}),undefined);
  const signal=new AbortController().signal;
  for(const endpoint of ['http://invalid.example:99/v1/embeddings','http://127.0.0.1:65536/v1/embeddings',
    'http://127.0.0.1:80/other','http://127.0.0.1:80/v1/embeddings?token=ignored','http://user@127.0.0.1:80/v1/embeddings']){
    const misconfigured=discoveryModel({...settings,MCP_CONTROL_DISCOVERY_EMBEDDINGS:endpoint});
    assert.deepEqual(await misconfigured!(query,['label'],signal,allow),{reason:'invalid_config'});
  }
  const {calls,discovery}=await local(t,()=>{});
  assert.deepEqual(await discovery(query,Array.from({length:1025},(_,i)=>String(i)),signal,allow),{reason:'capacity'});
  let release!:(allowed:boolean)=>void;
  const gate=new Promise<boolean>(resolve=>{release=resolve;});
  const live=[1,2].map(()=>discovery(query,['label'],signal,()=>gate));
  assert.deepEqual(await discovery(query,['label'],signal,allow),{reason:'busy'});
  release(false);
  for(const result of await Promise.all(live))assert.deepEqual(result,{reason:'scope_changed'});
  assert.equal(calls.length,0);
  assert.deepEqual(await discovery(query,['label'],AbortSignal.timeout(50),allow),{reason:'timeout'});
});

test('malformed, missing and inconsistent embeddings cause visible fallback, never partial scores',async t=>{
  const row={index:0,embedding:[1,0]},valid={index:1,embedding:[1,0]};
  const samples=[{model:'other',data:[row,valid]},{data:[row,row]},{data:[row]},{data:[row,{...valid,embedding:[0,0]}]},
    {data:[row,{...valid,embedding:[1,0,1]}]},{data:[row,{...valid,embedding:['invalid',0]}]}];
  const {discovery}=await local(t,(_req,res)=>res.json(samples.shift()));
  const signal=new AbortController().signal;
  for(let i=samples.length;i>0;i--)assert.deepEqual(await discovery(query,['one'],signal,allow),{reason:'invalid_response'});
  assert.equal(samples.length,0);
});
