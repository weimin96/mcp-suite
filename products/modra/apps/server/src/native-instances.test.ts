import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,existsSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {ProjectRepository} from './repository.js';
import {ModraService,ConflictError} from './service.js';
import {NativeInstanceRepository} from './native-instance-repository.js';
import {applyInstanceCommands,instanceCommandsSchema,nativeBranchFromProject,validateNativeBranch} from './native-instances.js';
import {materializeSharedObjects,restoreLegacyProject} from './model-document.js';
import {createObject,type NativeStructuralCommand} from '@modra/shared';
import {z} from 'zod';

function fixture(check:(service:ModraService,root:string)=>void){
  const root=mkdtempSync(join(tmpdir(),'modra-native-instances-'));
  try{check(new ModraService(new ProjectRepository(root)),root);}
  finally{rmSync(root,{recursive:true,force:true});}
}

test('multiple native instances share exactly one geometry definition and independently render scene attributes',()=>fixture((service)=>{
  const original=service.create('native-shared');
  const originalId=original.objects[0].id;
  const firstId=crypto.randomUUID(),secondId=crypto.randomUUID();
  const initial=service.nativeCreate(original.id);
  assert.equal(initial.sourceRevision,1);
  assert.equal(initial.document.metadata.revision,1);
  assert.equal(initial.document.geometry.length,1);
  assert.equal(initial.document.scene.length,1);
  const first=service.nativeCommit(original.id,1,[
    {op:'instantiate',sourceId:originalId,id:firstId,name:'Left copy',
      position:[70,0,0],color:'#ddeeaa'},
    {op:'instantiate',sourceId:originalId,id:secondId,name:'Right copy',
      position:[-70,0,0],rotation:[0,45,0],scale:[2,1,1],color:'#eebbcc'}
  ]);
  assert.equal(first.document.metadata.revision,2);
  assert.equal(first.document.scene.length,3);
  assert.equal(first.document.geometry.length,1,'must not physically duplicate definitions');
  assert.equal(first.document.scene[1].geometryId,originalId);
  assert.equal(first.document.scene[2].geometryId,originalId);
  assert.deepEqual(materializeSharedObjects(first.document).map(o=>o.position),[
    [0,20,0],[70,0,0],[-70,0,0]]);
  assert.throws(()=>restoreLegacyProject(first.document),/数量不一致/,
    'legacy serializer cannot silently flatten a real v2 shared document');
  const scene=service.nativeSceneHierarchy(original.id);
  assert.equal(scene.instanceMode,'shared-geometry');
  assert.equal(scene.nodes.find(item=>item.id===firstId)?.geometryId,originalId);
  const mesh=service.nativeMesh(original.id);
  assert.equal(mesh.revision,2);
  assert.equal(mesh.mesh.parts.length,3);
  assert.deepEqual(new Set(mesh.mesh.parts.map(item=>item.id)),
    new Set([originalId,firstId,secondId]));
  assert.equal(mesh.mesh.parts.find(part=>part.id===firstId)?.color,'#ddeeaa');
  assert.equal(mesh.mesh.parts.find(part=>part.id===secondId)?.color,'#eebbcc');
  const raw=service.repo.get(original.id);
  assert.equal(raw.revision,1,'v1 project must remain frozen');
  assert.equal(raw.objects.length,1);
  const exported=service.nativeExport(original.id,'glb');
  assert.equal(exported.buffer.toString('ascii',0,4),'glTF');
  assert.equal(exported.revision,2);
}));

