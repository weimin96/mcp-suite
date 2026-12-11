import {cadExecutable} from './cad-kernel.js';
import {rootFor} from './test-http-fixture.js';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createRemoteService} from './remote-service.js';
import {DEFAULT_SPACE_ID} from './request-context.js';

// OCCT writes the current second into the STEP FILE_NAME header. Byte-for-byte
// comparison still proves the recipe is identical after removing that field,
// without turning a correct restart into a timing-dependent test.
const withoutStepTimestamp=(buffer:Buffer)=>buffer.toString('utf8')
  .replace(/(FILE_NAME\('[^']*',')\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(')/,'$1<timestamp>$2');

test('worker API preserves previews, history, MCP-equivalent service semantics and CAS',async()=>{
  const root=mkdtempSync(join(tmpdir(),'modra-worker-'));
  const pool=createRemoteService({projectRoot:root,workerCount:2});
  const remote=pool.forSpace(DEFAULT_SPACE_ID);
  try{
    let event:{revision:number}|undefined;
    const initial=await remote.create('worker project');
    remote.subscribe(initial.id,'project',value=>{event=value;});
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
    assert.ok((await remote.exportCurrent(initial.id,'glb')).buffer.length>100);
    assert.equal((await remote.quality(initial.id)).quality.valid,true);
    let nativeEvent:{revision:number}|undefined;
    remote.subscribe(initial.id,'native',value=>{nativeEvent=value;});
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
    await pool.close();
    rmSync(root,{recursive:true,force:true});
  }
});

test('slow geometry in worker does not block main-thread timers',async()=>{
  const root=mkdtempSync(join(tmpdir(),'modra-worker-responsive-'));
  const pool=createRemoteService({projectRoot:root,workerCount:2});
  const remote=pool.forSpace(DEFAULT_SPACE_ID);
  try{
    let ticked=false;
    const creating=remote.create('event loop responsiveness');
    await new Promise<void>(resolve=>setImmediate(()=>{ticked=true;resolve();}));
    assert.equal(ticked,true);
    const project=await creating;
    assert.equal(project.revision,1);
    assert.equal((await remote.list()).length,1);
  }finally{
    await pool.close();
    rmSync(root,{recursive:true,force:true});
  }
});

test('API key spaces isolate projects, previews, caches and revision events',async()=>{
  const root=mkdtempSync(join(tmpdir(),'modra-worker-spaces-'));
  const pool=createRemoteService({projectRoot:root,workerCount:2});
  const a=pool.forSpace(crypto.randomUUID()),b=pool.forSpace(crypto.randomUUID());
  try{
    assert.throws(()=>pool.forSpace(''),/无效的 API Key 资源空间/);
    const [projectA,projectB]=await Promise.all([a.create('space A'),b.create('space B')]);
    assert.equal((await a.list()).length,1);
    assert.equal((await b.list()).length,1);
    assert.equal((await a.get(projectA.id)).name,'space A');
    assert.equal((await b.get(projectB.id)).name,'space B');
    await assert.rejects(()=>a.get(projectB.id),/项目不存在/);
    await assert.rejects(()=>b.get(projectA.id),/项目不存在/);

    let eventA=0,eventB=0;
    a.subscribe(projectA.id,'project',()=>eventA++);
    b.subscribe(projectA.id,'project',()=>eventB++);
    await a.commit(projectA.id,1,'test',{commands:[{op:'rename_project',name:'space A updated'}]});
    assert.equal(eventA,1);
    assert.equal(eventB,0);
    assert.equal((await b.get(projectB.id)).revision,1);
  }finally{
    await pool.close();
    rmSync(root,{recursive:true,force:true});
  }
});

test('worker routes authoritative v2 reads and rollback without exposing stale legacy writes',async()=>{
  const root=mkdtempSync(join(tmpdir(),'modra-worker-primary-'));
  const pool=createRemoteService({projectRoot:root});
  const remote=pool.forSpace(DEFAULT_SPACE_ID);
  try{
    const legacy=await remote.create('primary from worker');
    const preview=await remote.preview(legacy.id,1,[{op:'rename_project',name:'before format switch'}]);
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
    await assert.rejects(()=>remote.previewMesh(legacy.id,preview.previewId),/预览不存在|v2 主格式/);
    await assert.rejects(()=>remote.commit(legacy.id,1,'mcp',{commands:[
      {op:'rename_project',name:'stale'}
    ]}),/v2 主格式/);
    assert.equal((await remote.rollbackPrimaryV1(legacy.id,2)).format,'v1');
    await assert.rejects(()=>remote.commit(legacy.id,1,'mcp',{previewId:preview.previewId}),/预览已过期/);
    assert.equal((await remote.get(legacy.id)).objects.length,1);
    assert.equal((await remote.nativeRead(legacy.id)).document.scene.length,2);
    assert.equal(native.document.metadata.revision,1);
  }finally{
    await pool.close();
    rmSync(root,{recursive:true,force:true});
  }
});

test('Worker commits no geometry during exact STEP export and resolves the Modra-to-STEP axes',{
  skip:existsSync(cadExecutable())?false:'OCCT 8.0.2 CLI binary unavailable'
},async t=>{
  const root=rootFor(t);
  const pool=createRemoteService({projectRoot:join(root,'projects')});
  try{
    const owner=pool.forSpace(crypto.randomUUID()),other=pool.forSpace(crypto.randomUUID());
    const project=await owner.create('exact box');
    const {id:objectId,params}=project.objects[0];
    const saved=await owner.commit(project.id,1,'web',{commands:[{
      op:'update',id:objectId,patch:{position:[10,20,30],scale:[1,2,3],params:{...params,width:30,height:50}}
    }]});
    const mesh=await owner.mesh(project.id,saved.revision);
    assert.ok(mesh.bounds);
    const selection={format:'step',objectId} as const;
    const artifact=await owner.projectArtifact(project.id,selection,undefined,true);
    assert.equal(artifact.format,'step');
    assert.equal(artifact.engine.version,'8.0.2');
    assert.ok(artifact.buffer);
    const bytes=Buffer.from(artifact.buffer);
    assert.match(bytes.toString(),/^ISO-10303-21;/);
    assert.equal(bytes.length,artifact.byteLength);
    const {min,max}=mesh.bounds;
    const x=artifact.inspection.bounds;
    assert.deepEqual(x,{min:[min[0],-max[2],min[1]],max:[max[0],-min[2],max[1]]});
    assert.ok(Math.abs(artifact.inspection.volume-360000)<1e-6);
    assert.equal((await owner.get(project.id)).revision,saved.revision);
    await assert.rejects(()=>other.projectArtifact(project.id,selection,artifact,true),/项目不存在/);
    await assert.rejects(()=>owner.projectArtifact(project.id,selection,{...artifact,source:'v2'},true),
      {name:'ConflictError'});
  }finally{await pool.close();}
});

test('persisted rotated primitive recipe survives a worker restart without separate state',{
  skip:existsSync(cadExecutable())?false:'OCCT 8.0.2 CLI binary unavailable'
},async t=>{
  const root=join(rootFor(t),'projects');
  const space=crypto.randomUUID();
  let pool=createRemoteService({projectRoot:root});
  try{
    const owner=pool.forSpace(space);
    const project=await owner.create('rotated exact box');
    const {id:objectId,params}=project.objects[0];
    const saved=await owner.commit(project.id,1,'web',{commands:[{
      op:'update',id:objectId,
      patch:{position:[10,20,30],scale:[1,2,3],rotation:[15,25,10],
        params:{...params,width:30,height:50}}
    }]});
    const selection={format:'step',objectId} as const;
    const first=await owner.projectArtifact(project.id,selection,undefined,true);
    assert.ok(first.buffer);
    const firstBytes=Buffer.from(first.buffer);
    assert.match(firstBytes.toString(),/^ISO-10303-21;/);
    assert.equal(first.revision,saved.revision);
    assert.equal((await owner.get(project.id)).revision,saved.revision);

    // Reopen the same project directory with a fresh worker. The export must
    // rebuild the bounded recipe from the persisted snapshot, not from memory.
    await pool.close();
    pool=createRemoteService({projectRoot:root});
    const reopened=pool.forSpace(space);
    const second=await reopened.projectArtifact(project.id,selection,undefined,true);
    assert.ok(second.buffer);
    if(first.format!=='step'||second.format!=='step')throw new Error('expected STEP artifacts');
    assert.deepEqual(second.inspection,first.inspection);
    assert.equal(withoutStepTimestamp(Buffer.from(second.buffer)),
      withoutStepTimestamp(firstBytes));
    assert.equal(second.digest,first.digest);
    assert.equal(second.revision,saved.revision);
  }finally{await pool.close();}
});
