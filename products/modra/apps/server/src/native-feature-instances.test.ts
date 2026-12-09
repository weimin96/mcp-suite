import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createObject} from '@modra/shared';
import {ProjectRepository} from './repository.js';
import {ModraService} from './service.js';
import {applyInstanceCommands} from './native-instances.js';
import {materializeSharedObjects} from './model-document.js';
import {evaluateGeometry} from './geometry-dependencies.js';
import {newProject} from './domain.js';
import {nativeBranchFromProject} from './native-instances.js';

function fixture(run:(service:ModraService)=>void){
  const root=mkdtempSync(join(tmpdir(),'modra-native-features-'));
  try{run(new ModraService(new ProjectRepository(root)));}
  finally{rmSync(root,{recursive:true,force:true});}
}

test('a linked extrusion instance preserves live Profile source and shares its geometry definition',()=>fixture(service=>{
  const base=service.create('profile linked v2');
  const profile=createObject('profile','Source profile');
  const extrusion=createObject('extrusion','Profile extrusion');
  extrusion.profileRef=profile.id;
  extrusion.position=[0,20,0];
  service.commit(base.id,1,'test',{commands:[
    {op:'add',object:profile},{op:'add',object:extrusion}
  ]});
  const branch=service.nativeCreate(base.id);
  const cloneId=crypto.randomUUID();
  const clone=service.nativeCommit(base.id,1,[{
    op:'instantiate',sourceId:extrusion.id,id:cloneId,
    name:'Linked extrusion copy',position:[110,20,0],
    rotation:[0,24,0],scale:[1.25,1,1],color:'#ffaa66'
  }]);
  assert.equal(clone.document.geometry.length,3);
  assert.equal(clone.document.scene.length,4);
  const sourceLink=clone.document.features.sources.find(link=>
    link.targetId===cloneId&&link.type==='profile');
  assert.equal(sourceLink?.sourceId,profile.id);
  assert.equal(clone.document.scene.find(node=>node.id===cloneId)?.geometryId,extrusion.id);
  assert.equal(service.nativeFeatureGraph(base.id).edges
    .find(edge=>edge.from===profile.id&&edge.to===cloneId)?.role,'profile');
  const profileImpact=service.nativeGeometryImpact(base.id,profile.id);
  assert.deepEqual(profileImpact.directInstances,[profile.id]);
  assert.deepEqual(new Set(profileImpact.affected),
    new Set([profile.id,extrusion.id,cloneId]));
  const extrusionImpact=service.nativeGeometryImpact(base.id,extrusion.id);
  assert.deepEqual(extrusionImpact.directInstances,[extrusion.id,cloneId]);
  assert.deepEqual(extrusionImpact.affected,[extrusion.id,cloneId]);
  const before=service.nativeMesh(base.id);
  assert.equal(before.quality.valid,true);
  const newSketch:[number,number][]=[
    [-21,-15],[21,-15],[21,15],[-21,15]
  ];
  const edited=service.nativeCommit(base.id,2,[{
    op:'geometry_update',geometryId:profile.id,patch:{sketch:newSketch}
  }]);
  assert.equal(edited.document.geometry.find(item=>item.id===extrusion.id)?.id,extrusion.id);
  const resolved=materializeSharedObjects(edited.document);
  const expected=evaluateGeometry({...edited.document.metadata,objects:resolved});
  assert.deepEqual(expected.find(item=>item.id===extrusion.id)?.sketch,newSketch);
  assert.deepEqual(expected.find(item=>item.id===cloneId)?.sketch,newSketch);
  const after=service.nativeMesh(base.id);
  assert.equal(after.quality.valid,true);
  assert.notDeepEqual(
    after.mesh.parts.find(part=>part.id===cloneId)?.positions,
    before.mesh.parts.find(part=>part.id===cloneId)?.positions);
  assert.equal(service.repo.get(base.id).revision,2,'native v2 must not rewrite v1');
  assert.equal(branch.document.features.sources.length+1,
    edited.document.features.sources.length);
}));