test('native direct structural commands and legacy wrappers have identical atomic semantics',()=>fixture(service=>{
  const initial=service.create('direct structural protocol'),id=initial.id;
  const targetId=initial.objects[0].id;
  const second=createObject('box','第二个对象');
  second.position=[110,20,0];
  const cutter=createObject('cylinder','差集工具');
  cutter.position=[0,20,0];
  cutter.params.radius=5;
  const groupId=crypto.randomUUID(),featureId=crypto.randomUUID();
  const operations:NativeStructuralCommand[]=[
    {op:'add',object:second},
    {op:'add',object:cutter},
    {op:'add_boolean',targetId,toolId:cutter.id,operation:'subtract',featureId},
    {op:'set_boolean_enabled',targetId,featureId,enabled:false},
    {op:'group_create',id:groupId,name:'测试组',objectIds:[targetId,second.id]},
    {op:'group_move',id:groupId,offset:[25,0,0]},
    {op:'group_remove',id:groupId},
    {op:'rename_project',name:'new native project name'}
  ];
  const source=service.nativeCreate(id);
  const direct=instanceCommandsSchema.parse(operations);
  const wrapped=instanceCommandsSchema.parse(operations.map(command=>({
    op:'model_command' as const,command
  })));
  const nativeDoc=applyInstanceCommands(source,direct).document;
  const compatibleDoc=applyInstanceCommands(source,wrapped).document;
  assert.deepEqual(nativeDoc,compatibleDoc,'legacy shim and native ops must use one state reducer');
  assert.equal(nativeDoc.metadata.name,'new native project name');
  assert.equal(nativeDoc.groups?.length,0);
  assert.equal(nativeDoc.features.booleans[0].enabled,false);
  assert.deepEqual(materializeSharedObjects(nativeDoc).find(item=>item.id===targetId)?.position,
    [25,20,0]);
  const committed=service.nativeCommit(id,1,operations);
  assert.equal(committed.document.metadata.revision,2);
  assert.deepEqual(committed.document.scene,nativeDoc.scene);
  assert.equal(service.nativeMesh(id).quality.valid,true);
  assert.equal(service.repo.get(id).objects.length,1,'v1 must remain untouched');
  assert.equal(service.nativeTravel(id,2,'undo').document.scene.length,1);
  assert.equal(service.nativeTravel(id,3,'redo').document.scene.length,3);
  assert.doesNotThrow(()=>z.toJSONSchema(instanceCommandsSchema),
    'MCP can publish the direct operations without losing JSON Schema');
}));

test('v2 direct structural protocol rejects v1-only commands and invalid payloads before publishing',()=>fixture(service=>{
  const initial=service.create('native structural rejections'),id=initial.id;
  service.nativeCreate(id);
  const originalId=initial.objects[0].id;
  const unsupported=[
    {op:'update',id:originalId,patch:{name:'invalid'}},
    {op:'remove',id:originalId},
    {op:'duplicate',id:originalId,newId:crypto.randomUUID()},
    {op:'array',id:originalId,count:2,offset:[10,0,0]}
  ];
  for(const command of unsupported){
    assert.equal(instanceCommandsSchema.safeParse([command]).success,false,
      command.op+' must not be available as a native structural operation');
  }
  assert.equal(instanceCommandsSchema.safeParse([{
    op:'add',object:{...createObject('box'),name:''}
  }]).success,false,'direct commands must enforce the same object schema');
  const next=createObject('box','一次操作');
  assert.equal(instanceCommandsSchema.safeParse([
    {op:'add',object:next},
    {op:'model_command',command:{
      op:'duplicate',id:originalId,newId:crypto.randomUUID()
    }}
  ]).success,false,'a mixed batch must reject unsupported legacy wrappers');
  assert.equal(service.nativeRead(id).document.metadata.revision,1);
  assert.equal(service.nativeRead(id).document.scene.length,1);
  assert.throws(()=>service.nativeCommit(id,1,[{
    op:'add',object:{...next,params:{...next.params,height:-1}}
  }]),/无效|too_small|大于|>=|Invalid input/i);
  assert.equal(service.nativeRead(id).document.metadata.revision,1);
}));

test('native shell lifecycle uses the same direct command protocol, history and model validation',()=>fixture(service=>{
  const initial=service.create('direct shell lifecycle'),id=initial.id;
  const faceA=createObject('nurbsSurface','曲面 A');
  const faceB=createObject('nurbsSurface','曲面 B');
  faceB.position=[100,0,0];
  const shell={id:crypto.randomUUID(),name:'拼接曲面',
    objectIds:[faceA.id,faceB.id],tolerance:0.001};
  service.nativeCreate(id);
  const created=service.nativeCommit(id,1,[
    {op:'add',object:faceA},{op:'add',object:faceB},
    {op:'shell_create',shell}
  ]);
  assert.deepEqual(created.document.shells,[shell]);
  assert.equal(service.repo.get(id).objects.length,1,'shell must not enter v1 snapshot');
  const revised=service.nativeCommit(id,2,[{op:'shell_update',id:shell.id,
    patch:{name:'改名壳体',tolerance:0.005}}]);
  assert.equal(revised.document.shells?.[0].name,'改名壳体');
  assert.equal(revised.document.shells?.[0].tolerance,0.005);
  const removed=service.nativeCommit(id,3,[{op:'shell_remove',id:shell.id}]);
  assert.equal(removed.document.shells?.length,0);
  const undone=service.nativeTravel(id,4,'undo');
  assert.equal(undone.document.shells?.[0].name,'改名壳体');
  assert.equal(service.nativeRead(id).document.metadata.revision,5);
  assert.equal(service.nativeMesh(id).quality.valid,true);
}));

