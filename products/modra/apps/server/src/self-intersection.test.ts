import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createObject,type MeshPart,type MeshResult} from '@modra/shared';
import {detectSelfIntersections} from './self-intersection.js';
import {analyzeMesh} from './mesh-quality.js';
import {meshFor} from './kernel.js';
import {ModraService} from './service.js';
import {ProjectRepository} from './repository.js';

type Triangle=[number,number,number,number,number,number,number,number,number];
const part=(faces:Triangle[]):MeshPart=>({
  id:'test',name:'surface',color:'#112233',
  positions:faces.flat(),normals:faces.flatMap(()=>[0,0,1,0,0,1,0,0,1]),
  indices:faces.flatMap((_,index)=>[index*3,index*3+1,index*3+2])
});
const flat:Triangle=[-2,-2,0,2,-2,0,0,2,0];
const crossing:Triangle=[0,-1,-1,0,1,1,0,1,-1];
const distant:Triangle=[-2,-2,20,2,-2,20,0,2,20];
const overlapping:Triangle=[-1,-1,0,3,-1,0,1,3,0];
const edgeNeighbor:Triangle=[2,-2,0,3,0,0,0,2,0];
const quality=(faces:Triangle[],kind:'box'|'latticeTower'='box')=>{
  const object=createObject(kind,'几何交叉测试');
  const meshPart={...part(faces),id:object.id};
  return analyzeMesh({parts:[meshPart],triangles:faces.length,bounds:null} as MeshResult,[object]);
};

test('BVH finds a true 3D noncoplanar face crossing with triangle indices',()=>{
  const detected=detectSelfIntersections(part([flat,crossing]));
  assert.deepEqual(detected,{count:1,complete:true,trianglePairs:[[0,1]]});
  const report=quality([flat,crossing]);
  assert.equal(report.valid,false);
  assert.equal(report.selfIntersections,1);
  const issue=report.issues.find(issue=>issue.code==='self_intersection');
  assert.equal(issue?.severity,'error');
  assert.deepEqual(issue?.trianglePairs,[[0,1]]);
});

test('coplanar overlapping area is reported, adjacent or disjoint faces are not',()=>{
  assert.equal(detectSelfIntersections(part([flat,overlapping])).count,1);
  assert.equal(detectSelfIntersections(part([flat,distant])).count,0);
  assert.equal(detectSelfIntersections(part([flat,edgeNeighbor])).count,0);
  const sharedEdge:Triangle=[2,-2,0,0,2,0,3,3,2];
  assert.equal(detectSelfIntersections(part([flat,sharedEdge])).count,0);
});

test('self-intersecting architectural meshes are warnings while solids fail validation',()=>{
  const report=quality([flat,crossing],'latticeTower');
  assert.equal(report.valid,true);
  assert.equal(report.selfIntersections,1);
  assert.equal(report.issues.find(issue=>issue.code==='self_intersection')?.severity,'warning');
});

test('collision enumeration is capped and never presents a partial scan as complete',()=>{
  const copies=Array.from({length:42},()=>flat);
  const result=detectSelfIntersections(part(copies));
  assert.equal(result.count,256);
  assert.equal(result.complete,false);
  assert.equal(result.trianglePairs.length,8);
  const report=quality(copies);
  assert.equal(report.selfIntersectionComplete,false);
  assert.equal(report.valid,false);
  assert.equal(report.issues.find(issue=>issue.code==='self_intersection_incomplete')?.severity,'error');
  const concept=quality(copies,'latticeTower');
  assert.equal(concept.selfIntersectionComplete,false);
  assert.equal(concept.valid,true,'open assembly is allowed to retain diagnostic warnings');
  assert.equal(concept.issues.find(issue=>issue.code==='self_intersection_incomplete')?.severity,'warning');
});

test('BVH prunes a large disjoint grid without false positives',()=>{
  const faces:Triangle[]=[];
  for(let x=0;x<32;x++)for(let y=0;y<32;y++){
    const z=Math.sin(x/7)*2+Math.cos(y/7);
    const z10=Math.sin((x+1)/7)*2+Math.cos(y/7);
    const z01=Math.sin(x/7)*2+Math.cos((y+1)/7);
    const z11=Math.sin((x+1)/7)*2+Math.cos((y+1)/7);
    faces.push([x,y,z,x+1,y,z10,x+1,y+1,z11]);
    faces.push([x,y,z,x+1,y+1,z11,x,y+1,z01]);
  }
  const result=detectSelfIntersections(part(faces));
  assert.equal(result.complete,true);
  assert.equal(result.count,0);
});

test('invalid self-intersecting parametric loft fails preview and commit without advancing a revision',()=>{
  const root=mkdtempSync(join(tmpdir(),'modra-self-intersect-'));
  try{
    const service=new ModraService(new ProjectRepository(root));
    const project=service.create('自交拒绝验收');
    const loft=createObject('loft','扭曲放样');
    loft.sections=[
      {height:-10,points:[[-10,-10],[10,-10],[10,10],[-10,10]]},
      {height:10,points:[[10,-10],[10,10],[-10,10],[-10,-10]]}
    ];
    const report=analyzeMesh(meshFor({...project,objects:[loft]}),[loft]);
    assert.ok(report.selfIntersections>0);
    const commands=[{op:'add' as const,object:loft}];
    assert.throws(()=>service.preview(project.id,project.revision,commands),
      /几何质量检查失败.*相互穿透.*三角面/);
    assert.throws(()=>service.commit(project.id,project.revision,'web',{commands}),
      /几何质量检查失败.*相互穿透.*三角面/);
    assert.equal(service.get(project.id).revision,1);
    assert.equal(service.repo.versions(project.id).length,1);
  }finally{rmSync(root,{recursive:true,force:true});}
});
