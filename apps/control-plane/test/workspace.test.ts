import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {digest} from '../src/model.js';
import {revalidateChunks} from '../src/plugin-artifact-gateway.js';
import {issuePluginKey,revokePluginKey} from '../src/plugin-access.js';
import {base,fixture,ids,mime} from './workspace-fixture.js';

test('project membership requires a matching Space, administrator and CAS; immutable history survives key rotation',async t=>{
  const f=await fixture(t);
  const {api,editor,viewer,other,path,members,admin}=f;
  const request={expectedRevision:0,description:'旧项目',members};
  await api(path,editor.key,'PUT',request,401);
  await api(path,admin,'PUT',request,409);
  await api(path,admin,'PUT',{...request,expectedRevision:1,members:[{keyId:other.record.id,role:'editor'}]},400);
  await api(path,admin,'PUT',{...request,expectedRevision:1,members:[members[0],members[0]]},400);
  await api(base+'/project','mcpctl_invalid','GET',undefined,403);
  await api(base+'/project',admin,'GET',undefined,401);
  const member=await api(base+'/project',editor.key);
  assert.equal(member.spaceId,f.spaceId);
  assert.equal(member.role,'editor');
  assert.equal((await f.raw(base+'/project',editor.key,'GET',undefined,{origin:'https://client.invalid'})).status,403);
  const proof=await f.publish();
  const replacement=issuePluginKey(f.store,'Replacement',ids,f.spaceId);
  await api(base+'/project',replacement.key,'GET',undefined,403);
  await api(base+'/project',viewer.key);
  const renewed=await api(path,admin,'PUT',{...request,expectedRevision:1,members:[
    {keyId:replacement.record.id,memberId:member.memberId,role:'editor'},...members.slice(1)]});
  assert.equal(renewed.revision,2);
  assert.equal((await api(base+'/project',replacement.key)).memberId,member.memberId);
  await api(base+'/project',editor.key,'GET',undefined,403);
  await f.restart();
  const read=await api(f.artifact+'/revisions/1',replacement.key);
  assert.deepEqual(read,proof);
  assert.throws(()=>f.store.pluginAccessWrite(db=>db.exec('UPDATE mcp_workspace_artifacts SET size=1')),/immutable/);
  const wrongSpace=issuePluginKey(f.store,'Unbound',ids,other.record.spaceId);
  assert.throws(()=>f.store.pluginAccessWrite(db=>db.prepare("INSERT INTO mcp_workspace_members VALUES(?,?,?,'viewer')").run(f.spaceId,randomUUID(),wrongSpace.record.id)),/FOREIGN KEY/);
  await f.store.freezeAndExport();
  await api(path,admin,'PUT',{expectedRevision:2,members:[],description:''},409);
  await f.store.thaw();
  assert.deepEqual(f.store.pluginAccessRead(db=>db.prepare('PRAGMA foreign_key_check').all()),[]);
});

