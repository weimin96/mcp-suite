import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {digest} from '../src/model.js';
import {issuePluginKey,revokePluginKey} from '../src/plugin-access.js';
import type {GatewayTraces} from '../src/plugin-gateway-trace.js';
import {evaluate,holdout,tools,verification} from './workspace-discovery-eval.js';
import {base,fixture,ids} from './workspace-fixture.js';

const inventory=base+'/capabilities',search=inventory+'/search',ledger='/api/admin/plugin-traces';
type Fixture=Awaited<ReturnType<typeof fixture>>;
type Trace=ReturnType<GatewayTraces['recent']>[number];
async function lookup(f:Fixture,response:Response):Promise<Trace>{
  const traceId=response.headers.get('x-mcp-trace-id');
  assert.ok(traceId);
  const rows=await f.api(ledger+'?traceId='+traceId,f.admin);
  assert.equal(rows.length,1);
  assert.equal(rows[0].traceId,traceId);
  assert.equal(rows[0].httpStatus,response.status);
  assert.equal(rows[0].route,'workspace');
  return rows[0];
}

test('600 synthetic tools: top-3 recall, single-pass MCP delivery, negative tasks and payload budget',async t=>{
  const result=await evaluate(t,holdout);
  t.diagnostic(JSON.stringify(result));
  assert.equal(result.relevant,16);
  assert.equal(result.found,result.relevant);
  assert.equal(result.wrong,0);
  assert.equal(result.complete,result.positives);
  assert.equal(result.negative,3);
  assert.equal(result.falsePositive,0);
  assert.ok(result.meanSelectedBytes<result.fullBytes/25);
});

test('independent phrasing keeps its denominator, including an unsupported semantic paraphrase',async t=>{
  const result=await evaluate(t,verification);
  t.diagnostic(JSON.stringify(result));
  assert.equal(result.relevant,9);
  assert.equal(result.positives,7);
  assert.equal(result.negative,2);
  assert.ok(result.found>=8);
  assert.ok(result.complete>=6);
  assert.equal(result.wrong,0);
  assert.equal(result.falsePositive,0);
});

test('rank considers only current grants and treats task text and filters as local data',async t=>{
  const upstream:(string|undefined)[]=[];
  const f=await fixture(t,{tools,observe:(_id,_method,trace)=>upstream.push(trace)});
  upstream.length=0;
  const caller=randomUUID(),needle='private-task-98765';
  const response=await f.raw(search,f.editor.key,'POST',{query:'输出ｇｌｂ模型 '+needle,limit:2},{'X-MCP-Trace-Id':caller});
  const body=await response.json();
  assert.equal(body.results[0].name,'exportModelGLB');
  const trace=await lookup(f,response);
  assert.notEqual(trace.traceId,caller);
  assert.equal(trace.status,'ok');
  assert.equal(trace.method,'capabilities/search');
  assert.equal(trace.plugins.length,3);
  assert.ok(trace.plugins.every(p=>p.toolDispatches===0&&p.upstreamCalls===3));
  assert.ok(upstream.length>=9&&upstream.every(id=>id===trace.traceId));
  for(const stage of ['identity','authorization','routing','discovery','upstream','response'])
    assert.ok(trace.stages.some(s=>s.stage===stage&&s.count>0));
  assert.ok(!JSON.stringify(trace).includes(needle));
  await f.api(ledger,f.editor.key,'GET',undefined,401);
  const lookupName=await f.api(search,f.editor.key,'POST',{query:'inspectbuilding',limit:1});
  assert.equal(lookupName.results[0].name,'inspectBuilding');
  const filtered=await f.api(search,f.narrow.key,'POST',{query:'建筑',tags:[' 建筑 ']});
  const explicit=await f.api(search,f.editor.key,'POST',{pluginId:ids[1],query:'建筑',tags:['建筑']});
  assert.ok(filtered.results.length);
  assert.deepEqual(filtered.results,explicit.results);
  await f.api(inventory+'/'+ids[0]+'/inspectHeight',f.narrow.key,'GET',undefined,403);
  f.controls.offline=ids[0];
  const partial=await f.raw(search,f.editor.key,'POST',{query:'建筑'});
  const available=await partial.json();
  assert.equal(available.unavailable,1);
  assert.equal((await lookup(f,partial)).status,'partial');
  assert.ok(available.results.every((hit:{pluginId:string})=>hit.pluginId!==ids[0]));
  const failed=await f.raw(search,f.editor.key,'POST',{pluginId:ids[0]});
  assert.equal((await failed.json()).unavailable,1);
  assert.equal((await lookup(f,failed)).status,'failed');
});

