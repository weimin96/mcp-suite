import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createObject,type BrepShell,type ModelObject,type Vec2,type Vec3} from '@modra/shared';
import {ModraService} from './service.js';
import {ProjectRepository} from './repository.js';

function useService(fn:(service:ModraService)=>void){
  const path=mkdtempSync(join(tmpdir(),'modra-shell-'));
  try{fn(new ModraService(new ProjectRepository(path)));}
  finally{rmSync(path,{recursive:true,force:true});}
}
/** Adjacent bilinear patches share x=10 (one UV edge from each face).
 * Reversed V flips both seam direction and surface normal.
 */
function patch(x:number,reverseV=false):ModelObject{
  const object=createObject('nurbsSurface');
  object.name='face x='+x;
  object.position=[0,0,0];
  object.nurbsSurface={
    degreeU:1,degreeV:1,
    knotsU:[0,0,1,1],knotsV:[0,0,1,1],
    controls:[0,1].map(u=>[0,1].map(v=>({
      point:[x+10*u,0,10*(reverseV?1-v:v)] as Vec3,weight:1
    })))
  };
  object.params.segments=10;
  return object;
}
function shell(...objects:ModelObject[]):BrepShell{
  return {id:crypto.randomUUID(),name:'拼接壳体',
    objectIds:objects.map(o=>o.id),tolerance:0.001};
}

/** Two adjacent ruled NURBS faces meet along a genuinely curved edge. A is
 * bounded by one full quadratic segment; B explicitly splits that seam at
 * its midpoint, using raw knot parameters rather than normalized UV.
 */
function curvedSeam(domain:[number,number]=[0,1],incompatible=false){
  const [u0,u1]=domain;
  const a=createObject('nurbsSurface'),b=createObject('nurbsSurface');
  a.position=[0,0,0];b.position=[0,0,0];
  const points=(side:'positive'|'negative',degree:number)=>{
    const zs=degree===2?[0,2,0]:[0,4,-4/3,0];
    const xs=zs.map((_,i)=>10*i/(zs.length-1));
    const ys=side==='positive'?[0,5]:[-5,0];
    return xs.map((x,i)=>ys.map(y=>({point:[x,y,zs[i]] as Vec3,weight:1})));
  };
  a.nurbsSurface={degreeU:2,degreeV:1,
    knotsU:[u0,u0,u0,u1,u1,u1],knotsV:[0,0,1,1],
    controls:points('positive',2)};
  b.nurbsSurface={degreeU:incompatible?3:2,degreeV:1,
    knotsU:incompatible?[u0,u0,u0,u0,u1,u1,u1,u1]:[u0,u0,u0,u1,u1,u1],
    knotsV:[0,0,1,1],controls:points('negative',incompatible?3:2),
    trimLoops:[{id:crypto.randomUUID(),role:'outer',vertices:[
      [u0,0],[u1,0],[u1,1],[(u0+u1)/2,1],[u0,1]
    ].map(uv=>({id:crypto.randomUUID(),uv:uv as Vec2}))}]};
  a.params.segments=b.params.segments=12;
  return {a,b};
}