test('native independent duplication copies definitions without flattening live feature references',()=>fixture(service=>{
  const project=service.create('independent copy'),id=project.id,source=project.objects[0].id;
  const shared=crypto.randomUUID(),copy=crypto.randomUUID();
  service.nativeCreate(id);
  service.nativeCommit(id,1,[{op:'instantiate',sourceId:source,id:shared,
    position:[80,20,0]}]);
  const duplicated=service.nativeCommit(id,2,[{
    op:'duplicate_independent',sourceId:shared,id:copy,position:[140,20,0]
  }]);
  assert.equal(duplicated.document.scene.length,3);
  assert.equal(duplicated.document.geometry.length,2);
  assert.equal(duplicated.document.scene.find(node=>node.id===shared)?.geometryId,source);
  const isolated=duplicated.document.scene.find(node=>node.id===copy)!;
  assert.notEqual(isolated.geometryId,source);
  assert.equal(service.nativeMesh(id).quality.valid,true);
  const candidate=crypto.randomUUID();
  assert.throws(()=>service.nativeCommit(id,3,[
    {op:'duplicate_independent',sourceId:shared,id:candidate,
      position:[200,20,0]},
    {op:'duplicate_independent',sourceId:shared,id:copy}
  ]),/实例 ID 已存在/);
  assert.equal(service.nativeRead(id).document.metadata.revision,3);
  assert.equal(service.nativeRead(id).document.geometry.length,2,
    'failed mixed copy batch must not publish any geometry or scene node');
  service.nativeCommit(id,3,[{op:'geometry_update',geometryId:source,
    patch:{params:{...project.objects[0].params,width:65}}}]);
  const objects=service.nativeObjects(id).objects;
  assert.equal(objects.find(object=>object.id===source)?.params.width,65);
  assert.equal(objects.find(object=>object.id===shared)?.params.width,65);
  assert.equal(objects.find(object=>object.id===copy)?.params.width,40);
  const restored=service.nativeTravel(id,4,'undo');
  assert.equal(restored.document.geometry.length,2);
  assert.equal(service.nativeExport(id,'glb').buffer.toString('ascii',0,4),'glTF');
}));

test('independent duplication of a Boolean target owns distinct cutter geometry and feature IDs',()=>fixture(service=>{
  const project=service.create('Boolean independent copy');
  const id=project.id,source=project.objects[0].id;
  const cutter=createObject('cylinder','hole cutter');
  cutter.params.radius=6;cutter.params.height=60;
  cutter.position=[0,20,0];
  service.nativeCreate(id);
  service.nativeCommit(id,1,[
    {op:'model_command',command:{op:'add',object:cutter}},
    {op:'model_command',command:{op:'add_boolean',targetId:source,
      toolId:cutter.id,operation:'subtract',featureId:crypto.randomUUID()}}
  ]);
  const copy=crypto.randomUUID();
  const duplicated=service.nativeCommit(id,2,[{
    op:'duplicate_independent',sourceId:source,id:copy,position:[100,20,0]
  }]);
  assert.equal(duplicated.document.scene.length,4);
  assert.equal(duplicated.document.geometry.length,4);
  const originalStep=duplicated.document.features.booleans.find(step=>step.targetId===source)!;
  const copiedStep=duplicated.document.features.booleans.find(step=>step.targetId===copy)!;
  assert.notEqual(originalStep.toolId,copiedStep.toolId);
  assert.notEqual(originalStep.id,copiedStep.id);
  assert.notEqual(
    duplicated.document.scene.find(node=>node.id===originalStep.toolId)?.geometryId,
    duplicated.document.scene.find(node=>node.id===copiedStep.toolId)?.geometryId
  );
  assert.equal(service.nativeMesh(id).quality.valid,true);
  const linked=service.nativeCommit(id,3,[{
    op:'instantiate',sourceId:source,id:crypto.randomUUID(),position:[200,20,0]
  }]);
  assert.equal(linked.document.scene.length,6);
  assert.equal(linked.document.geometry.length,4,
    'linked copies still share their source and cutter geometry definitions');
}));

