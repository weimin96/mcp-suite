import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createRemoteService} from './remote-service.js';
import {runInSpace,scopedEventName} from './request-context.js';

test('worker API preserves previews, history, MCP-equivalent service semantics and CAS',async()=>{
  const root=mkdtempSync(join(tmpdir(),'modra-worker-'));
  const remote=createRemoteService({projectRoot:root,workerCount:2});
  try{
    let event:{revision:number}|undefined;
    const initial=await remote.create('worker project');
    remote.changes.on(initial.id,(value:{revision:number})=>{event=value;});
    const source=initial.objects[0];
    const preview=await remote.preview(initial.id,1,[{
      op:'update',id:source.id,patch:{params:{...source.params,width:50}}
    }]);
    assert.equal(preview.mesh.triangles,12);
    assert.equal((await remote.get(initial.id)).revision,1);
    const [first,second]=await Promise.allSettled([
      remote.commit(initial.id,1,'web',{previewId:preview.previewId}),
      remote.commit(initial.id,1,'mcp',{commands:[{op:'rename_project',name:'racing writer'}]})
    ]);
    assert.equal([first,second].filter(x=>x.status==='fulfilled').length,1);
    const failed=[first,second].find(x=>x.status==='rejected');
    assert.equal(failed?.status,'rejected');
    if(failed?.status==='rejected')assert.equal(failed.reason.name,'ConflictError');
    const current=await remote.get(initial.id);
    assert.equal(current.revision,2);
    assert.deepEqual((await remote.versions(initial.id)).map(v=>v.revision),[2,1]);
    const document=await remote.modelDocument(initial.id);
    if(!('metadata' in document))throw new Error('expected full document');
    assert.equal(document.schemaVersion,2);
    assert.equal(document.geometry.length,1);
    assert.equal(document.scene[0].id,source.id);
    assert.equal(document.metadata.revision,2);
    const scene=await remote.sceneHierarchy(initial.id);
    assert.equal(scene.revision,2);
    assert.equal(scene.transformSpace,'absolute');
    assert.equal(scene.nodes.find(item=>item.id===source.id)?.geometryId,source.id);
    assert.deepEqual(scene.nodes.find(item=>item.key===scene.rootKey)?.children,
      ['object:'+source.id]);
    const focused=await remote.modelDocument(initial.id,source.id);
    if(!('projectId' in focused))throw new Error('expected focused inspection');
    assert.equal(focused.scene.id,source.id);
    assert.equal(focused.geometry.kind,'box');
    await assert.rejects(()=>remote.modelDocument(initial.id,crypto.randomUUID()),
      /不存在该对象/);
    const graph=await remote.featureGraph(initial.id,[source.id]);
    assert.equal(graph.revision,2);
    assert.ok(graph.nodes.some(node=>node.id===source.id));
    assert.ok(graph.impact?.affected.includes(source.id));
    const plan=await remote.featureRebuildPlan(initial.id,1);
    assert.deepEqual(plan.affected,[source.id]);
    assert.equal(plan.fromRevision,1);
    assert.equal(event?.revision,2);
    assert.equal((await remote.mesh(initial.id)).triangles,12);
    assert.ok((await remote.export(initial.id,'glb')).length>100);
    assert.equal((await remote.quality(initial.id)).quality.valid,true);
    let nativeEvent:{revision:number}|undefined;
    remote.changes.on(initial.id+':native',(value:{revision:number})=>{nativeEvent=value;});
    const native=await remote.nativeCreate(initial.id);
    assert.equal(native.document.metadata.revision,1);
    const copy=crypto.randomUUID();
    const linked=await remote.nativeCommit(initial.id,1,[{
      op:'instantiate',sourceId:source.id,id:copy,position:[70,0,0]
    }]);
    assert.equal(linked.document.scene.length,2);
    assert.deepEqual(linked.history?.undoStack,[1]);
    const reverted=await remote.nativeTravel(initial.id,2,'undo');
    assert.equal(reverted.document.scene.length,1);
    assert.equal(nativeEvent?.revision,3);
    const restored=await remote.nativeTravel(initial.id,3,'redo');
    assert.equal(restored.document.scene.length,2);
    await assert.rejects(()=>remote.nativeTravel(initial.id,3,'undo'),
      error=>error instanceof Error&&error.name==='ConflictError');
    assert.equal((await remote.get(initial.id)).revision,2);
  }finally{
    await remote.close();
    rmSync(root,{recursive:true,force:true});
  }
});

