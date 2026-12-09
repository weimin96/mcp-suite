import {test} from 'node:test';
import assert from 'node:assert/strict';
import {
  createObject,primitiveKinds,type ModelDocument,type ModelObject,type Project
} from '@modra/shared';
import {normalizeProject,materializeObjects,restoreLegacyProject} from './model-document.js';
import {newProject,verifyProject} from './domain.js';
import {evaluateDocument,evaluateGeometry} from './geometry-dependencies.js';
import {buildFeatureGraph,buildFeatureGraphFromDocument} from './feature-graph.js';
import {meshFor} from './kernel.js';

function fullProject(){
  const root=newProject('归一化完整类型');
  const objects=primitiveKinds.map(kind=>createObject(kind,kind));
  const byKind=new Map(objects.map(object=>[object.kind,object]));
  const profile=byKind.get('profile')!;
  // Revolve requires a positive-radius reference profile.
  profile.sketch=[[2,-12],[12,-12],[12,12],[2,12]];
  const extrusion=byKind.get('extrusion')!;
  extrusion.profileRef=profile.id;
  const revolve=byKind.get('revolve')!;
  revolve.profileRef=profile.id;
  const sweep=byKind.get('sweep')!;
  sweep.profileRef=profile.id;
  sweep.pathRef=byKind.get('spline')!.id;
  const loft=byKind.get('loft')!;
  const otherProfile=createObject('profile','second profile');
  otherProfile.sketch=[[1,-9],[11,-9],[11,9],[1,9]];
  loft.loftRefs=[{profileId:profile.id,height:-12},
    {profileId:otherProfile.id,height:15}];
  const target=byKind.get('box')!;
  const tool=byKind.get('cylinder')!;
  target.modifiers=[{id:crypto.randomUUID(),toolId:tool.id,operation:'subtract',enabled:false}];
  // This empty field was accepted by v1 and must remain present in a roundtrip.
  target.sketchHoles=[];
  const sphere=byKind.get('sphere')!;
  sphere.modifiers=[];
  const surface2=createObject('nurbsSurface','second surface');
  const shell={id:crypto.randomUUID(),name:'double surface shell',
    objectIds:[byKind.get('nurbsSurface')!.id,surface2.id],tolerance:0.001};
  const project:Project={...root,objects:[...objects,otherProfile,surface2],
    groups:[{id:crypto.randomUUID(),name:'two solids',
      objectIds:[sphere.id,byKind.get('cone')!.id]}],
    brepShells:[shell]};
  return {project,target,tool,profile,sweep,loft,sphere,shell};
}

test('all geometry kinds roundtrip without losing legacy snapshots, IDs or custom fields',()=>{
  const {project,target,sphere,shell}=fullProject();
  verifyProject(project);
  const json=JSON.stringify(project);
  const document=normalizeProject(project);
  assert.equal(document.schemaVersion,2);
  assert.equal(document.geometry.length,primitiveKinds.length+2);
  assert.equal(document.scene.length,document.geometry.length);
  assert.deepEqual(document.features.booleans.map(item=>item.id),[
    target.modifiers![0].id
  ]);
  assert.equal(document.features.booleans[0].enabled,false);
  assert.ok(document.features.modifierListOwners.includes(sphere.id),
    'legacy empty feature lists have meaningful exact roundtrip presence');
  assert.ok(document.geometry.find(item=>item.id===target.id)?.compatibility);
  assert.deepEqual(document.shells?.[0],shell);
  assert.deepEqual(restoreLegacyProject(document),project);
  assert.equal(JSON.stringify(project),json,'projection must not mutate input');
  const reused=restoreLegacyProject(document);
  reused.objects[0].params.width+=17;
  assert.notEqual(reused.objects[0].params.width,project.objects[0].params.width,
    'roundtrip must not alias caller-owned geometry');
});