test('independent duplicate of a grouped object preserves world TRS outside its source group',()=>fixture(service=>{
  const project=service.create('deep copy out of group');
  const id=project.id,source=project.objects[0].id;
  const second=createObject('box','second'),groupId=crypto.randomUUID();
  second.position=[100,20,0];
  service.nativeCreate(id);
  service.nativeCommit(id,1,[{op:'model_command',command:{op:'add',object:second}}]);
  service.nativeCommit(id,2,[{op:'model_command',command:{
    op:'group_create',id:groupId,name:'rotated',objectIds:[source,second.id]
  }}]);
  service.nativeCommit(id,3,[{op:'group_transform',id:groupId,patch:{
    rotation:[0,0,90],scale:1.5
  }}]);
  const original=service.nativeObjects(id).objects.find(obj=>obj.id===source)!;
  const copyId=crypto.randomUUID();
  const result=service.nativeCommit(id,4,[{
    op:'duplicate_independent',sourceId:source,id:copyId,
    position:[original.position[0]+30,original.position[1],original.position[2]]
  }]);
  const copy=service.nativeObjects(id).objects.find(obj=>obj.id===copyId)!;
  assert.deepEqual(copy.position,[original.position[0]+30,
    original.position[1],original.position[2]]);
  assert.deepEqual(copy.scale,original.scale);
  for(let axis=0;axis<3;axis++)
    assert.ok(Math.abs(copy.rotation[axis]-original.rotation[axis])<1e-9);
  assert.equal(result.document.geometry.length,3);
  assert.ok(!result.document.groups?.[0].objectIds.includes(copyId));
  const originalGeometry=result.document.scene.find(node=>node.id===source)!.geometryId;
  const copiedGeometry=result.document.scene.find(node=>node.id===copyId)!.geometryId;
  assert.notEqual(originalGeometry,copiedGeometry);
  const moved=service.nativeCommit(id,5,[{
    op:'group_transform',id:groupId,patch:{position:[50,20,10]}
  }]);
  assert.equal(moved.document.metadata.revision,6);
  assert.deepEqual(service.nativeObjects(id).objects.find(obj=>obj.id===copyId)!.position,
    copy.position,'independent duplicate must not silently inherit the group');
  assert.equal(service.nativeMesh(id).quality.valid,true);
}));

test('shared source edits propagate; detach isolates copy-on-write geometry with stable scene IDs',()=>fixture((service)=>{
  const project=service.create('native-edits');
  const id=project.id,owner=project.objects[0].id,linked=crypto.randomUUID();
  service.nativeCreate(id);
  service.nativeCommit(id,1,[{
    op:'instantiate',sourceId:owner,id:linked,position:[70,0,0],color:'#ff0000'
  }]);
  const first=service.nativeCommit(id,2,[{
    op:'geometry_update',geometryId:owner,patch:{
      params:{...project.objects[0].params,width:80}
    }
  }]);
  assert.equal(first.document.geometry[0].params.width,80);
  assert.deepEqual(materializeSharedObjects(first.document).map(item=>item.params.width),[80,80]);
  const before=service.nativeMesh(id).mesh;
  const changed=service.nativeCommit(id,3,[
    {op:'detach',id:linked,geometryId:crypto.randomUUID()},
    {op:'scene_update',id:linked,patch:{name:'Detached instance',position:[140,0,0],
      color:'#ffff00'}}
  ]);
  assert.equal(changed.document.geometry.length,2);
  assert.notEqual(changed.document.scene[1].geometryId,owner);
  const distinct=changed.document.scene[1].geometryId;
  const after=service.nativeCommit(id,4,[{
    op:'geometry_update',geometryId:owner,patch:{
      params:{...project.objects[0].params,width:100}
    }
  }]);
  assert.equal(after.document.geometry.find(def=>def.id===owner)?.params.width,100);
  assert.equal(after.document.geometry.find(def=>def.id===distinct)?.params.width,80);
  assert.deepEqual(materializeSharedObjects(after.document).map(item=>item.params.width),[100,80]);
  assert.equal(after.document.scene.find(item=>item.id===linked)?.name,'Detached instance');
  assert.equal(service.nativeSceneHierarchy(id).instanceMode,'shared-geometry',
    'a detached geometry has its own ID, distinct from the scene node');
  const afterMesh=service.nativeMesh(id).mesh;
  assert.notDeepEqual(afterMesh.parts[0].positions,before.parts[0].positions);
  assert.equal(afterMesh.parts.find(part=>part.id===linked)?.color,'#ffff00');
  assert.equal(service.repo.get(id).revision,1);
}));