test('Loft, Path and Sweep instances retain source links without duplicating profiles',()=>fixture(service=>{
  const project=service.create('linked loft and sweep');
  const lower=createObject('profile','Lower profile');
  const upper=createObject('profile','Upper profile');
  const path=createObject('spline','Spline path');
  const loft=createObject('loft','Linked loft');
  loft.loftRefs=[
    {profileId:lower.id,height:0},{profileId:upper.id,height:60}
  ];
  const sweep=createObject('sweep','Linked sweep');
  sweep.profileRef=lower.id;sweep.pathRef=path.id;
  service.commit(project.id,1,'test',{commands:[
    {op:'add',object:lower},{op:'add',object:upper},{op:'add',object:path},
    {op:'add',object:loft},{op:'add',object:sweep}
  ]});
  const branch=service.nativeCreate(project.id);
  const loftCopy=crypto.randomUUID(),sweepCopy=crypto.randomUUID();
  const updated=service.nativeCommit(project.id,1,[
    {op:'instantiate',sourceId:loft.id,id:loftCopy,position:[170,20,0]},
    {op:'instantiate',sourceId:sweep.id,id:sweepCopy,position:[-170,20,0]}
  ]);
  assert.equal(updated.document.geometry.length,branch.document.geometry.length);
  assert.equal(updated.document.scene.length,branch.document.scene.length+2);
  assert.deepEqual(updated.document.features.sources
    .filter(edge=>edge.targetId===loftCopy)
    .map(edge=>edge.sourceId),[lower.id,upper.id]);
  assert.deepEqual(updated.document.features.sources
    .filter(edge=>edge.targetId===sweepCopy)
    .map(edge=>edge.sourceId),[lower.id,path.id]);
  assert.equal(service.nativeFeatureGraph(project.id).edges
    .filter(edge=>edge.to===loftCopy).length,2);
  const mesh=service.nativeMesh(project.id);
  assert.equal(mesh.quality.valid,true);
  assert.ok(mesh.mesh.parts.some(part=>part.id===loftCopy));
  assert.ok(mesh.mesh.parts.some(part=>part.id===sweepCopy));
  const original=service.repo.get(project.id);
  assert.equal(original.revision,2);
  assert.equal(original.objects.length,6);
}));

test('Boolean target instances share geometry but clone and translate independent cutter nodes and feature IDs',()=>fixture(service=>{
  const project=service.create('CSG instancing');
  const target=project.objects[0];
  const cutter=createObject('cylinder','Cutting cylinder');
  cutter.position=[4,20,0];
  cutter.params.radius=7;cutter.params.height=60;
  const featureId=crypto.randomUUID();
  service.commit(project.id,1,'test',{commands:[
    {op:'add',object:cutter},
    {op:'add_boolean',targetId:target.id,toolId:cutter.id,
      featureId,operation:'subtract'}
  ]});
  const branch=service.nativeCreate(project.id);
  const cloneId=crypto.randomUUID();
  const cloned=service.nativeCommit(project.id,1,[{
    op:'instantiate',sourceId:target.id,id:cloneId,
    name:'Independent CSG copy',position:[120,20,0],color:'#aabbcc'
  }]);
  assert.equal(cloned.document.geometry.length,2,
    'both target and Boolean tool reuse their geometry definitions');
  assert.equal(cloned.document.scene.length,4);
  const steps=cloned.document.features.booleans;
  assert.equal(steps.length,2);
  assert.equal(steps[0].id,featureId);
  assert.notEqual(steps[1].id,featureId);
  assert.equal(steps[1].targetId,cloneId);
  assert.equal(steps[1].operation,'subtract');
  assert.equal(steps[1].index,0);
  const clonedCutter=cloned.document.scene.find(node=>node.id===steps[1].toolId)!;
  assert.equal(clonedCutter.geometryId,cutter.id);
  assert.deepEqual(clonedCutter.position,[124,20,0]);
  assert.notEqual(clonedCutter.id,cutter.id);
  assert.deepEqual(cloned.document.scene.find(node=>node.id===cutter.id)?.position,[4,20,0]);
  const before=service.nativeMesh(project.id);
  assert.equal(before.quality.valid,true);
  assert.equal(before.mesh.parts.length,2);
  const moved=service.nativeCommit(project.id,2,[{
    op:'scene_update',id:cloneId,patch:{position:[210,20,0]}
  }]);
  assert.deepEqual(moved.document.scene.find(node=>node.id===steps[1].toolId)?.position,
    [214,20,0]);
  assert.deepEqual(moved.document.scene.find(node=>node.id===cutter.id)?.position,
    [4,20,0]);
  const after=service.nativeMesh(project.id);
  assert.equal(after.quality.valid,true);
  assert.deepEqual(
    after.mesh.parts.find(part=>part.id===target.id)?.positions,
    before.mesh.parts.find(part=>part.id===target.id)?.positions);
  assert.notDeepEqual(
    after.mesh.parts.find(part=>part.id===cloneId)?.positions,
    before.mesh.parts.find(part=>part.id===cloneId)?.positions);
  const graph=service.nativeFeatureGraph(project.id);
  assert.equal(graph.edges.filter(edge=>edge.role==='boolean').length,2);
  const cutterImpact=service.nativeGeometryImpact(project.id,cutter.id);
  assert.deepEqual(cutterImpact.directInstances,[cutter.id,clonedCutter.id]);
  assert.deepEqual(new Set(cutterImpact.affected),
    new Set([cutter.id,clonedCutter.id,target.id,cloneId]));
  assert.equal(cutterImpact.affectedSteps.length,2);
  assert.throws(()=>service.nativeGeometryImpact(project.id,crypto.randomUUID()),
    /几何定义不存在/);
  const hierarchy=service.nativeSceneHierarchy(project.id);
  assert.equal(hierarchy.nodes.find(node=>node.id===clonedCutter.id)?.parentKey,
    'object:'+cloneId);
  assert.equal(service.nativeRenderPlan(project.id).mode,'legacy');
  assert.equal(service.nativeExport(project.id,'glb').buffer.toString('ascii',0,4),'glTF');
}));