test('curved NURBS T junction projects onto a raw knot-space edge and recomputes G1',()=>{
  useService(s=>{
    let p=s.create('curved T junction');
    const {a,b}=curvedSeam([10,20]);const group=shell(a,b);
    p=s.commit(p.id,1,'test',{commands:[
      {op:'add',object:a},{op:'add',object:b},{op:'shell_create',shell:group}
    ]});
    const report=s.brepShell(p.id,group.id);
    assert.equal(report.sourceEdgeCount,9);
    assert.equal(report.virtualCuts,1);
    assert.equal(report.edgeCount,10);
    assert.equal(report.g0Pairs,2);
    assert.equal(report.g1Pairs,2,'new child normals are evaluated, not null placeholders');
    assert.equal(report.boundaryEdges.length,6);
    assert.equal(report.connectedComponents,1);
    assert.equal(report.pairs.every(pair=>pair.direction==='opposite'),true);
    assert.equal(report.pairs.every(pair=>pair.angleDeg!==null&&pair.angleDeg!<1),true);
    const graph=s.brepShellTopology(p.id,group.id);
    assert.equal(graph.edges.length,8);
    assert.equal(graph.halfEdges.length,10);
    assert.equal(graph.vertices.length,7);
    assert.equal(graph.metrics.closed,false);
    const virtual=graph.halfEdges.filter(edge=>edge.sourceEdgeId!==JSON.parse(edge.id)[1]);
    assert.equal(virtual.length,2);
    const knots=virtual.map(edge=>[edge.uvStart[0],edge.uvEnd[0]]);
    assert.ok(Math.abs(knots[0][0]-10)<1e-9&&Math.abs(knots[0][1]-15)<1e-6&&
      Math.abs(knots[1][0]-15)<1e-6&&Math.abs(knots[1][1]-20)<1e-9,
    'the topology exposes numerically inverted raw knot-space child endpoints');
    assert.deepEqual(s.brepShell(p.id,group.id),report);
    assert.equal(s.get(p.id).objects.find(o=>o.id===a.id)?.nurbsSurface?.trimLoops?.length??0,0);
  });
});

test('world-space rotation and nonuniform scale preserve curved projection and G1',()=>{
  useService(s=>{
    let p=s.create('curved T with world transform');
    const {a,b}=curvedSeam([10,20]);const group=shell(a,b);
    for(const object of [a,b]){
      object.position=[12,-4,9];object.rotation=[15,25,10];
      object.scale=[1.5,0.8,2];
    }
    p=s.commit(p.id,1,'test',{commands:[
      {op:'add',object:a},{op:'add',object:b},{op:'shell_create',shell:group}
    ]});
    const report=s.brepShell(p.id,group.id);
    assert.equal(report.virtualCuts,1);
    assert.equal(report.g0Pairs,2);
    assert.equal(report.g1Pairs,2);
    assert.ok(report.maxGap<=group.tolerance);
    assert.equal(report.orientationIssues.length,0);
  });
});

test('curve endpoint coincidence at a T junction cannot conceal different interior shapes',()=>{
  useService(s=>{
    let p=s.create('mismatched curved seam');
    const {a,b}=curvedSeam([0,1],true);const group=shell(a,b);
    p=s.commit(p.id,1,'test',{commands:[
      {op:'add',object:a},{op:'add',object:b},{op:'shell_create',shell:group}
    ]});
    const report=s.brepShell(p.id,group.id);
    assert.equal(report.virtualCuts,1,'the midpoint itself still projects to the source curve');
    assert.equal(report.g0Pairs,0,'different curvature must fail the nine-point G0 comparison');
    assert.equal(report.g1Pairs,0);
    assert.equal(report.topology.closed,false);
  });
});

test('two adjacent faces are joined by exactly one oppositely directed world edge',()=>{
  useService(s=>{
    let p=s.create('sew G0 G1');
    const a=patch(0),b=patch(0);b.position=[10,0,0];
    p=s.commit(p.id,p.revision,'test',{commands:[
      {op:'add',object:a},{op:'add',object:b}
    ]});
    const group=shell(a,b);
    p=s.commit(p.id,p.revision,'test',{commands:[{
      op:'shell_create',shell:group
    }]});
    assert.equal(p.brepShells?.length,1);
    const found=s.brepShell(p.id,group.id);
    assert.equal(found.faceCount,2);
    assert.equal(found.edgeCount,8);
    assert.equal(found.g0Pairs,1);
    assert.equal(found.g1Pairs,1);
    assert.equal(found.pairs[0].direction,'opposite');
    assert.equal(found.pairs[0].faceA,a.id+':face');
    assert.equal(found.pairs[0].faceB,b.id+':face');
    assert.equal(found.pairs[0].id,[found.pairs[0].edgeA,found.pairs[0].edgeB]
      .sort().join('::'));
    assert.equal(found.maxGap,0);
    assert.equal(found.boundaryEdges.length,6);
    assert.deepEqual(found.nonManifoldEdges,[]);
    assert.deepEqual(found.orientationIssues,[]);
    assert.equal(found.connectedComponents,1);
    assert.equal(found.status,'open');
    assert.equal(found.closedCandidate,false);
    // Derived sewing records don't change the project's control networks.
    assert.deepEqual(s.get(p.id).objects.find(o=>o.id===a.id)?.nurbsSurface,
      a.nurbsSurface);
    assert.deepEqual(s.brepShell(p.id,group.id),found);
    assert.equal(s.repo.versions(p.id).length,3);
  });
});