test('removing the original scene preserves definitions while linked instances exist',()=>fixture((service)=>{
  const source=service.create('remove prototype');
  const id=source.id,sourceId=source.objects[0].id,copyId=crypto.randomUUID();
  service.nativeCreate(id);
  service.nativeCommit(id,1,[{
    op:'instantiate',sourceId, id:copyId, position:[110,0,0]
  }]);
  const reduced=service.nativeCommit(id,2,[{op:'remove_instance',id:sourceId}]);
  assert.equal(reduced.document.scene.length,1);
  assert.equal(reduced.document.scene[0].id,copyId);
  assert.equal(reduced.document.scene[0].geometryId,sourceId);
  assert.equal(reduced.document.geometry.length,1);
  assert.equal(reduced.document.geometry[0].id,sourceId);
  assert.equal(service.nativeMesh(id).mesh.parts[0].id,copyId);
  const cleanup=service.nativeCommit(id,3,[{op:'remove_instance',id:copyId}]);
  assert.equal(cleanup.document.scene.length,0);
  assert.equal(cleanup.document.geometry.length,0);
  assert.equal(service.nativeMesh(id).mesh.parts.length,0);
}));

test('native instance restrictions reject feature references and invalid edits atomically',()=>fixture((service)=>{
  const project=service.create('errors');
  const id=project.id,source=project.objects[0].id;
  const branch=service.nativeCreate(id);
  assert.throws(()=>applyInstanceCommands(branch,[
    {op:'instantiate',sourceId:source,id:crypto.randomUUID(),scale:[0,1,1]}
  ]),/缩放|Zod/);
  assert.throws(()=>applyInstanceCommands(branch,[
    {op:'detach',id:source,geometryId:branch.document.geometry[0].id}
  ]),/独立几何定义 ID 已存在/);
  assert.throws(()=>service.nativeCommit(id,1,[
    {op:'instantiate',sourceId:source,id:crypto.randomUUID(),position:[60,0,0]},
    {op:'geometry_update',geometryId:source,patch:{
      params:{...project.objects[0].params,width:-5}
    }}
  ]),/too_small|Too small|greater_than|大于|无效|>=|Invalid input/i);
  assert.equal(service.nativeRead(id).document.metadata.revision,1);
  assert.equal(service.nativeRead(id).document.scene.length,1);
  assert.throws(()=>service.nativeCommit(id,999,[
    {op:'scene_update',id:source,patch:{name:'stale'}}
  ]),ConflictError);
}));

test('branch history survives restart, pagination and restore; legacy head never advances',()=>fixture((service,root)=>{
  const v1=service.create('persisted');
  const id=v1.id,source=v1.objects[0].id;
  service.nativeCreate(id);
  for(let i=0;i<5;i++){
    service.nativeCommit(id,i+1,[{
      op:'instantiate',sourceId:source,id:crypto.randomUUID(),
      position:[50+(i*50),0,0]
    }]);
  }
  assert.deepEqual(service.nativeHistory(id,1,2).items.map(item=>item.revision),[5,4]);
  const current=service.nativeRead(id);
  assert.equal(current.document.metadata.revision,6);
  assert.equal(current.document.geometry.length,1);
  const restarted=new ModraService(new ProjectRepository(root));
  assert.equal(restarted.nativeRead(id).document.scene.length,6);
  assert.equal(restarted.nativeMesh(id).mesh.parts.length,6);
  const recovered=restarted.nativeRestore(id,6,2);
  assert.equal(recovered.document.metadata.revision,7);
  assert.equal(recovered.document.scene.length,2);
  assert.equal(restarted.nativeHistory(id,0,1).items[0].revision,7);
  assert.equal(restarted.nativeRead(id).document.geometry.length,1);
  assert.equal(restarted.repo.get(id).revision,1);
  assert.equal(restarted.repo.versions(id).length,1);
  assert.equal(restarted.nativeDrop(id,7).removed,true);
  assert.throws(()=>restarted.nativeRead(id),/不存在/);
  assert.equal(restarted.repo.get(id).objects.length,1);
}));