test('Boolean steps retain disabled state and order, and cloning a cutter directly is refused',()=>fixture(service=>{
  const project=service.create('feature order');
  const target=project.objects[0];
  const cutterA=createObject('cylinder','A');
  cutterA.position=[0,20,0];
  cutterA.params.radius=5;cutterA.params.height=60;
  const cutterB=createObject('sphere','B');
  cutterB.position=[16,20,0];
  cutterB.params.radius=6;
  const aId=crypto.randomUUID(),bId=crypto.randomUUID();
  service.commit(project.id,1,'test',{commands:[
    {op:'add',object:cutterA},{op:'add',object:cutterB},
    {op:'add_boolean',targetId:target.id,toolId:cutterA.id,
      featureId:aId,operation:'subtract'},
    {op:'add_boolean',targetId:target.id,toolId:cutterB.id,
      featureId:bId,operation:'subtract'},
    {op:'set_boolean_enabled',targetId:target.id,featureId:bId,enabled:false}
  ]});
  const branch=service.nativeCreate(project.id);
  const newId=crypto.randomUUID();
  const created=service.nativeCommit(project.id,1,[{
    op:'instantiate',sourceId:target.id,id:newId,position:[160,20,0]
  }]);
  const cloned=created.document.features.booleans.filter(step=>step.targetId===newId);
  assert.deepEqual(cloned.map(step=>step.index),[0,1]);
  assert.deepEqual(cloned.map(step=>step.enabled),[undefined,false]);
  assert.deepEqual(cloned.map(step=>step.operation),['subtract','subtract']);
  assert.equal(new Set([...created.document.features.booleans.map(step=>step.id)]).size,4);
  assert.equal(created.document.geometry.length,branch.document.geometry.length);
  assert.throws(()=>applyInstanceCommands(created,[{
    op:'instantiate',sourceId:cloned[0].toolId,id:crypto.randomUUID()
  }]),/布尔工具由目标实例管理/);
  assert.throws(()=>applyInstanceCommands(created,[{
    op:'instantiate',sourceId:target.id,id:crypto.randomUUID(),rotation:[0,30,0]
  }]),/暂不支持改变旋转或缩放/);
  assert.throws(()=>applyInstanceCommands(created,[{
    op:'scene_update',id:newId,patch:{scale:[1.2,1,1]}
  }]),/暂不支持改变旋转或缩放/);
  assert.equal(service.nativeRead(project.id).document.metadata.revision,2);
  const restored=service.nativeRestore(project.id,2,1);
  assert.equal(restored.document.metadata.revision,3);
  assert.equal(restored.document.features.booleans.length,2);
  assert.equal(restored.document.scene.length,3);
  assert.equal(service.repo.get(project.id).revision,2);
}));

test('Boolean tool with linked Profile is copied as an independent tool instance with a live source',()=>{
  const project=newProject('profile linked boolean tool');
  const target=project.objects[0];
  const profile=createObject('profile','Shared tool profile');
  const tool=createObject('extrusion','Extrusion cutter');
  tool.profileRef=profile.id;
  tool.position=[6,20,0];
  tool.params.height=65;
  target.modifiers=[{
    id:crypto.randomUUID(),toolId:tool.id,operation:'subtract',enabled:false
  }];
  project.objects.push(profile,tool);
  const document=nativeBranchFromProject(project);
  const copyId=crypto.randomUUID();
  const cloned=applyInstanceCommands(document,[{
    op:'instantiate',sourceId:target.id,id:copyId,position:[140,20,0]
  }]);
  assert.equal(cloned.document.geometry.length,3);
  assert.equal(cloned.document.scene.length,5);
  const copiedStep=cloned.document.features.booleans.find(item=>item.targetId===copyId)!;
  assert.equal(copiedStep.enabled,false);
  const cutter=cloned.document.scene.find(node=>node.id===copiedStep.toolId)!;
  assert.equal(cutter.geometryId,tool.id);
  assert.deepEqual(cutter.position,[146,20,0]);
  assert.ok(cloned.document.features.sources.some(link=>
    link.sourceId===profile.id&&link.targetId===cutter.id&&link.type==='profile'));
  const ephemeral=materializeSharedObjects(cloned.document);
  assert.equal(ephemeral.find(item=>item.id===cutter.id)?.profileRef,profile.id);
  assert.equal(ephemeral.find(item=>item.id===copyId)?.modifiers?.[0].toolId,cutter.id);
  assert.equal(project.objects.length,3);
  assert.equal(document.document.scene.length,3);
});
