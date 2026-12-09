import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createObject,type Project} from '@modra/shared';
import {newProject,verifyProject} from './domain.js';
import {buildFeatureGraph,affectedFeatures,planFeatureRebuild} from './feature-graph.js';
import {evaluateGeometry} from './geometry-dependencies.js';

function sample(){
  const profile=createObject('profile','base profile');
  // Revolve references require a nonnegative radial coordinate.
  profile.sketch=[[1,-10],[10,-10],[10,10],[1,10]];
  const path=createObject('spline','guide path');
  const extrusion=createObject('extrusion','linked extrusion');
  extrusion.profileRef=profile.id;
  const revolve=createObject('revolve','linked revolve');
  revolve.profileRef=profile.id;
  const sweep=createObject('sweep','linked sweep');
  sweep.profileRef=profile.id;sweep.pathRef=path.id;
  const cutter=createObject('cylinder','cutter');
  const target=createObject('box','target');
  const featureId=crypto.randomUUID();
  target.modifiers=[{id:featureId,toolId:cutter.id,operation:'subtract'}];
  const unused=createObject('sphere','unrelated');
  const faceA=createObject('nurbsSurface','face A');
  const faceB=createObject('nurbsSurface','face B');
  const shell={id:crypto.randomUUID(),name:'shell',
    objectIds:[faceA.id,faceB.id],tolerance:0.001};
  const base=newProject('graph QA');
  const project={...base,objects:[
    target,extrusion,revolve,sweep,unused,cutter,profile,path,faceA,faceB
  ],brepShells:[shell]} as Project;
  return {project,profile,path,extrusion,revolve,sweep,cutter,target,
    featureId,unused,faceA,faceB,shell};
}

test('Feature Graph retains stable Boolean IDs and produces topological rebuild order',()=>{
  const s=sample(),graph=buildFeatureGraph(s.project);
  assert.equal(graph.nodes.length,11);
  assert.equal(graph.edges.length,7);
  assert.equal(graph.steps.length,1);
  assert.deepEqual(graph.steps[0],{
    id:s.featureId,type:'boolean',operation:'subtract',
    targetId:s.target.id,toolId:s.cutter.id,index:0,enabled:true
  });
  const positions=new Map(graph.order.map((id,index)=>[id,index]));
  for(const edge of graph.edges){
    assert.ok(positions.get(edge.from)!<positions.get(edge.to)!,
      edge.role+' source must be evaluated before its consumer');
  }
  assert.deepEqual(graph.edges.filter(edge=>edge.role==='loft'),[]);
  assert.equal(graph.nodes.find(node=>node.id===s.cutter.id)?.role,'boolean_tool');
  assert.equal(graph.nodes.find(node=>node.id===s.shell.id)?.entity,'shell');
  assert.deepEqual(buildFeatureGraph(s.project),graph,'derivation must be stable');
});

test('transitive rebuild analysis isolates unrelated geometry and tracks shell invalidation',()=>{
  const s=sample(),graph=buildFeatureGraph(s.project);
  const profileImpact=affectedFeatures(graph,[s.profile.id]);
  assert.deepEqual(new Set(profileImpact.affected),
    new Set([s.profile.id,s.extrusion.id,s.revolve.id,s.sweep.id]));
  assert.deepEqual(profileImpact.affectedSteps,[]);
  assert.ok(profileImpact.unaffected.includes(s.unused.id));
  const booleanImpact=affectedFeatures(graph,[s.cutter.id]);
  assert.deepEqual(booleanImpact.affected,[s.cutter.id,s.target.id]);
  assert.deepEqual(booleanImpact.affectedSteps,[s.featureId]);
  const surfaceImpact=affectedFeatures(graph,[s.faceA.id]);
  assert.deepEqual(surfaceImpact.affected,[s.faceA.id]);
  assert.deepEqual(surfaceImpact.affectedShells,[s.shell.id]);
  assert.throws(()=>affectedFeatures(graph,[crypto.randomUUID()]),/不存在/);
});