test('artifact proofs come from bytes and producer Space, not caller metadata, names or pickup tickets',async t=>{
  const f=await fixture(t);
  const {api,editor,other,viewer,narrow,source,artifact,ticket}=f;
  const proof=await f.publish(),read=artifact+'/revisions/1',headers={'x-mcp-artifact-key':ticket};
  assert.equal(proof.digest,'sha256:'+digest(f.geo));
  assert.equal(proof.size,Buffer.byteLength(f.geo));
  assert.equal(proof.type,mime.map);
  assert.equal(proof.producer,ids[0]);
  assert.equal(proof.schemaVersion,1);
  assert.ok(!JSON.stringify(proof).includes(ticket));
  await api(artifact,viewer.key,'PUT',source,403,headers);
  await api(artifact,other.key,'PUT',source,403,headers);
  await api(read,other.key,'GET',undefined,404);
  await api(read,narrow.key,'GET',undefined,403);
  await api(artifact,editor.key,'PUT',source,409,headers);
  await api(artifact,editor.key,'PUT',{...source,digest:'not-authoritative'},400,headers);
  await api(artifact,editor.key,'PUT',{...source,file:'../x'},400,headers);
  assert.deepEqual(await api(base+'/artifacts',narrow.key),[]);
  const first=await f.raw(read+'/content',viewer.key);
  assert.equal(first.status,200);
  assert.equal(await first.text(),f.geo);
  assert.match(first.headers.get('content-disposition')!,/^attachment/);
  const file=f.files.get(ids[0]+'/'+source.file)!;
  file.content+=' changed';
  await api(read+'/content',viewer.key,'GET',undefined,409);
  f.controls.detour=true;
  await api(read+'/content',viewer.key,'GET',undefined,502,headers);
  f.controls.detour=false;
  const second=await api(artifact,editor.key,'PUT',{...source,expectedRevision:1},201,headers);
  assert.equal(second.revision,2);
  assert.notEqual(second.digest,proof.digest);
  assert.equal((await api(read,viewer.key)).digest,proof.digest);
  const existing=await f.raw('/api/plugins/'+ids[0]+'/artifacts/'+source.file,viewer.key,'GET',undefined,headers);
  assert.equal(existing.status,200);
  assert.equal(await existing.text(),file.content);
  f.store.setPluginDesiredState(ids[0],'disabled');
  f.store.unregisterPlugin(ids[0]);
  f.register(ids[0]);
  const next=issuePluginKey(f.store,'New registration',ids,f.spaceId);
  await api(f.path,f.admin,'PUT',{description:'',expectedRevision:1,members:[{keyId:next.record.id,role:'viewer'}]});
  await api(read,next.key,'GET',undefined,403);
  assert.deepEqual(await api(base+'/artifacts',next.key),[]);
});

test('optional discovery filters 552 tools, loads contracts on demand and never includes ungranted or offline tools',async t=>{
  const f=await fixture(t);
  const {api,narrow,editor}=f;
  const path=base+'/capabilities';
  const all=await api(path,editor.key);
  assert.equal(all.plugins.length,3);
  assert.equal(all.plugins.reduce((total:number,p:{toolCount:number})=>total+p.toolCount,0),552);
  assert.ok(!JSON.stringify(all).includes('inputSchema'));
  const timings:number[]=[];
  for(const [index,query] of ['规划地块范围','建筑物模型','规划汇报幻灯片'].entries()){
    const hit=await api(path+'/search',editor.key,'POST',{query,limit:1});
    timings.push(hit.elapsedMs);
    assert.equal(hit.results.length,1);
    assert.equal(hit.results[0].pluginId,ids[index]);
    assert.equal(hit.results[0].name,'studio_summary');
    assert.ok(!JSON.stringify(hit).includes('inputSchema'));
    const detail=await api(path+'/'+ids[index]+'/studio_summary',editor.key);
    assert.equal(detail.tool.inputSchema.properties.subject.type,'string');
  }
  t.diagnostic('3/3 expected first choices; elapsed ms '+timings.join(',')+'; catalog bytes '+Buffer.byteLength(JSON.stringify(all)));
  assert.equal((await api(path+'/search',editor.key,'POST',{tags:['建模']})).results[0].pluginId,ids[1]);
  assert.equal((await api(path,narrow.key)).plugins.length,1);
  await api(path+'/'+ids[0]+'/studio_summary',narrow.key,'GET',undefined,403);
  await api(path+'/search',editor.key,'POST',{query:'任务',limit:200},400);
  f.controls.offline=ids[1];
  const active=await api(path,editor.key);
  assert.equal(active.unavailable,1);
  assert.deepEqual(active.plugins.map((p:{pluginId:string})=>p.pluginId),[ids[0],ids[2]]);
  revokePluginKey(f.store,editor.record.id);
  await api(path,editor.key,'GET',undefined,401);
});

