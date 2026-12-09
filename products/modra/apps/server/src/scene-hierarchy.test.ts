import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createObject,type ModelCommand} from '@modra/shared';
import {applyCommands,newProject} from './domain.js';
import {editModelDocument,mutateModelDocument} from './model-document-commands.js';
import {normalizeProject,restoreLegacyProject} from './model-document.js';
import {buildSceneHierarchy} from './scene-hierarchy.js';

function setup(){
  const project=newProject('scene hierarchy');
  const target=project.objects[0];
  const cutter=createObject('cylinder','Cutter');
  const other=createObject('sphere','Other');
  const face1=createObject('nurbsSurface','Surface A');
  const face2=createObject('nurbsSurface','Surface B');
  const featureId=crypto.randomUUID();
  target.modifiers=[{id:featureId,toolId:cutter.id,operation:'subtract',enabled:false}];
  const groupId=crypto.randomUUID();
  const shellId=crypto.randomUUID();
  project.objects.push(cutter,other,face1,face2);
  project.groups=[{id:groupId,name:'Assembly',objectIds:[target.id,other.id]}];
  project.brepShells=[{id:shellId,name:'Surface Shell',
    objectIds:[face1.id,face2.id],tolerance:.001}];
  return {project,target,cutter,other,face1,face2,groupId,shellId,featureId};
}

test('scene hierarchy gives each object exactly one parent, and keeps shell members references',()=>{
  const {project,target,cutter,other,face1,face2,groupId,shellId}=setup();
  const document=normalizeProject(project);
  const graph=buildSceneHierarchy(document);
  assert.equal(graph.transformSpace,'absolute');
  assert.equal(graph.instanceMode,'unique-geometry');
  assert.equal(graph.rootKey,'project:'+project.id);
  assert.equal(graph.nodes.length,8);
  const index=new Map(graph.nodes.map(node=>[node.key,node]));
  assert.equal(index.get('object:'+target.id)?.parentKey,'group:'+groupId);
  assert.equal(index.get('object:'+other.id)?.parentKey,'group:'+groupId);
  assert.equal(index.get('object:'+cutter.id)?.parentKey,'object:'+target.id);
  assert.equal(index.get('object:'+face1.id)?.parentKey,graph.rootKey);
  assert.equal(index.get('object:'+face2.id)?.parentKey,graph.rootKey);
  assert.equal(index.get('shell:'+shellId)?.parentKey,graph.rootKey);
  assert.deepEqual(index.get('group:'+groupId)?.children,
    ['object:'+target.id,'object:'+other.id]);
  assert.deepEqual(index.get('object:'+target.id)?.children,['object:'+cutter.id]);
  assert.deepEqual(graph.links.filter(edge=>edge.role==='shell-reference')
    .map(edge=>edge.to),['object:'+face1.id,'object:'+face2.id]);
  assert.deepEqual(buildSceneHierarchy(document),graph);
  assert.deepEqual(restoreLegacyProject(document),project,
    'read-only hierarchy must not modify persisted positions or groups');
});

test('scene hierarchy identifies contradictory parents instead of dropping edges',()=>{
  const {project,cutter,other,groupId,target}=setup();
  const doubleGroup=normalizeProject(project);
  doubleGroup.groups!.push({id:crypto.randomUUID(),name:'Second group',
    objectIds:[target.id,other.id]});
  assert.throws(()=>buildSceneHierarchy(doubleGroup),/多个父节点/);
  const cutterInGroup=normalizeProject(project);
  cutterInGroup.groups![0].objectIds.push(cutter.id);
  assert.throws(()=>buildSceneHierarchy(cutterInGroup),/多个父节点/);
  const missing=normalizeProject(project);
  missing.groups![0].objectIds.push(crypto.randomUUID());
  assert.throws(()=>buildSceneHierarchy(missing),/场景层级引用的对象不存在/);
  assert.equal(buildSceneHierarchy(normalizeProject(project))
    .nodes.find(node=>node.key==='group:'+groupId)?.name,'Assembly');
});