test('seam invalidates on surface motion and recovers via tolerance and undo',()=>{
  useService(s=>{
    let p=s.create('live geometry');
    const a=patch(0),b=patch(0);b.position=[10,0,0];
    const group=shell(a,b);
    p=s.commit(p.id,1,'test',{commands:[
      {op:'add',object:a},{op:'add',object:b},{op:'shell_create',shell:group}
    ]});
    const stableEdgeIds=s.brepShell(p.id,group.id).pairs[0];
    p=s.commit(p.id,p.revision,'test',{commands:[{
      op:'update',id:b.id,patch:{position:[10.02,0,0]}
    }]});
    const apart=s.brepShell(p.id,group.id);
    assert.equal(apart.g0Pairs,0);
    assert.equal(apart.boundaryEdges.length,8);
    assert.equal(apart.connectedComponents,2);
    const restored=s.travel(p.id,p.revision,'undo');
    const reunited=s.brepShell(p.id,group.id);
    assert.equal(reunited.revision,restored.revision);
    assert.equal(reunited.g0Pairs,1);
    assert.equal(reunited.pairs[0].edgeA,stableEdgeIds.edgeA);
    assert.equal(reunited.pairs[0].edgeB,stableEdgeIds.edgeB);
    const moved=s.commit(p.id,restored.revision,'test',{commands:[{
      op:'update',id:b.id,patch:{position:[10.02,0,0]}
    },{op:'shell_update',id:group.id,patch:{tolerance:0.05}}]});
    const loose=s.brepShell(p.id,group.id);
    assert.equal(loose.g0Pairs,1);
    assert.ok(Math.abs(loose.maxGap-0.02)<1e-5);
    assert.equal(moved.brepShells?.[0].tolerance,0.05);
  });
});

test('same-direction match is marked invalid and not considered a closed seam',()=>{
  useService(s=>{
    let p=s.create('orientation');
    const a=patch(0),b=patch(10,true);
    const group=shell(a,b);
    p=s.commit(p.id,1,'test',{commands:[
      {op:'add',object:a},{op:'add',object:b},{op:'shell_create',shell:group}
    ]});
    const report=s.brepShell(p.id,group.id);
    assert.equal(report.g0Pairs,1);
    assert.equal(report.pairs[0].direction,'same');
    assert.equal(report.orientationIssues.length,2);
    assert.equal(report.status,'invalid');
    assert.equal(report.closedCandidate,false);
  });
});

test('three incident faces on a coincident seam are non-manifold, never paired arbitrarily',()=>{
  useService(s=>{
    let p=s.create('nonmanifold shell');
    const a=patch(0),b=patch(10),c=patch(10);
    const group=shell(a,b,c);
    p=s.commit(p.id,1,'test',{commands:[
      {op:'add',object:a},{op:'add',object:b},{op:'add',object:c},
      {op:'shell_create',shell:group}
    ]});
    const result=s.brepShell(p.id,group.id);
    assert.equal(result.nonManifoldEdges.length,3);
    assert.equal(result.status,'invalid');
    assert.equal(result.pairs.length,3,'other duplicate edges can also match, but triple seam cannot be sewn');
    assert.equal(result.closedCandidate,false);
  });
});