test('synthetic map → model → presentation over MCP, per-step approvals, single-use inputs, restart, delivery and audit',async t=>{
  const f=await fixture(t);
  const {api,run,editor,viewer,reviewer,narrow,other,plan}=f;
  await f.publish();
  const task=await api(run,editor.key,'PUT',plan);
  assert.equal(task.state,'pending');
  assert.deepEqual(await api(run,editor.key,'PUT',plan),task);
  await api(run,editor.key,'PUT',{...plan,steps:plan.steps.slice(0,1)},409);
  await api(run,viewer.key,'PUT',plan,403);
  await api(run,narrow.key,'GET',undefined,403);
  await api(run,other.key,'GET',undefined,404);
  await api(run+'/advance',editor.key,'POST',{expectedRevision:1},409);
  await api(run+'/approve',editor.key,'POST',{expectedRevision:1},403);
  await api(run+'/approve',reviewer.key,'POST',{expectedRevision:1});
  await api(run+'/approve',reviewer.key,'POST',{expectedRevision:1},409);
  const replies=await Promise.all([0,1].map(()=>f.raw(run+'/advance',editor.key,'POST',{expectedRevision:2})));
  assert.deepEqual(replies.map(r=>r.status).sort(),[200,409]);
  const next=await replies.find(r=>r.status===200)!.json();
  assert.equal(next.results[0].type,mime.model);
  assert.equal(next.revision,4);
  assert.equal(next.state,'pending');
  await f.restart();
  assert.equal((await api(run,viewer.key)).results[0].digest,next.results[0].digest);
  const adminAction=f.path+'/runs/'+f.runId+'/approve';
  await api(adminAction,editor.key,'POST',{expectedRevision:4},401);
  await api(adminAction,f.admin,'POST',{expectedRevision:4});
  const done=await api(run+'/advance',editor.key,'POST',{expectedRevision:5});
  assert.equal(done.state,'completed');
  assert.equal(done.delivery.type,mime.slides);
  assert.deepEqual(f.redemptions,[200,403,200,403]);
  assert.equal(f.calls.filter(c=>c.endsWith(':workspace_transform')).length,2);
  await api(run+'/advance',editor.key,'POST',{expectedRevision:done.revision},409);
  const delivery=await f.raw(base+'/artifacts/'+done.delivery.artifactId+'/revisions/1/content',viewer.key);
  assert.equal(delivery.status,200);
  assert.equal('sha256:'+digest(await delivery.text()),done.delivery.digest);
  const detail=await api(run,viewer.key);
  assert.deepEqual(detail.history.map((e:{action:string})=>e.action),['created','approved','dispatched','verified','approved','dispatched','verified']);
  const persisted=f.store.pluginAccessRead(db=>['artifacts','runs','events'].map(tbl=>db.prepare('SELECT * FROM mcp_workspace_'+tbl).all()));
  for(const secret of [f.ticket,f.geo,editor.key,'mcpinput_','transferToken'])assert.ok(!JSON.stringify(persisted).includes(secret));
});

test('long transfers stop before the next chunk if their registration or grant changes',async()=>{
  let delivered=0,checks=0;
  await assert.rejects(async()=>{
    const chunks=[Buffer.alloc(512*1024),Buffer.alloc(512*1024),Buffer.alloc(256)];
    for await(const chunk of revalidateChunks(chunks,async()=>{checks++;throw new Error('registration changed');})){
      delivered+=chunk.length;
    }
  },/registration changed/);
  assert.equal(checks,1);
  assert.equal(delivered,512*1024);
});

test('workflow pages load input revisions, products and approvals in a fixed read budget',async t=>{
  const f=await fixture(t);
  await f.publish();
  const add=async()=>f.api(base+'/runs/'+randomUUID(),f.editor.key,'PUT',f.plan);
  await add();
  let reads=0;
  const reset=f.store.pluginAccessRead(db=>{
    const prepare=db.prepare.bind(db);
    db.prepare=(sql:string)=>{if(/^\s*(SELECT|WITH)\b/i.test(sql))reads++;return prepare(sql);};
    return ()=>{db.prepare=prepare;};
  });
  try{
    const first=await f.api(f.path,f.admin);
    assert.equal(first.runs.length,1);
    const single=reads;
    for(let i=0;i<25;i++)await add();
    reads=0;
    const page=await f.api(f.path,f.admin);
    assert.equal(page.runs.length,25);
    assert.equal(reads,single);
    assert.ok(single<=8);
    assert.equal((await f.api(f.path+'?offset=25',f.admin)).runs.length,1);
    t.diagnostic('1 vs 25 workflows: '+single+' SELECTs each');
  }finally{reset();}
});