test('native undo and redo share project travel semantics but retain independent durable history',()=>fixture((service,root)=>{
  const legacy=service.create('native undo');
  const id=legacy.id,source=legacy.objects[0].id,linked=crypto.randomUUID();
  // Native revision 1 must not inherit legacy revision IDs.
  service.commit(id,1,'test',{commands:[{op:'rename_project',name:'legacy renamed'}]});
  const created=service.nativeCreate(id);
  assert.deepEqual(created.history,{undoStack:[],redoStack:[]});
  assert.equal(created.document.metadata.undoStack,undefined);
  assert.throws(()=>service.nativeTravel(id,1,'undo'),/没有可撤销的操作/);
  service.nativeCommit(id,1,[{
    op:'instantiate',sourceId:source,id:linked,position:[90,0,0]
  }]);
  const edited=service.nativeCommit(id,2,[{
    op:'scene_update',id:linked,patch:{name:'renamed instance'}
  }]);
  assert.deepEqual(edited.history,{undoStack:[1,2],redoStack:[]});
  const restarted=new ModraService(new ProjectRepository(root));
  assert.throws(()=>restarted.nativeTravel(id,2,'undo'),ConflictError);
  const undo=restarted.nativeTravel(id,3,'undo');
  assert.equal(undo.document.metadata.revision,4);
  assert.equal(undo.document.scene.find(node=>node.id===linked)?.name,
    legacy.objects[0].name+' 实例');
  assert.deepEqual(undo.history,{undoStack:[1],redoStack:[3]});
  const undoAgain=restarted.nativeTravel(id,4,'undo');
  assert.equal(undoAgain.document.scene.length,1);
  assert.deepEqual(undoAgain.history,{undoStack:[],redoStack:[3,4]});
  assert.throws(()=>restarted.nativeTravel(id,5,'undo'),/没有可撤销的操作/);
  const redo=restarted.nativeTravel(id,5,'redo');
  assert.equal(redo.document.scene.length,2);
  assert.deepEqual(redo.history,{undoStack:[5],redoStack:[3]});
  const restored=restarted.nativeRestore(id,6,3);
  assert.equal(restored.document.scene.find(node=>node.id===linked)?.name,'renamed instance');
  assert.deepEqual(restored.history,{undoStack:[5,6],redoStack:[]});
  assert.throws(()=>restarted.nativeTravel(id,7,'redo'),/没有可重做的操作/);
  assert.equal(restarted.repo.get(id).revision,2);
  assert.equal(restarted.repo.get(id).objects.length,1);
  assert.equal(restarted.nativeHistory(id).total,7);
  const resumed=new ModraService(new ProjectRepository(root));
  assert.deepEqual(resumed.nativeRead(id).history,restored.history);
}));

test('legacy native snapshots without history remain traversable and become versioned without rewriting old snapshots',()=>fixture((service,root)=>{
  const project=service.create('old-native-head');
  service.nativeCreate(project.id);
  service.nativeCommit(project.id,1,[{
    op:'instantiate',sourceId:project.objects[0].id,
    id:crypto.randomUUID(),position:[85,0,0]
  }]);
  const dir=join(root,project.id,'native-instances');
  const head=join(dir,'current.json');
  const snapshot=join(dir,'versions','2.json');
  const content=JSON.parse(readFileSync(snapshot,'utf8'));
  delete content.history;
  content.document.metadata.undoStack=[1];
  // Simulate an actual pre-history snapshot, updating the durable digest.
  const raw=JSON.stringify(content);
  writeFileSync(snapshot,raw);
  writeFileSync(head,raw);
  const meta=join(dir,'versions','2.meta.json');
  const metadata=JSON.parse(readFileSync(meta,'utf8'));
  metadata.sha256=createHash('sha256').update(raw).digest('hex');
  writeFileSync(meta,JSON.stringify(metadata));
  const restarted=new ModraService(new ProjectRepository(root));
  assert.equal(restarted.nativeRead(project.id).history,undefined);
  const undone=restarted.nativeTravel(project.id,2,'undo');
  assert.equal(undone.document.scene.length,1);
  assert.deepEqual(undone.history,{undoStack:[],redoStack:[2]});
  assert.equal(undone.document.metadata.undoStack,undefined);
  assert.equal(restarted.instanceRepo.readVersion(project.id,2).history,undefined);
}));

test('native snapshots cannot expose orphan writes or accept tampered revision heads',()=>fixture((service,root)=>{
  const project=service.create('integrity');
  const branch=service.nativeCreate(project.id);
  const repo=new NativeInstanceRepository(service.repo);
  const parent=join(root,project.id,'native-instances');
  writeFileSync(join(parent,'versions','2.json'),JSON.stringify({
    ...branch,document:{...branch.document,metadata:{
      ...branch.document.metadata,revision:2}}}));
  assert.equal(repo.read(project.id).document.metadata.revision,1);
  assert.equal(repo.history(project.id).total,1);
  const head=join(parent,'current.json');
  const value=JSON.parse(readFileSync(head,'utf8'));
  value.document.scene[0].name='corrupt';
  writeFileSync(head,JSON.stringify(value));
  assert.throws(()=>repo.read(project.id),/不一致/);
  assert.equal(service.repo.get(project.id).revision,1);
}));

