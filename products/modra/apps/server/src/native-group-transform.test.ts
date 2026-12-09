import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ProjectRepository} from './repository.js';
import {ModraService} from './service.js';
import {worldScene} from './native-group-transform.js';
import {
  nativeBranchFromProject,applyInstanceCommands,instanceCommandsSchema
} from './native-instances.js';
import {newProject} from './domain.js';
import {createObject} from '@modra/shared';
import {meshFor} from './kernel.js';

const close=(actual:number,expected:number,precision=1e-6)=>
  assert.ok(Math.abs(actual-expected)<precision,
    'expected '+actual+' to equal '+expected);
const position=(actual:readonly number[],expected:readonly number[])=>
  expected.forEach((value,index)=>close(actual[index],value));
function fixture(fn:(service:ModraService,root:string)=>void){
  const root=mkdtempSync(join(tmpdir(),'modra-native-group-'));
  try{fn(new ModraService(new ProjectRepository(root)),root);}
  finally{rmSync(root,{recursive:true,force:true});}
}

test('v2 group owns persistent local translation, rotation, uniform scale and unchanged shared definitions',()=>fixture((service,root)=>{
  const source=service.create('group TRS');
  const id=source.id,original=source.objects[0].id;
  const copy=crypto.randomUUID(),group=crypto.randomUUID();
  service.nativeCreate(id);
  service.nativeCommit(id,1,[{
    op:'instantiate',sourceId:original,id:copy,position:[120,20,0],scale:[1,2,1]
  }]);
  const before=service.nativeMesh(id);
  const grouped=service.nativeCommit(id,2,[{op:'model_command',command:{
    op:'group_create',id:group,name:'My group',objectIds:[original,copy]
  }}]);
  assert.deepEqual(grouped.document.groupTransforms?.[group],
    {position:[60,20,0],rotation:[0,0,0],scale:1});
  assert.equal(grouped.document.geometry.length,1);
  assert.deepEqual(service.nativeMesh(id).mesh.parts.map(part=>part.positions),
    before.mesh.parts.map(part=>part.positions));
  const rotated=service.nativeCommit(id,3,[{
    op:'group_transform',id:group,patch:{rotation:[0,0,90],scale:2}
  }]);
  assert.equal(rotated.document.metadata.revision,4);
  assert.equal(rotated.document.geometry.length,1);
  const projected=service.nativeObjects(id).objects;
  position(projected.find(o=>o.id===original)!.position,[60,-100,0]);
  position(projected.find(o=>o.id===copy)!.position,[60,140,0]);
  position(projected.find(o=>o.id===copy)!.scale,[2,4,2]);
  position(projected.find(o=>o.id===copy)!.rotation,[0,0,90]);
  const hierarchy=service.nativeSceneHierarchy(id);
  assert.equal(hierarchy.transformSpace,'hierarchical');
  assert.equal(hierarchy.nodes.find(node=>node.key==='object:'+copy)?.parentKey,
    'group:'+group);
  const groupNode=hierarchy.nodes.find(node=>node.key==='group:'+group)!;
  position(groupNode.position!,[60,20,0]);
  position(groupNode.rotation!,[0,0,90]);
  position(groupNode.scale!,[2,2,2]);
  const childNode=hierarchy.nodes.find(node=>node.key==='object:'+copy)!;
  position(childNode.position!,[60,140,0]);
  position(childNode.localPosition!,[60,0,0]);
  position(childNode.localScale!,[1,2,1]);
  const plan=service.nativeRenderPlan(id);
  assert.equal(plan.mode,'instanced');
  if(plan.mode==='instanced'){
    assert.equal(plan.templates.length,1);
    position(plan.instances.find(instance=>instance.id===copy)!.position,[60,140,0]);
  }
  assert.equal(service.nativeMesh(id).quality.valid,true);
  assert.equal(service.nativeExport(id,'glb').buffer.toString('ascii',0,4),'glTF');
  const primary=service.activatePrimaryV2(id,1,4);
  assert.equal(primary.format,'v2');
  position(service.get(id).objects.find(o=>o.id===copy)!.position,[60,140,0]);
  assert.equal(service.mesh(id).parts.length,2);
  assert.equal(service.export(id,'glb').toString('ascii',0,4),'glTF');
  const restarted=new ModraService(new ProjectRepository(root));
  assert.equal(restarted.nativeRead(id).document.groupTransforms?.[group]?.scale,2);
  assert.equal(restarted.primaryStatus(id).format,'v2');
  const undone=restarted.nativeTravel(id,4,'undo');
  assert.equal(undone.document.groupTransforms?.[group]?.scale,1);
  const redone=restarted.nativeTravel(id,5,'redo');
  assert.equal(redone.document.groupTransforms?.[group]?.scale,2);
  const removed=restarted.nativeCommit(id,6,[{op:'model_command',command:{
    op:'group_remove',id:group
  }}]);
  assert.equal(removed.document.groups?.length,0);
  assert.equal(Object.keys(removed.document.groupTransforms??{}).length,0);
  position(restarted.nativeObjects(id).objects.find(obj=>obj.id===copy)!.position,
    [60,140,0]);
  assert.equal(restarted.nativeMesh(id).quality.valid,true);
  assert.equal(restarted.repo.get(id).revision,1);
}));