test('a fifth plugin cannot cause already-read, restarted generations to reappear in discovery',async t=>{
  const all=[...ids,'studio.four','studio.five'];
  const visited:string[]=[];
  // The fifth request is a deterministic rendezvous: with four workers, at
  // least one full session is finished and its old result is waiting to emit.
  const f=await fixture(t,{tools:()=>tools(ids[0]),beforeList:async id=>{
    visited.push(id);
    if(visited.length!==all.length)return;
    const previous=visited.slice(0,-1);
    for(const changed of previous){
      f.store.setPluginDesiredState(changed,'disabled');
      f.store.setPluginDesiredState(changed,'enabled');
    }
    await Promise.all(previous.map(item=>f.ready(item)));
  }});
  for(const id of all.slice(3)){f.register(id);await f.ready(id);}
  const extra=issuePluginKey(f.store,'Wide',all,f.spaceId);
  await f.api(f.path,f.admin,'PUT',{description:'',expectedRevision:1,members:[{keyId:extra.record.id,role:'viewer'}]});
  const first=await f.api(inventory,extra.key);
  assert.equal(visited.length,5);
  assert.equal(first.unavailable,4);
  assert.deepEqual(first.plugins.map((item:{pluginId:string})=>item.pluginId),[visited[4]]);
  assert.equal((await f.api(inventory,extra.key)).plugins.length,5);
});

test('revoked key cannot receive a late shortlist or a runtime failure masked as an empty success',async t=>{
  let revoked=false;
  const f=await fixture(t,{beforeList:async()=>{
    if(revoked)return;
    revokePluginKey(f.store,f.editor.record.id);
    revoked=true;
  }});
  const reply=await f.raw(search,f.editor.key,'POST',{query:'地块'});
  assert.equal(reply.status,403);
  assert.equal((await reply.json()).results,undefined);
  const trace=await lookup(f,reply);
  assert.equal(trace.status,'rejected');
  assert.ok(trace.stages.some(s=>s.stage==='authorization'&&s.failures>0));
});

test('one workspace HTTP trace covers artifact checks, dispatches and replies without storing names or payloads',async t=>{
  const upstream:{id?:string;method:string}[]=[];
  const f=await fixture(t,{observe:(_plugin,method,id)=>upstream.push({id,method})});
  await f.publish();
  await f.api(f.run,f.editor.key,'PUT',f.plan);
  await f.api(f.run+'/approve',f.reviewer.key,'POST',{expectedRevision:1});
  upstream.length=0;
  const response=await f.raw(f.run+'/advance',f.editor.key,'POST',{expectedRevision:2});
  assert.equal((await response.json()).state,'pending');
  const trace=await lookup(f,response);
  assert.equal(trace.status,'ok');
  assert.equal(trace.method,'advance');
  assert.equal(trace.plugins.length,2);
  assert.equal(trace.stages.find(s=>s.stage==='artifact')?.count,2);
  assert.equal(upstream.filter(event=>event.method==='artifact').length,2);
  assert.ok(upstream.every(event=>event.id===trace.traceId));
  for(const [i,name] of ['workspace_artifact_ticket','workspace_transform'].entries()){
    const plugin=trace.plugins.find(p=>p.pluginId===ids[i])!;
    assert.equal(plugin.toolDispatches,1);
    assert.deepEqual(plugin.toolFingerprints,[digest(ids[i]+'\0'+name)]);
  }
  const all=await f.api(ledger,f.admin) as Trace[];
  assert.ok(!all.some(item=>item.httpStatus===0),'no orphan tool sessions in HTTP history');
  const json=JSON.stringify(all);
  for(const secret of [f.runId,f.spaceId,f.ticket,f.source.file,f.inputId,f.editor.key,f.geo,'mcpinput_','workspace_transform'])
    assert.ok(!json.includes(secret));
  await f.api(f.run+'/approve',f.reviewer.key,'POST',{expectedRevision:4});
  f.controls.lost=true;
  const lost=await f.raw(f.run+'/advance',f.editor.key,'POST',{expectedRevision:5});
  assert.equal(lost.status,409);
  await lost.json();
  const failure=await lookup(f,lost);
  assert.equal(failure.status,'upstream_error');
  assert.equal(failure.plugins.find(p=>p.pluginId===ids[2])?.toolDispatches,1);
  assert.equal((await f.api(f.run,f.editor.key)).state,'uncertain');
});

test('English grammatical words do not manufacture discovery matches',async t=>{
  const f=await fixture(t,{tools:()=>[{name:'listRecords',description:'List the records of a workspace',inputSchema:{type:'object'}}]});
  const miss=await f.api(search,f.editor.key,'POST',{query:'Translate a poem into French'});
  assert.deepEqual(miss.results,[]);
  const hit=await f.api(search,f.editor.key,'POST',{query:'List the records'});
  assert.equal(hit.results[0].name,'listRecords');
});