test('scene styling and transforms never alter underlying geometric definitions',()=>{
  const {project,target}=fullProject();
  const document=normalizeProject(project);
  const before=structuredClone(document.geometry);
  const node=document.scene.find(scene=>scene.id===target.id)!;
  node.name='New scene label';
  node.position=[9,8,7];
  node.color='#ffaabb';
  node.visible=false;
  assert.deepEqual(document.geometry,before);
  const restored=restoreLegacyProject(document);
  const object=restored.objects.find(item=>item.id===target.id)!;
  assert.equal(object.name,'New scene label');
  assert.deepEqual(object.position,[9,8,7]);
  assert.equal(object.color,'#ffaabb');
  assert.equal(object.visible,false);
  assert.deepEqual(object.params,target.params);
  assert.equal(project.objects.find(item=>item.id===target.id)?.name,'box');
});

test('source features resolve local geometry without inheriting source transforms',()=>{
  const {project,profile,sweep,loft}=fullProject();
  const document=normalizeProject(project);
  document.scene.find(node=>node.id===profile.id)!.position=[57,33,80];
  const materialized=materializeObjects(document);
  assert.equal(materialized.find(o=>o.id===sweep.id)?.pathRef,
    project.objects.find(o=>o.id===sweep.id)?.pathRef);
  const evaluated=evaluateDocument(document);
  const linked=evaluated.find(object=>object.id===sweep.id)!;
  assert.deepEqual(linked.sketch,profile.sketch);
  assert.deepEqual(linked.position,sweep.position);
  assert.equal(linked.pathMode,'spline');
  assert.deepEqual(evaluated.find(object=>object.id===loft.id)?.sections?.map(s=>s.height),[-12,15]);
  assert.deepEqual(evaluateGeometry(project),
    evaluateDocument(normalizeProject(project)));
  assert.deepEqual(buildFeatureGraph(project),
    buildFeatureGraphFromDocument(normalizeProject(project)));
});

test('normalized feature edits preserve ordered Boolean operations and original API shape',()=>{
  const {project,target,tool}=fullProject();
  const document=normalizeProject(project);
  const secondTool=createObject('sphere','additional tool');
  document.geometry.push(normalizeProject({...project,objects:[secondTool]}).geometry[0]);
  document.scene.push(normalizeProject({...project,objects:[secondTool]}).scene[0]);
  document.features.booleans.push({
    type:'boolean',id:crypto.randomUUID(),targetId:target.id,toolId:secondTool.id,
    operation:'union',index:1,enabled:true
  });
  const first=document.features.booleans[0];
  first.index=1;
  document.features.booleans[1].index=0;
  const restored=restoreLegacyProject(document);
  const features=restored.objects.find(o=>o.id===target.id)!.modifiers!;
  assert.equal(features.length,2);
  assert.deepEqual(features.map(f=>f.operation),['union','subtract']);
  assert.equal(features[1].enabled,false);
  assert.equal(features[1].toolId,tool.id);
  assert.deepEqual(project.objects.find(o=>o.id===target.id)?.modifiers?.length,1);
});

test('invalid normalized documents fail closed instead of silently losing data',()=>{
  const {project,target}=fullProject();
  const source=normalizeProject(project);
  const copy=():ModelDocument=>structuredClone(source);
  const duplicate=copy();
  duplicate.scene.push({...duplicate.scene[0]});
  assert.throws(()=>restoreLegacyProject(duplicate),/数量不一致|场景节点 ID 重复/);
  const mismatched=copy();
  mismatched.geometry.find(g=>g.id===target.id)!.type='nurbs_curve';
  assert.throws(()=>restoreLegacyProject(mismatched),/几何类型与定义不一致/);
  const missing=copy();
  missing.geometry.pop();
  assert.throws(()=>restoreLegacyProject(missing),/数量不一致/);
  const broken=copy();
  broken.features.booleans[0].toolId=crypto.randomUUID();
  assert.throws(()=>restoreLegacyProject(broken),/布尔工具对象不存在/);
  const inconsistent=copy();
  inconsistent.features.booleans[0].index=3;
  assert.throws(()=>restoreLegacyProject(inconsistent),/顺序必须从零/);
});

test('normalized and original projects generate identical Rust meshes',()=>{
  const project=newProject('kernel compatibility');
  const extrude=createObject('extrusion');
  const profile=createObject('profile');
  extrude.profileRef=profile.id;
  extrude.position=[20,20,0];
  project.objects.push(profile,extrude);
  const restored=restoreLegacyProject(normalizeProject(project));
  assert.deepEqual(meshFor(restored),meshFor(project));
});