test('grouped scene_update uses world inputs, copying out of the group keeps world transform',()=>fixture(service=>{
  const project=service.create('group world edits'),id=project.id,owner=project.objects[0].id;
  const copy=crypto.randomUUID(),external=crypto.randomUUID(),group=crypto.randomUUID();
  service.nativeCreate(id);
  service.nativeCommit(id,1,[{
    op:'instantiate',sourceId:owner,id:copy,position:[80,20,0]
  }]);
  service.nativeCommit(id,2,[{op:'model_command',command:{
    op:'group_create',id:group,name:'pair',objectIds:[owner,copy]
  }}]);
  service.nativeCommit(id,3,[{op:'group_transform',id:group,patch:{
    rotation:[0,0,90],position:[100,60,0],scale:2
  }}]);
  const moved=service.nativeCommit(id,4,[{op:'scene_update',id:copy,patch:{
    position:[200,60,0],rotation:[0,0,45],scale:[4,2,2]
  }}]);
  const local=moved.document.scene.find(node=>node.id===copy)!;
  position(local.position,[0,-50,0]);
  position(local.rotation,[0,0,-45]);
  position(local.scale,[2,1,1]);
  position(worldScene(moved.document).get(copy)!.position,[200,60,0]);
  const instantiated=service.nativeCommit(id,5,[{
    op:'instantiate',sourceId:copy,id:external,position:[250,60,0]
  }]);
  const separate=instantiated.document.scene.find(node=>node.id===external)!;
  position(separate.position,[250,60,0]);
  position(separate.rotation,[0,0,45]);
  assert.equal(instantiated.document.groups?.[0].objectIds.includes(external),false);
  service.nativeCommit(id,6,[{op:'model_command',command:{
    op:'group_move',id:group,offset:[10,0,0]
  }}]);
  position(service.nativeObjects(id).objects.find(o=>o.id===copy)!.position,[210,60,0]);
  position(service.nativeObjects(id).objects.find(o=>o.id===external)!.position,[250,60,0]);
}));

test('removing a member of a two-object group bakes the remaining world transform',()=>fixture(service=>{
  const project=service.create('ungroup after remove'),id=project.id,owner=project.objects[0].id;
  const copy=crypto.randomUUID(),group=crypto.randomUUID();
  service.nativeCreate(id);
  service.nativeCommit(id,1,[{
    op:'instantiate',sourceId:owner,id:copy,position:[80,20,0]
  }]);
  service.nativeCommit(id,2,[{op:'model_command',command:{
    op:'group_create',id:group,name:'pair',objectIds:[owner,copy]
  }}]);
  service.nativeCommit(id,3,[{op:'group_transform',id:group,patch:{
    rotation:[0,0,90],scale:1.5
  }}]);
  const world=service.nativeObjects(id).objects.find(o=>o.id===owner)!;
  const removed=service.nativeCommit(id,4,[{op:'remove_instance',id:copy}]);
  assert.equal(removed.document.groups?.length,0);
  assert.equal(Object.keys(removed.document.groupTransforms??{}).length,0);
  position(service.nativeObjects(id).objects[0].position,world.position);
  position(service.nativeObjects(id).objects[0].rotation,world.rotation);
  assert.equal(service.nativeMesh(id).quality.valid,true);
}));