test('slow geometry in worker does not block main-thread timers',async()=>{
  const root=mkdtempSync(join(tmpdir(),'modra-worker-responsive-'));
  const remote=createRemoteService({projectRoot:root,workerCount:2});
  try{
    let ticked=false;
    const creating=remote.create('event loop responsiveness');
    await new Promise<void>(resolve=>setImmediate(()=>{ticked=true;resolve();}));
    assert.equal(ticked,true);
    const project=await creating;
    assert.equal(project.revision,1);
    assert.equal((await remote.list()).length,1);
  }finally{
    await remote.close();
    rmSync(root,{recursive:true,force:true});
  }
});

test('API key spaces isolate projects, previews, caches and revision events',async()=>{
  const root=mkdtempSync(join(tmpdir(),'modra-worker-spaces-'));
  const remote=createRemoteService({projectRoot:root,workerCount:2});
  const spaceA=crypto.randomUUID(),spaceB=crypto.randomUUID();
  try{
    const projectA=await runInSpace(spaceA,()=>remote.create('space A'));
    const projectB=await runInSpace(spaceB,()=>remote.create('space B'));
    assert.equal((await runInSpace(spaceA,()=>remote.list())).length,1);
    assert.equal((await runInSpace(spaceA,()=>remote.get(projectA.id))).name,'space A');
    assert.equal((await runInSpace(spaceB,()=>remote.list())).length,1);
    assert.equal((await runInSpace(spaceB,()=>remote.get(projectB.id))).name,'space B');
    await assert.rejects(()=>runInSpace(spaceA,()=>remote.get(projectB.id)),/项目不存在/);
    await assert.rejects(()=>runInSpace(spaceB,()=>remote.get(projectA.id)),/项目不存在/);

    let eventA=0,eventB=0;
    remote.changes.on(scopedEventName(spaceA,projectA.id),()=>eventA++);
    remote.changes.on(scopedEventName(spaceB,projectA.id),()=>eventB++);
    await runInSpace(spaceA,()=>remote.commit(projectA.id,1,'test',{
      commands:[{op:'rename_project',name:'space A updated'}]
    }));
    assert.equal(eventA,1);
    assert.equal(eventB,0);
    assert.equal((await runInSpace(spaceB,()=>remote.get(projectB.id))).revision,1);
  }finally{
    await remote.close();
    rmSync(root,{recursive:true,force:true});
  }
});

test('worker routes authoritative v2 reads and rollback without exposing stale legacy writes',async()=>{
  const root=mkdtempSync(join(tmpdir(),'modra-worker-primary-'));
  const remote=createRemoteService({projectRoot:root});
  try{
    const legacy=await remote.create('primary from worker');
    const native=await remote.nativeCreate(legacy.id);
    const copy=crypto.randomUUID();
    await remote.nativeCommit(legacy.id,1,[{
      op:'instantiate',sourceId:legacy.objects[0].id,id:copy,position:[90,20,0]
    }]);
    const switched=await remote.activatePrimaryV2(legacy.id,legacy.revision,2);
    assert.equal(switched.format,'v2');
    assert.equal((await remote.get(legacy.id)).objects.length,2);
    assert.equal((await remote.mesh(legacy.id)).parts.length,2);
    assert.deepEqual((await remote.versions(legacy.id)).map(entry=>entry.revision),[2,1]);
    assert.equal((await remote.legacyVersion(legacy.id,1)).objects.length,1);
    await assert.rejects(()=>remote.commit(legacy.id,1,'mcp',{commands:[
      {op:'rename_project',name:'stale'}
    ]}),/v2 主格式/);
    assert.equal((await remote.rollbackPrimaryV1(legacy.id,2)).format,'v1');
    assert.equal((await remote.get(legacy.id)).objects.length,1);
    assert.equal((await remote.nativeRead(legacy.id)).document.scene.length,2);
    assert.equal(native.document.metadata.revision,1);
  }finally{
    await remote.close();
    rmSync(root,{recursive:true,force:true});
  }
});