test('historical native snapshots have a committed digest independent of the current head',()=>fixture((service,root)=>{
  const project=service.create('historical integrity');
  service.nativeCreate(project.id);
  const copy=crypto.randomUUID();
  service.nativeCommit(project.id,1,[{
    op:'instantiate',sourceId:project.objects[0].id,id:copy,position:[90,0,0]
  }]);
  const path=join(root,project.id,'native-instances','versions','1.json');
  const data=JSON.parse(readFileSync(path,'utf8'));
  data.document.scene[0].name='tampered-but-valid';
  writeFileSync(path,JSON.stringify(data));
  assert.equal(service.nativeRead(project.id).document.metadata.revision,2,
    'corruption of historical versions must not silently change current head');
  assert.throws(()=>service.instanceRepo.readVersion(project.id,1),/摘要不一致/);
  assert.throws(()=>service.nativeRestore(project.id,2,1),/摘要不一致/);
  assert.equal(service.nativeRead(project.id).document.metadata.revision,2);
}));

test('native render-plan uses compact primitives and verified fallback for source-dependent geometry',()=>fixture((service)=>{
  const initial=service.create('native mixed render');
  const id=initial.id;
  service.nativeCreate(id);
  const first=service.nativeRenderPlan(id);
  assert.equal(first.mode,'instanced');
  if(first.mode!=='instanced')throw new Error('expected compact plan');
  assert.equal(first.instances.length,1);
  assert.equal(first.templates.length,1);
  assert.equal(first.triangles,12);
  assert.equal(service.nativeMesh(id).mesh.triangles,first.triangles);
  service.nativeDrop(id,1);
  const extrusion=createObject('extrusion','Linked sketch extrusion');
  service.commit(id,1,'test',{commands:[{op:'add',object:extrusion}]});
  const branch=service.nativeCreate(id);
  assert.equal(branch.sourceRevision,2);
  const fallback=service.nativeRenderPlan(id);
  assert.equal(fallback.mode,'legacy');
  if(fallback.mode!=='legacy')throw new Error('expected world mesh fallback');
  assert.ok(fallback.mesh.parts.length>=2);
  assert.equal(fallback.triangles,fallback.mesh.triangles);
  assert.equal(service.nativeMesh(id).quality.valid,true);
  assert.equal(service.nativeExport(id,'glb').buffer.toString('ascii',0,4),'glTF');
}));

test('v2 source references, parametric sketch editing and shared geometry keep their own revision boundary',()=>fixture(service=>{
  const project=service.create('native-linked-sketch'),id=project.id;
  const profile=createObject('profile','截面源');
  const extrusion=createObject('extrusion','拉伸实体');
  extrusion.position=[75,25,0];
  service.nativeCreate(id);
  service.nativeCommit(id,1,[
    {op:'model_command',command:{op:'add',object:profile}},
    {op:'model_command',command:{op:'add',object:extrusion}}
  ]);
  const linked=service.nativeCommit(id,2,[{
    op:'source_update',id:extrusion.id,patch:{profileRef:profile.id}
  }]);
  assert.equal(linked.document.features.sources.length,1);
  assert.equal(service.nativeObjects(id).objects.find(item=>item.id===extrusion.id)?.profileRef,
    profile.id);
  const before=service.nativeMesh(id);
  assert.equal(before.quality.valid,true);
  assert.throws(()=>service.nativeCommit(id,3,[{
    op:'geometry_update',geometryId:extrusion.id,patch:{
      sketch:[[0,0],[10,0],[10,10],[0,10]]
    }
  }]),/实时源引用/);
  assert.equal(service.nativeRead(id).document.metadata.revision,3,
    'rejected linked edit must not publish a revision');
  const revisedProfile=profile.sketch!.map(([x,z])=>[x*1.2,z] as [number,number]);
  const edited=service.nativeCommit(id,3,[{
    op:'geometry_update',geometryId:profile.id,patch:{sketch:revisedProfile}
  }]);
  assert.equal(edited.document.metadata.revision,4);
  assert.ok(service.nativeMesh(id).quality.valid);
  const after=service.nativeMesh(id);
  assert.notDeepEqual(before.mesh.parts.find(part=>part.id===extrusion.id)?.positions,
    after.mesh.parts.find(part=>part.id===extrusion.id)?.positions,
    'editing the linked source must rebuild the downstream extrusion');
  const detached=service.nativeCommit(id,4,[{
    op:'source_update',id:extrusion.id,patch:{profileRef:null}
  }]);
  assert.equal(detached.document.features.sources.length,0);
  assert.equal(service.nativeObjects(id).objects.find(item=>item.id===extrusion.id)?.profileRef,
    undefined);
  assert.equal(service.nativeExport(id,'glb').buffer.toString('ascii',0,4),'glTF');
  assert.equal(service.repo.get(id).revision,1);
}));