test('edges with same endpoints but different interior geometry do not sew',()=>{
  useService(s=>{
    let p=s.create('not just endpoint welding');
    const a=patch(0),b=patch(10);
    b.nurbsSurface={
      degreeU:1,degreeV:2,
      knotsU:[0,0,1,1],knotsV:[0,0,0,1,1,1],
      controls:[0,1].map(u=>[0,1,2].map(v=>({
        point:[10+u*10,v===1?0.8:0,v*5] as Vec3,weight:1
      })))
    };
    const group=shell(a,b);
    p=s.commit(p.id,1,'test',{commands:[
      {op:'add',object:a},{op:'add',object:b},{op:'shell_create',shell:group}
    ]});
    const result=s.brepShell(p.id,group.id);
    assert.equal(result.g0Pairs,0);
    assert.equal(result.boundaryEdges.length,8);
    assert.equal(result.connectedComponents,2);
  });
});

test('G0 seam can fail G1 at quarter points even when midpoint tangent planes match',()=>{
  useService(s=>{
    let p=s.create('seam curvature');
    const a=patch(0),b=patch(10);
    b.nurbsSurface={
      degreeU:1,degreeV:2,
      knotsU:[0,0,1,1],knotsV:[0,0,0,1,1,1],
      controls:[
        [0,1,2].map(v=>({point:[10,0,v*5] as Vec3,weight:1})),
        [0,1,2].map((v)=>({point:[20,v===1?-2:2,v*5] as Vec3,weight:1}))
      ]
    };
    const group=shell(a,b);
    p=s.commit(p.id,1,'test',{commands:[
      {op:'add',object:a},{op:'add',object:b},{op:'shell_create',shell:group}
    ]});
    const report=s.brepShell(p.id,group.id);
    assert.equal(report.g0Pairs,1);
    assert.equal(report.pairs[0].direction,'opposite');
    assert.equal(report.g1Pairs,0);
    assert.ok((report.pairs[0].angleDeg??0)>1);
    assert.equal(report.nonManifoldEdges.length,0);
  });
});

test('shell constraints, removals and history are atomic',()=>{
  useService(s=>{
    let p=s.create('shell persistence');
    const a=patch(0),b=patch(10),c=patch(20);
    p=s.commit(p.id,1,'test',{commands:[
      {op:'add',object:a},{op:'add',object:b},{op:'add',object:c}
    ]});
    const group=shell(a,b);
    for(const invalid of [
      {...group,objectIds:[a.id,a.id]},
      {...group,objectIds:[a.id,crypto.randomUUID()]},
      {...group,tolerance:2}
    ]){
      assert.throws(()=>s.commit(p.id,p.revision,'test',{commands:[{
        op:'shell_create',shell:invalid
      }]}));
      assert.equal(s.get(p.id).revision,p.revision);
    }
    p=s.commit(p.id,p.revision,'test',{commands:[{
      op:'shell_create',shell:group
    }]});
    assert.throws(()=>s.commit(p.id,p.revision,'test',{commands:[{
      op:'remove',id:a.id
    }]}),/B-rep 壳体引用/);
    const second=shell(b,c);
    assert.throws(()=>s.commit(p.id,p.revision,'test',{commands:[{
      op:'shell_create',shell:second
    }]}),/只能属于一个/);
    p=s.commit(p.id,p.revision,'test',{commands:[{
      op:'shell_remove',id:group.id
    }]});
    assert.deepEqual(p.brepShells,[]);
    assert.throws(()=>s.brepShell(p.id,group.id),/不存在/);
    p=s.travel(p.id,p.revision,'undo');
    assert.equal(p.brepShells?.[0].id,group.id);
    assert.equal(s.brepShell(p.id,group.id).faceCount,2);
  });
});