test('all structural commands edit independent document partitions and preserve old history shape',()=>{
  const {project,target,cutter,other,groupId,shellId,face1}=setup();
  const original=normalizeProject(project);
  const before=JSON.stringify(original);
  const newId=crypto.randomUUID();
  let doc=editModelDocument(original,{op:'duplicate',id:target.id,newId});
  assert.equal(doc.scene.length,project.objects.length+2);
  const copy=restoreLegacyProject(doc).objects.find(object=>object.id===newId)!;
  assert.equal(copy.modifiers?.length,1);
  assert.notEqual(copy.modifiers![0].id,target.modifiers![0].id);
  assert.notEqual(copy.modifiers![0].toolId,cutter.id);
  assert.equal(copy.modifiers![0].enabled,false);
  assert.deepEqual(copy.position,[target.position[0]+15,target.position[1],target.position[2]]);
  assert.equal(doc.geometry.length,doc.scene.length);
  const firstGeometry=structuredClone(doc.geometry.find(def=>def.id===target.id));
  doc=editModelDocument(doc,{op:'group_move',id:groupId,offset:[0,15,0]});
  assert.deepEqual(doc.geometry.find(def=>def.id===target.id),firstGeometry);
  assert.equal(doc.scene.find(node=>node.id===target.id)!.position[1],target.position[1]+15);
  assert.equal(doc.scene.find(node=>node.id===cutter.id)!.position[1],cutter.position[1]+15);
  assert.equal(doc.scene.find(node=>node.id===other.id)!.position[1],other.position[1]+15);
  doc=editModelDocument(doc,{op:'shell_update',id:shellId,patch:{tolerance:.05}});
  assert.equal(doc.shells![0].tolerance,.05);
  doc=editModelDocument(doc,{op:'shell_remove',id:shellId});
  assert.deepEqual(doc.shells,[]);
  doc=editModelDocument(doc,{op:'remove',id:face1.id});
  assert.ok(!doc.scene.some(node=>node.id===face1.id));
  assert.ok(!doc.geometry.some(def=>def.id===face1.id));
  doc=editModelDocument(doc,{op:'group_remove',id:groupId});
  assert.deepEqual(doc.groups,[]);
  assert.equal(JSON.stringify(original),before,'editor must not mutate caller document');
  assert.equal(original.scene.length,project.objects.length);
});

test('new structural commands maintain original input order and keep source links shared',()=>{
  const project=newProject('mixed commands');
  const profile=createObject('profile','Shared profile');
  const extrude=createObject('extrusion','Consumer');
  extrude.profileRef=profile.id;
  const groupId=crypto.randomUUID();
  const newId=crypto.randomUUID();
  const commands:ModelCommand[]=[
    {op:'add' as const,object:profile},
    {op:'add' as const,object:extrude},
    {op:'duplicate' as const,id:extrude.id,newId},
    {op:'group_create' as const,id:groupId,name:'Two consumers',
      objectIds:[extrude.id,newId]},
    {op:'group_move' as const,id:groupId,offset:[10,20,30]},
    {op:'rename_project' as const,name:'Edited in v2'}
  ];
  const doc=normalizeProject(project);
  const draft=structuredClone(doc);
  for(const command of commands)mutateModelDocument(draft,command);
  const result=restoreLegacyProject(draft);
  const publicResult=applyCommands(project,commands);
  assert.deepEqual(result,publicResult);
  assert.equal(result.name,'Edited in v2');
  assert.equal(result.objects.find(o=>o.id===newId)?.profileRef,profile.id);
  assert.equal(result.objects.find(o=>o.id===newId)?.position[0],25);
  assert.equal(result.objects.find(o=>o.id===extrude.id)?.position[0],10);
  assert.equal(draft.geometry.length,4);
  assert.deepEqual(doc.geometry.length,1);
});

test('removal rejects references before touching geometry, and array copies stay independent',()=>{
  const {project,target,cutter,face1,shellId}=setup();
  const initial=normalizeProject(project);
  assert.throws(()=>editModelDocument(initial,{op:'remove',id:cutter.id}),/布尔特征引用/);
  assert.throws(()=>editModelDocument(initial,{op:'remove',id:face1.id}),/B-rep 壳体引用/);
  assert.equal(initial.geometry.length,5);
  const expanded=editModelDocument(initial,{
    op:'array',id:target.id,count:3,offset:[50,0,0]
  });
  assert.equal(expanded.geometry.length,initial.geometry.length+6);
  const cloned=restoreLegacyProject(expanded).objects.filter(o=>
    o.kind==='box'&&o.id!==target.id);
  assert.deepEqual(cloned.map(o=>o.position[0]),[50,100,150]);
  assert.equal(new Set(cloned.map(o=>o.modifiers?.[0].id)).size,3);
  assert.equal(new Set(cloned.map(o=>o.modifiers?.[0].toolId)).size,3);
  assert.equal(expanded.shells?.[0].id,shellId);
  assert.deepEqual(restoreLegacyProject(initial),project);
});