test('v2 source references belong to scene instances, even when geometry definitions are shared',()=>fixture(service=>{
  const project=service.create('instance source links'),id=project.id;
  const profile=createObject('profile','轮廓源');
  const extrusion=createObject('extrusion','被引用实例');
  const linkedId=crypto.randomUUID();
  service.nativeCreate(id);
  service.nativeCommit(id,1,[
    {op:'model_command',command:{op:'add',object:profile}},
    {op:'model_command',command:{op:'add',object:extrusion}}
  ]);
  service.nativeCommit(id,2,[{
    op:'instantiate',sourceId:extrusion.id,id:linkedId,position:[120,0,0]
  }]);
  const linked=service.nativeCommit(id,3,[{
    op:'source_update',id:linkedId,patch:{profileRef:profile.id}
  }]);
  assert.equal(linked.document.features.sources.length,1);
  const parent=linked.document.scene.find(node=>node.id===extrusion.id)!;
  const copy=linked.document.scene.find(node=>node.id===linkedId)!;
  assert.equal(copy.geometryId,parent.geometryId,'linking only one node must not duplicate geometry');
  const objects=service.nativeObjects(id).objects;
  assert.equal(objects.find(item=>item.id===linkedId)?.profileRef,profile.id);
  assert.equal(objects.find(item=>item.id===extrusion.id)?.profileRef,undefined);
  assert.throws(()=>service.nativeCommit(id,4,[{
    op:'geometry_update',geometryId:parent.geometryId,patch:{
      sketch:[[0,0],[14,0],[14,14],[0,14]]
    }
  }]),/实时源引用/);
  assert.throws(()=>service.nativeCommit(id,4,[{
    op:'source_update',id:project.objects[0].id,
    patch:{profileRef:profile.id}
  }]),/仅拉伸、旋转成型和扫掠/);
  assert.equal(service.nativeRead(id).document.metadata.revision,4);
  const removed=service.nativeCommit(id,4,[{
    op:'source_update',id:linkedId,patch:{profileRef:null}
  }]);
  assert.equal(removed.document.features.sources.length,0);
  assert.equal(service.nativeObjects(id).objects.find(item=>item.id===linkedId)?.profileRef,
    undefined);
  assert.equal(service.repo.get(id).revision,1);
}));

test('v2 standalone NURBS shells use branch-local sewing and export, not legacy snapshots',()=>fixture(service=>{
  const project=service.create('native NURBS shell'),id=project.id;
  const face=(x:number)=>{
    const object=createObject('nurbsSurface');
    object.position=[0,0,0];
    object.nurbsSurface={degreeU:1,degreeV:1,
      knotsU:[0,0,1,1],knotsV:[0,0,1,1],
      controls:[0,1].map(u=>[0,1].map(v=>({
        point:[x+10*u,0,10*v] as [number,number,number],weight:1
      })))};
    object.params.segments=10;
    return object;
  };
  const a=face(0),b=face(10),shell={
    id:crypto.randomUUID(),name:'开放曲面壳体',
    objectIds:[a.id,b.id],tolerance:0.001
  };
  service.nativeCreate(id);
  const saved=service.nativeCommit(id,1,[
    {op:'model_command',command:{op:'add',object:a}},
    {op:'model_command',command:{op:'add',object:b}},
    {op:'model_command',command:{op:'shell_create',shell}}
  ]);
  assert.equal(saved.document.shells?.length,1);
  assert.equal(service.get(id).brepShells?.length??0,0,
    'the v1 main project must remain unaware of draft v2 shells');
  assert.throws(()=>service.brepShell(id,shell.id),/B-rep 壳体不存在/);
  const report=service.nativeBrepShell(id,shell.id);
  assert.equal(report.revision,2);
  assert.equal(report.faceCount,2);
  assert.equal(report.g0Pairs,1);
  assert.equal(report.g1Pairs,1);
  assert.equal(report.topology.closed,false);
  assert.throws(()=>service.nativeBrepShellMeshSummary(id,shell.id),/未封闭/);
  assert.throws(()=>service.nativeExportBrepShell(id,shell.id,'glb'),/未封闭/);
  const changed=service.nativeCommit(id,2,[{
    op:'geometry_update',geometryId:b.id,patch:{
      nurbsSurface:{...b.nurbsSurface!,controls:b.nurbsSurface!.controls.map(
        row=>row.map(point=>({...point,point:[
          point.point[0],point.point[1]+2,point.point[2]
        ] as [number,number,number]})))}
    }
  }]);
  assert.equal(changed.document.metadata.revision,3);
  assert.equal(service.nativeBrepShell(id,shell.id).g0Pairs,0);
  assert.equal(service.nativeMesh(id).quality.valid,true);
  assert.equal(service.repo.get(id).objects.length,1);
}));