test('graph projection preserves linked source values and legacy project layout',()=>{
  const s=sample();
  const serialized=JSON.stringify(s.project);
  verifyProject(s.project);
  const evaluated=evaluateGeometry(s.project);
  const extrusion=evaluated.find(object=>object.id===s.extrusion.id)!;
  const sweep=evaluated.find(object=>object.id===s.sweep.id)!;
  assert.deepEqual(extrusion.sketch,s.profile.sketch);
  assert.deepEqual(sweep.path,s.path.path);
  assert.equal(sweep.pathMode,'spline');
  assert.equal(JSON.stringify(s.project),serialized,
    'graph and evaluation must never mutate the saved document');
});

test('graph detects invalid reference kinds, missing sources, and explicit cycles',()=>{
  const s=sample();
  const missing=structuredClone(s.project);
  missing.objects.find(o=>o.id===s.sweep.id)!.profileRef=crypto.randomUUID();
  assert.throws(()=>buildFeatureGraph(missing),/几何引用不存在/);
  const wrong=structuredClone(s.project);
  wrong.objects.find(o=>o.id===s.sweep.id)!.profileRef=s.path.id;
  assert.throws(()=>buildFeatureGraph(wrong),/错误的几何源类型/);
  const cycle=structuredClone(s.project);
  cycle.objects.find(o=>o.id===s.target.id)!.modifiers?.push({
    id:crypto.randomUUID(),toolId:s.unused.id,operation:'union'
  });
  cycle.objects.find(o=>o.id===s.unused.id)!.modifiers=[{
    id:crypto.randomUUID(),toolId:s.target.id,operation:'subtract'
  }];
  assert.throws(()=>buildFeatureGraph(cycle),
    /几何依赖存在循环引用：.*target.*unrelated.*target/);
  assert.throws(()=>evaluateGeometry(cycle),/循环引用/);
});

test('isolated mesh jobs do not need unrelated persisted B-rep shell members',()=>{
  const s=sample();
  const isolated={...s.project,objects:[s.faceA]};
  assert.throws(()=>buildFeatureGraph(isolated),/几何引用不存在/);
  assert.deepEqual(buildFeatureGraph(isolated,'geometry').order,[s.faceA.id]);
  assert.equal(evaluateGeometry(isolated).length,1);
  // Full-project validation still checks the original shell membership.
  const broken=structuredClone(s.project);
  broken.brepShells![0].objectIds=[s.faceA.id,crypto.randomUUID()];
  assert.throws(()=>buildFeatureGraph(broken),/几何引用不存在/);
});

test('version-to-version impact identifies changed source and downstream features',()=>{
  const s=sample();
  const next=structuredClone(s.project);
  next.revision++;
  const source=next.objects.find(o=>o.id===s.profile.id)!;
  source.sketch=source.sketch!.map(([x,y])=>[x+1,y]);
  const result=planFeatureRebuild(s.project,next);
  assert.deepEqual(result.changed,[s.profile.id]);
  assert.deepEqual(new Set(result.affected),new Set([
    s.profile.id,s.extrusion.id,s.revolve.id,s.sweep.id
  ]));
  assert.ok(result.unaffected.includes(s.unused.id));
  assert.deepEqual(result.affectedShells,[]);
  const changeShell=structuredClone(next);
  changeShell.brepShells![0].tolerance=0.01;
  assert.deepEqual(planFeatureRebuild(next,changeShell).affectedShells,[s.shell.id]);
  const removedShell=structuredClone(next);
  removedShell.brepShells=[];
  assert.deepEqual(planFeatureRebuild(next,removedShell).affectedShells,[s.shell.id],
    'deleting a shell must remain visible in the rebuild impact');
  assert.throws(()=>planFeatureRebuild(s.project,{
    ...s.project,id:crypto.randomUUID()
  }),/不同项目/);
});