test('Boolean cutters inherit their owners group transform without becoming duplicate group members',()=>fixture(service=>{
  const project=service.create('group Boolean owner');
  const id=project.id,target=project.objects[0].id,other=createObject('box','adjacent');
  const cutter=createObject('cylinder','cutter'),group=crypto.randomUUID();
  other.position=[80,20,0];cutter.position=[0,20,0];
  service.nativeCreate(id);
  service.nativeCommit(id,1,[
    {op:'model_command',command:{op:'add',object:other}},
    {op:'model_command',command:{op:'add',object:cutter}},
    {op:'model_command',command:{
      op:'add_boolean',targetId:target,toolId:cutter.id,featureId:crypto.randomUUID(),
      operation:'subtract'
    }}
  ]);
  // Disable CSG while verifying transform propagation independently from the
  // expensive SDF tessellator; disabled steps still own their cutter.
  const feature=service.nativeRead(id).document.features.booleans[0];
  service.nativeCommit(id,2,[{op:'model_command',command:{
    op:'set_boolean_enabled',targetId:target,featureId:feature.id,enabled:false
  }}]);
  service.nativeCommit(id,3,[{op:'model_command',command:{
    op:'group_create',id:group,name:'rigid pair',objectIds:[target,other.id]
  }}]);
  service.nativeCommit(id,4,[{op:'group_transform',id:group,
    patch:{rotation:[0,0,90],scale:2}}]);
  const objects=service.nativeObjects(id).objects;
  const targetPos=objects.find(o=>o.id===target)!.position;
  const cutterPos=objects.find(o=>o.id===cutter.id)!.position;
  position(targetPos,[40,-60,0]);
  position(cutterPos,targetPos);
  const hierarchy=service.nativeSceneHierarchy(id);
  assert.equal(hierarchy.nodes.find(node=>node.id===cutter.id)?.parentKey,'object:'+target);
  assert.equal(hierarchy.nodes.find(node=>node.id===target)?.parentKey,'group:'+group);
  assert.equal(service.nativeMesh(id).quality.valid,true);
  service.nativeCommit(id,5,[{op:'scene_update',id:target,patch:{
    position:[40,-30,0]
  }}]);
  const moved=service.nativeObjects(id).objects;
  position(moved.find(o=>o.id===target)!.position,[40,-30,0]);
  position(moved.find(o=>o.id===cutter.id)!.position,[40,-30,0]);
  service.nativeCommit(id,6,[{op:'model_command',command:{
    op:'group_remove',id:group
  }}]);
  const baked=service.nativeObjects(id).objects;
  position(baked.find(o=>o.id===target)!.position,[40,-30,0]);
  position(baked.find(o=>o.id===cutter.id)!.position,[40,-30,0]);
  assert.equal(service.nativeSceneHierarchy(id).transformSpace,'absolute');
}));

test('3-axis group rotations and nonuniform child scale match authoritative Rust geometry',()=>fixture(service=>{
  const source=service.create('3-axis composition'),id=source.id,root=source.objects[0].id;
  const linked=crypto.randomUUID(),group=crypto.randomUUID();
  service.nativeCreate(id);
  service.nativeCommit(id,1,[{
    op:'instantiate',sourceId:root,id:linked,position:[90,45,17],
    rotation:[15,-22,35],scale:[1.2,0.7,2.1]
  }]);
  const original=service.nativeMesh(id).mesh;
  service.nativeCommit(id,2,[{op:'model_command',command:{
    op:'group_create',id:group,name:'XYZ',objectIds:[root,linked]
  }}]);
  const unchanged=service.nativeMesh(id).mesh;
  assert.deepEqual(unchanged.parts.map(part=>part.positions),
    original.parts.map(part=>part.positions));
  service.nativeCommit(id,3,[{op:'group_transform',id:group,patch:{
    rotation:[32,41,67],scale:1.75,position:[50,75,20]
  }}]);
  const native=service.nativeMesh(id);
  const project={...service.get(id),objects:service.nativeObjects(id).objects};
  const direct=meshFor(project);
  assert.equal(native.mesh.parts.length,direct.parts.length);
  assert.equal(native.mesh.triangles,direct.triangles);
  for(let index=0;index<direct.parts.length;index++){
    const part=native.mesh.parts[index],expected=direct.parts[index];
    assert.deepEqual(part.indices,expected.indices);
    assert.equal(part.positions.length,expected.positions.length);
    for(let i=0;i<part.positions.length;i++)
      close(part.positions[i],expected.positions[i],0.016);
    for(let i=0;i<part.normals.length;i+=3){
      const dot=part.normals[i]*expected.normals[i]+
        part.normals[i+1]*expected.normals[i+1]+
        part.normals[i+2]*expected.normals[i+2];
      assert.ok(dot>0.998,'expected matching world-space normal');
    }
  }
  assert.equal(native.quality.valid,true);
}));

test('group validation rejects orphan transforms and unsupported non-uniform scale',()=>{
  const project=newProject('invalid');
  const branch=nativeBranchFromProject(project);
  assert.throws(()=>applyInstanceCommands(branch,[{
    op:'group_transform',id:crypto.randomUUID(),patch:{scale:2}
  }]),/分组不存在/);
  assert.throws(()=>instanceCommandsSchema.parse([{
    op:'group_transform',id:crypto.randomUUID(),
    patch:{scale:[2,3,4] as unknown as number}
  }]),/number/);
  branch.document.groupTransforms={
    [crypto.randomUUID()]:{position:[0,0,0],rotation:[0,0,0],scale:1}
  };
  assert.throws(()=>worldScene(branch.document),/不存在的分组/);
});
