import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {revokePluginKey} from '../src/plugin-access.js';
import {base,fixture,ids,mime} from './workspace-fixture.js';

async function pending(t:TestContext){
  const f=await fixture(t);
  await f.publish();
  await f.api(f.run,f.editor.key,'PUT',f.plan);
  await f.api(f.run+'/approve',f.reviewer.key,'POST',{expectedRevision:1});
  return {...f,advance:(status=200,revision=2)=>f.api(f.run+'/advance',f.editor.key,'POST',{expectedRevision:revision},status),
    transforms:()=>f.calls.filter(c=>c.endsWith(':workspace_transform')).length};
}

test('lost reply after dispatch: restart permits only a read-only status lookup and never repeats a transform',async t=>{
  const f=await pending(t);
  f.controls.lost=true;
  await f.advance(409);
  let run=await f.api(f.run,f.viewer.key);
  assert.equal(run.state,'uncertain');
  assert.equal(run.inputRead,true);
  assert.equal(run.revision,4);
  assert.equal(run.results.length,0);
  await f.restart();
  await f.advance(409,4);
  await f.api(f.run+'/reconcile',f.viewer.key,'POST',{expectedRevision:4},403);
  run=await f.api(f.run+'/reconcile',f.editor.key,'POST',{expectedRevision:4});
  assert.equal(run.state,'pending');
  assert.equal(run.step,1);
  assert.equal(run.results[0].type,mime.model);
  assert.equal(f.transforms(),1);
  assert.equal(f.calls.filter(c=>c.endsWith(':workspace_result')).length,1);
  await f.api(f.run+'/reconcile',f.editor.key,'POST',{expectedRevision:4},409);
  const cancelled=await f.api(f.run+'/cancel',f.editor.key,'POST',{expectedRevision:5});
  assert.equal(cancelled.state,'cancelled');
  await f.api(f.run+'/approve',f.reviewer.key,'POST',{expectedRevision:6},409);
});

test('pre-dispatch failure or a freeze keeps the step safe to retry; a mismatched reply is never trusted',async t=>{
  const f=await pending(t);
  f.controls.noContract=true;
  await f.advance(409);
  f.controls.noContract=false;
  await f.store.freezeAndExport();
  await f.advance(409);
  await f.store.thaw();
  const ready=await f.api(f.run,f.viewer.key);
  assert.equal(ready.state,'approved');
  assert.equal(ready.revision,2);
  assert.equal(f.transforms(),0);
  f.controls.corrupt=true;
  await f.advance(409);
  const after=await f.api(f.run,f.viewer.key);
  assert.equal(after.state,'uncertain');
  assert.equal(after.results.length,0);
  assert.equal(f.transforms(),1);
});

test('a response without verified input consumption cannot become a delivery via reconciliation',async t=>{
  const f=await pending(t);
  f.controls.noRead=true;
  await f.advance(409);
  const run=await f.api(f.run,f.viewer.key);
  assert.equal(run.inputRead,false);
  assert.equal(run.state,'uncertain');
  await f.api(f.run+'/reconcile',f.editor.key,'POST',{expectedRevision:run.revision},409);
  assert.equal(f.transforms(),1);
  assert.deepEqual(f.redemptions,[]);
});

test('revoked approvals and project changes invalidate pending authorizations; execution checks the live source grant',async t=>{
  const f=await pending(t);
  revokePluginKey(f.store,f.reviewer.record.id);
  await f.advance(409);
  const stale=await f.api(f.run,f.viewer.key);
  assert.equal(stale.needsApproval,true);
  const adminAction=f.path+'/runs/'+f.runId+'/approve';
  await f.api(adminAction,f.admin,'POST',{expectedRevision:2});
  await f.api(f.path,f.admin,'PUT',{expectedRevision:1,description:'范围调整',members:f.members.filter(m=>m.keyId!==f.reviewer.record.id)});
  await f.advance(409,3);
  await f.api(adminAction,f.admin,'POST',{expectedRevision:3});
  f.store.setPluginDesiredState(ids[0],'disabled');
  await f.advance(403,4);
  assert.equal(f.transforms(),0);
});

test('creator key revocation during processing blocks admission of results and retains a recoverable audit trail',async t=>{
  const f=await pending(t);
  f.controls.afterRead=()=>{revokePluginKey(f.store,f.editor.record.id);};
  await f.advance(409);
  await f.api(f.run,f.editor.key,'GET',undefined,401);
  const run=await f.api(f.run,f.viewer.key);
  assert.equal(run.state,'uncertain');
  assert.equal(run.results.length,0);
  assert.equal(f.transforms(),1);
  assert.equal(run.history.at(-1).action,'uncertain');
});

test('bounded, typed plans cannot carry free-form operations, destinations or caller-provided artifact claims',async t=>{
  const f=await fixture(t);
  await f.publish();
  const step=f.plan.steps[0];
  for(const steps of [[],Array(7).fill(step),[{...step,arguments:{}}],[{...step,operation:'other'}],
    [{...step,endpoint:'https://example.invalid'}],[{...step,type:'text/html'}]]){
    await f.api(base+'/runs/'+randomUUID(),f.editor.key,'PUT',{input:f.plan.input,steps},400);
  }
  await f.api(f.run,f.editor.key,'PUT',{...f.plan,input:{...f.plan.input,spaceId:f.other.record.spaceId}},400);
  await f.api(f.run,f.editor.key,'PUT',{...f.plan,steps:[{...step,type:mime.slides}]});
  await f.api(f.run+'/approve',f.reviewer.key,'POST',{expectedRevision:1});
  await f.api(f.run+'/advance',f.editor.key,'POST',{expectedRevision:2},409);
  assert.equal(f.calls.length,0);
  await f.api(f.run+'/cancel',f.editor.key,'POST',{expectedRevision:2});
});

test('a stale running lease never authorizes a second dispatch after a process exit',async t=>{
  const f=await pending(t);
  // Emulate a crash after a verified handoff and before the result transaction.
  f.controls.afterRead=()=>{void f.store.freezeAndExport();};
  await f.advance(409);
  await f.store.thaw();
  const run=await f.api(f.run,f.viewer.key);
  assert.equal(run.state,'running');
  assert.equal(run.canReconcile,false);
  await f.api(f.run+'/reconcile',f.editor.key,'POST',{expectedRevision:run.revision},409);
  f.store.pluginAccessWrite(db=>db.prepare('UPDATE mcp_workspace_runs SET updated_at=updated_at-100000 WHERE space_id=? AND run_id=?').run(f.spaceId,f.runId));
  await f.restart();
  await f.advance(409,run.revision);
  assert.equal((await f.api(f.run,f.viewer.key)).canReconcile,true);
  const recovered=await f.api(f.run+'/reconcile',f.editor.key,'POST',{expectedRevision:run.revision});
  assert.equal(recovered.results.length,1);
  assert.equal(f.transforms(),1);
});
