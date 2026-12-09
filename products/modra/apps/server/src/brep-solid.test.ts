import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createObject,type BrepShell,type ModelObject,type Vec3} from '@modra/shared';
import {ModraService} from './service.js';
import {ProjectRepository} from './repository.js';

function usingService(fn:(s:ModraService)=>void){
  const folder=mkdtempSync(join(tmpdir(),'modra-solid-'));
  try{fn(new ModraService(new ProjectRepository(folder)));}
  finally{rmSync(folder,{recursive:true,force:true});}
}

/** Six planar NURBS patches on [0,10]^3 with outward mesh normals.
 * Kernel normal convention is +dV × +dU.
 */
function cube(origin:Vec3=[0,0,0]):ModelObject[]{
  const maps:((u:number,v:number)=>Vec3)[]=[
    (u,v)=>[10*u,10,10*v],
    (u,v)=>[10*v,0,10*u],
    (u,v)=>[0,10*u,10*v],
    (u,v)=>[10,10*v,10*u],
    (u,v)=>[10*u,10*v,0],
    (u,v)=>[10*v,10*u,10]
  ];
  return maps.map((evaluate,i)=>{
    const face=createObject('nurbsSurface','cube face '+i);
    face.position=[...origin];
    face.params.segments=8;
    face.nurbsSurface={
      degreeU:1,degreeV:1,knotsU:[0,0,1,1],knotsV:[0,0,1,1],
      controls:[0,1].map(u=>[0,1].map(v=>({point:evaluate(u,v),weight:1})))
    };
    return face;
  });
}
function shell(faces:ModelObject[]):BrepShell{
  return {id:crypto.randomUUID(),name:'六面 NURBS 方盒',
    objectIds:faces.map(f=>f.id),tolerance:0.001};
}
function planarFace(name:string,evaluate:(u:number,v:number)=>Vec3):ModelObject{
  const object=createObject('nurbsSurface',name);
  object.position=[0,0,0];object.params.segments=8;
  object.nurbsSurface={degreeU:1,degreeV:1,
    knotsU:[0,0,1,1],knotsV:[0,0,1,1],
    controls:[0,1].map(u=>[0,1].map(v=>({point:evaluate(u,v),weight:1})))};
  return object;
}
function trimRing(role:'outer'|'hole',points:[number,number][]){
  return {id:crypto.randomUUID(),role,
    vertices:points.map(uv=>({id:crypto.randomUUID(),uv}))};
}
const unitSquare:[number,number][]=[[0,0],[1,0],[1,1],[0,1]];

/** Closed solid with a square through-hole: top/bottom are punctured NURBS
 * faces, surrounded by four outer and four inner ruled side patches.
 */
function throughHoleShell():ModelObject[]{
  const outside=cube(),bottom=outside[4],top=outside[5];
  const hole:[number,number][]=[
    [0.3,0.3],[0.3,0.7],[0.7,0.7],[0.7,0.3]
  ];
  for(const cap of [bottom,top]){
    cap.nurbsSurface!.trimLoops=[trimRing('outer',unitSquare),trimRing('hole',hole)];
  }
  return [
    ...outside,
    planarFace('inside x3', (u,v)=>[3,3+4*v,10*u]),
    planarFace('inside x7', (u,v)=>[7,3+4*u,10*v]),
    planarFace('inside y3', (u,v)=>[3+4*u,3,10*v]),
    planarFace('inside y7', (u,v)=>[3+4*v,7,10*u])
  ];
}

/** Extrusion of a 6-vertex concave L-shaped footprint. Side patches face
 * outward and the two caps retain identical concave UV trim rings.
 */
function concavePrismShell():ModelObject[]{
  const bases=cube(),footprint:[number,number][]=[
    [0,0],[1,0],[1,0.5],[0.5,0.5],[0.5,1],[0,1]
  ];
  const caps=[bases[4],bases[5]];
  for(const face of caps)face.nurbsSurface!.trimLoops=[
    trimRing('outer',footprint)
  ];
  const sides=footprint.map((start,i)=>{
    const end=footprint[(i+1)%footprint.length];
    return planarFace('concave wall '+i,(u,v)=>[
      10*(start[0]+(end[0]-start[0])*v),
      10*(start[1]+(end[1]-start[1])*v),10*u
    ]);
  });
  return [...caps,...sides];
}
test('six NURBS faces form a canonical oriented manifold graph and positive solid candidate',()=>{
  usingService(service=>{
    let project=service.create('cube shell');
    const faces=cube(),definition=shell(faces);
    project=service.commit(project.id,project.revision,'test',{
      commands:[...faces.map(object=>({op:'add' as const,object})),
        {op:'shell_create',shell:definition}]
    });
    const topology=service.brepShellTopology(project.id,definition.id);
    const report=service.brepShell(project.id,definition.id);
    assert.equal(topology.faces.length,6);
    assert.equal(topology.loops.length,6);
    assert.equal(topology.halfEdges.length,24);
    assert.equal(topology.edges.length,12);
    assert.equal(topology.vertices.length,8);
    assert.equal(topology.metrics.eulerCharacteristic,2);
    assert.equal(topology.metrics.closed,true);
    assert.equal(topology.metrics.manifold,true);
    assert.deepEqual(topology.metrics.nonManifoldVertexIds,[]);
    assert.equal(topology.vertices.every(v=>v.manifold==='interior'),true);
    assert.equal(topology.edges.every(e=>e.status==='shared'&&e.halfEdgeIds.length===2),true);
    assert.equal(topology.halfEdges.every(e=>e.twinId!==null&&
      topology.halfEdges.find(other=>other.id===e.twinId)?.twinId===e.id),true);
    assert.equal(topology.vertices.every(v=>v.sourceVertexIds.length===3),true);
    assert.equal(report.g0Pairs,12);
    assert.equal(report.boundaryEdges.length,0);
    assert.equal(report.orientationIssues.length,0);
    assert.equal(report.topology.eulerCharacteristic,2);
    assert.equal(report.closedCandidate,true);
    assert.equal(report.validation.classification,'solid_candidate');
    assert.equal(report.validation.intersectionCheckComplete,true);
    assert.equal(report.validation.intersections,0);
    assert.equal(report.validation.meshConformal,true);
    assert.equal(report.validation.meshBoundaryEdges,0);
    assert.ok(Math.abs(report.validation.signedVolumeMm3!-1000)<0.001);
    const again=service.brepShellTopology(project.id,definition.id);
    assert.deepEqual(again,topology);
    assert.equal(service.get(project.id).revision,project.revision);
  });
});

test('annular NURBS trim wires and inner wall patches generate a sealed genus-one mesh',()=>{
  usingService(s=>{
    let p=s.create('hollow square tube');
    const faces=throughHoleShell(),group=shell(faces);
    p=s.commit(p.id,1,'test',{commands:[
      ...faces.map(object=>({op:'add' as const,object})),
      {op:'shell_create',shell:group}
    ]});
    const topology=s.brepShellTopology(p.id,group.id);
    assert.equal(topology.metrics.eulerCharacteristic,0);
    assert.equal(topology.metrics.closed,true);
    const prepared=s.brepShellMesh(p.id,group.id);
    assert.equal(prepared.stats.generation,'parametric');
    assert.equal(prepared.validation.classification,'solid_candidate');
    assert.equal(prepared.validation.meshBoundaryEdges,0);
    assert.equal(prepared.validation.meshNonManifoldEdges,0);
    assert.equal(prepared.validation.intersections,0);
    assert.ok(Math.abs(prepared.validation.signedVolumeMm3!-840)<0.01);
    assert.equal(s.get(p.id).revision,2);
    assert.equal(s.exportBrepShell(p.id,group.id,'glb').subarray(0,4).toString(),'glTF');
    assert.deepEqual(s.brepShellMesh(p.id,group.id).mesh,prepared.mesh,
      'shared-edge generation must not depend on Rust hash iteration order');
  });
});

test('concave polygon NURBS caps sew to all side faces without fallback repair',()=>{
  usingService(s=>{
    let p=s.create('L-shaped closed prism');
    const faces=concavePrismShell(),group=shell(faces);
    p=s.commit(p.id,1,'test',{commands:[
      ...faces.map(object=>({op:'add' as const,object})),
      {op:'shell_create',shell:group}
    ]});
    const report=s.brepShell(p.id,group.id);
    assert.equal(report.topology.closed,true);
    const prepared=s.brepShellMesh(p.id,group.id);
    assert.equal(prepared.stats.generation,'parametric');
    assert.ok(prepared.stats.sharedBoundarySegments>0);
    assert.equal(prepared.validation.meshBoundaryEdges,0);
    assert.equal(prepared.validation.classification,'solid_candidate');
    assert.ok(Math.abs(prepared.validation.signedVolumeMm3!-750)<0.01);
  });
});

test('interior NURBS bulge refines without changing shared flat seam vertices',()=>{
  usingService(s=>{
    let p=s.create('NURBS interior bulge');
    const faces=cube(),top=faces[5].nurbsSurface!;
    top.degreeU=2;top.degreeV=2;
    top.knotsU=[0,0,0,1,1,1];top.knotsV=[0,0,0,1,1,1];
    top.controls=Array.from({length:3},(_,u)=>
      Array.from({length:3},(_,v)=>({
        point:[5*v,5*u,10+(u===1&&v===1?0.5:0)] as Vec3,weight:1
      })));
    const group=shell(faces);group.tolerance=0.01;
    p=s.commit(p.id,1,'test',{commands:[
      ...faces.map(object=>({op:'add' as const,object})),
      {op:'shell_create',shell:group}
    ]});
    const report=s.brepShell(p.id,group.id);
    assert.equal(report.topology.closed,true);
    const result=s.brepShellMesh(p.id,group.id);
    assert.equal(result.stats.generation,'parametric');
    assert.ok(result.stats.interiorRefinementRounds>0);
    assert.ok(result.stats.maxInteriorErrorMm!<=group.tolerance);
    assert.equal(result.validation.classification,'solid_candidate');
    assert.equal(result.validation.meshBoundaryEdges,0);
    assert.ok(result.validation.signedVolumeMm3!>1000);
    const strict=s.commit(p.id,p.revision,'test',{commands:[{
      op:'shell_update',id:group.id,patch:{tolerance:0.000001}
    }]});
    assert.throws(()=>s.exportBrepShell(strict.id,group.id,'stl'),
      /预算|超过|容差/,'unachievable interior tolerances must fail closed');
  });
});

test('removing a face from the shell yields open edges and no solid volume claim',()=>{
  usingService(s=>{
    let p=s.create('cube with missing face');
    const faces=cube(),group=shell(faces);
    p=s.commit(p.id,1,'test',{commands:[
      ...faces.map(object=>({op:'add' as const,object})),
      {op:'shell_create',shell:group}
    ]});
    const changed=s.commit(p.id,p.revision,'test',{commands:[{
      op:'shell_update',id:group.id,
      patch:{objectIds:faces.slice(0,5).map(f=>f.id)}
    }]});
    const result=s.brepShell(changed.id,group.id);
    assert.equal(result.status,'open');
    assert.equal(result.topology.closed,false);
    assert.equal(result.boundaryEdges.length,4);
    assert.equal(result.validation.classification,'open_shell');
    assert.equal(result.validation.signedVolumeMm3,null);
    const reverted=s.travel(p.id,changed.revision,'undo');
    const closed=s.brepShell(reverted.id,group.id);
    assert.equal(closed.validation.classification,'solid_candidate');
  });
});

test('a perfectly overlapping double-sided sheet has closed topology but zero volume',()=>{
  usingService(s=>{
    let p=s.create('two coincident sheets');
    const a=createObject('nurbsSurface'),b=structuredClone(a);
    b.id=crypto.randomUUID();
    b.nurbsSurface!.controls=b.nurbsSurface!.controls.map(row=>[...row].reverse());
    a.params.segments=b.params.segments=8;
    const group=shell([a,b]);
    p=s.commit(p.id,1,'test',{commands:[
      {op:'add',object:a},{op:'add',object:b},{op:'shell_create',shell:group}
    ]});
    const graph=s.brepShellTopology(p.id,group.id);
    const report=s.brepShell(p.id,group.id);
    assert.equal(graph.metrics.closed,true);
    assert.equal(graph.metrics.eulerCharacteristic,2);
    assert.equal(report.validation.classification,'invalid_shell');
    assert.equal(report.closedCandidate,true);
    assert.ok((report.validation.absoluteVolumeMm3??Infinity)<1e-5);
    assert.match(report.validation.issues.join(' '),/体积/);
    assert.throws(()=>s.exportBrepShell(p.id,group.id,'stl'),/修复未通过验证/);
  });
});

test('reversing the orientation of a single cube face breaks coherent shell winding',()=>{
  usingService(s=>{
    let p=s.create('cube reversed');
    const faces=cube(),group=shell(faces);
    const reversed=faces[0].nurbsSurface!;
    reversed.controls=reversed.controls.map(row=>[...row].reverse());
    p=s.commit(p.id,1,'test',{commands:[
      ...faces.map(object=>({op:'add' as const,object})),
      {op:'shell_create',shell:group}
    ]});
    const report=s.brepShell(p.id,group.id);
    assert.equal(report.status,'invalid');
    assert.equal(report.topology.manifold,false);
    assert.equal(report.topology.closed,false);
    assert.ok(report.orientationIssues.length>0);
    assert.equal(report.validation.classification,'invalid_shell');
  });
});

test('two shells touching only at a vertex are not one manifold solid',()=>{
  usingService(s=>{
    let p=s.create('vertex pinched');
    const faces=[...cube(),...cube([10,10,10])],group=shell(faces);
    p=s.commit(p.id,1,'test',{commands:[
      ...faces.map(object=>({op:'add' as const,object})),
      {op:'shell_create',shell:group}
    ]});
    const topology=s.brepShellTopology(p.id,group.id);
    const report=s.brepShell(p.id,group.id);
    assert.equal(report.boundaryEdges.length,0);
    assert.equal(topology.metrics.vertices,15);
    assert.equal(topology.metrics.connectedComponents,2);
    assert.equal(topology.metrics.nonManifoldVertexIds.length,1);
    assert.equal(topology.metrics.closed,false);
    assert.equal(report.validation.classification,'invalid_shell');
  });
});

test('trimmed faces subtract hole loops from Euler characteristic',()=>{
  usingService(s=>{
    let p=s.create('punctured doubled sheet');
    const a=createObject('nurbsSurface');
    const b=structuredClone(a);
    b.id=crypto.randomUUID();
    b.nurbsSurface!.controls=b.nurbsSurface!.controls.map(row=>[...row].reverse());
    const createWire=(role:'outer'|'hole',uv:[number,number][])=>({
      id:crypto.randomUUID(),role,
      vertices:uv.map(point=>({id:crypto.randomUUID(),uv:point}))
    });
    const createTrims=()=>[
      createWire('outer',[[0,0],[1,0],[1,1],[0,1]]),
      createWire('hole',[[0.25,0.25],[0.25,0.75],[0.75,0.75],[0.75,0.25]])
    ];
    a.nurbsSurface!.trimLoops=createTrims();
    b.nurbsSurface!.trimLoops=createTrims();
    a.params.segments=b.params.segments=8;
    const group=shell([a,b]);
    p=s.commit(p.id,1,'test',{commands:[
      {op:'add',object:a},{op:'add',object:b},{op:'shell_create',shell:group}
    ]});
    const topology=s.brepShellTopology(p.id,group.id);
    assert.equal(topology.faces.length,2);
    assert.equal(topology.loops.length,4);
    assert.equal(topology.loops.filter(loop=>loop.role==='hole').length,2);
    assert.equal(topology.metrics.eulerCharacteristic,0);
    assert.equal(topology.metrics.closed,true);
    assert.equal(s.brepShell(p.id,group.id).validation.classification,'invalid_shell',
      'coincident annular sheets are not a non-zero volume solid');
  });
});

function splitOneCubeEdge(faces:ModelObject[],cuts:number[]=[0.5]){
  const face=faces[0];
  const vertices:[number,number][]=[
    [0,0],...cuts.map(u=>[u,0] as [number,number]),[1,0],[1,1],[0,1]
  ];
  face.nurbsSurface!.trimLoops=[{id:crypto.randomUUID(),role:'outer',
    vertices:vertices.map(uv=>({id:crypto.randomUUID(),uv}))}];
}

test('a source edge split at a T junction forms two virtual shared halfedges',()=>{
  usingService(s=>{
    let project=s.create('cube with one subdivided face boundary');
    const faces=cube();splitOneCubeEdge(faces);
    const definition=shell(faces);
    project=s.commit(project.id,project.revision,'test',{
      commands:[...faces.map(object=>({op:'add' as const,object})),
        {op:'shell_create',shell:definition}]
    });
    const report=s.brepShell(project.id,definition.id);
    const graph=s.brepShellTopology(project.id,definition.id);
    assert.equal(report.sourceEdgeCount,25);
    assert.equal(report.virtualCuts,1);
    assert.equal(report.edgeCount,26);
    assert.equal(report.g0Pairs,13);
    assert.equal(report.boundaryEdges.length,0);
    assert.equal(graph.halfEdges.length,26);
    assert.equal(graph.edges.length,13);
    assert.equal(graph.vertices.length,9);
    assert.equal(graph.metrics.eulerCharacteristic,2);
    assert.equal(graph.metrics.manifold,true);
    assert.equal(graph.metrics.closed,true);
    assert.equal(report.validation.classification,'closed_shell_candidate',
      'topological T-edge sewing is insufficient for a watertight triangle mesh');
    assert.equal(report.validation.meshConformal,false);
    assert.ok(report.validation.meshBoundaryEdges!>0);
    const prepared=s.brepShellMesh(project.id,definition.id);
    assert.equal(prepared.validation.classification,'solid_candidate');
    assert.equal(prepared.validation.meshConformal,true);
    assert.equal(prepared.validation.meshBoundaryEdges,0);
    assert.equal(prepared.stats.generation,'parametric');
    assert.equal(prepared.stats.sharedBoundarySegments,26);
    assert.ok(prepared.stats.outputTriangles>0);
    const contains=(part:(typeof prepared.mesh.parts)[number],x:number,y:number,z:number)=>{
      const positions=part.positions;
      for(let i=0;i<positions.length;i+=3){
        if(Math.abs(positions[i]-x)<1e-5&&
          Math.abs(positions[i+1]-y)<1e-5&&
          Math.abs(positions[i+2]-z)<1e-5)return true;
      }
      return false;
    };
    assert.ok(prepared.mesh.parts.filter(part=>contains(part,2.5,10,0)).length>=2,
      'the same prescribed intermediate seam point must survive on both faces');
    assert.equal(s.get(project.id).revision,project.revision);
    assert.deepEqual(s.get(project.id).objects.find(o=>o.id===faces[0].id)?.nurbsSurface,
      faces[0].nurbsSurface,'the export repair must not mutate the source trim wire');
    const glb=s.exportBrepShell(project.id,definition.id,'glb');
    assert.equal(glb.subarray(0,4).toString('utf8'),'glTF');
    const obj=s.exportBrepShell(project.id,definition.id,'obj').toString('utf8');
    assert.match(obj,/^v /m);
    const stl=s.exportBrepShell(project.id,definition.id,'stl');
    assert.ok(stl.length>84);
    assert.ok(Math.abs(report.validation.signedVolumeMm3!-1000)<0.001);
    const splitHalves=graph.halfEdges.filter(h=>h.sourceEdgeId!==
      JSON.parse(h.id)[1]);
    assert.equal(splitHalves.length,2);
    assert.equal(splitHalves.every(h=>h.twinId!==null),true);
    assert.deepEqual(s.brepShell(project.id,definition.id),report,
      'virtual split identities and the result must be repeatable');
    assert.equal(s.get(project.id).objects.find(o=>o.id===faces[4].id)!
      .nurbsSurface!.trimLoops?.length??0,0,
      'the source face and its untrimmed edge must stay unchanged');
  });
});

test('a curved edge sharing only endpoints is never virtually straightened',()=>{
  usingService(s=>{
    let project=s.create('curved edge near a T junction');
    const faces=cube();splitOneCubeEdge(faces);
    faces[4].nurbsSurface={
      degreeU:2,degreeV:1,knotsU:[0,0,0,1,1,1],knotsV:[0,0,1,1],
      controls:[0,1,2].map(u=>[0,1].map(v=>({
        point:[5*u,10*v,u===1?0.5:0] as Vec3,weight:1
      })))
    };
    const definition=shell(faces);
    project=s.commit(project.id,1,'test',{commands:[
      ...faces.map(object=>({op:'add' as const,object})),
      {op:'shell_create',shell:definition}
    ]});
    const report=s.brepShell(project.id,definition.id);
    assert.equal(report.virtualCuts,0);
    assert.ok(report.boundaryEdges.length>0);
    assert.equal(report.topology.closed,false);
    assert.notEqual(report.validation.classification,'solid_candidate');
  });
});

test('multiple source subdivisions result in a stable, oriented three-part seam',()=>{
  usingService(s=>{
    let p=s.create('cube with two T junctions');
    const faces=cube();splitOneCubeEdge(faces,[0.25,0.6]);
    const definition=shell(faces);
    p=s.commit(p.id,1,'test',{commands:[
      ...faces.map(object=>({op:'add' as const,object})),
      {op:'shell_create',shell:definition}
    ]});
    const report=s.brepShell(p.id,definition.id);
    const topology=s.brepShellTopology(p.id,definition.id);
    assert.equal(report.sourceEdgeCount,26);
    assert.equal(report.virtualCuts,2);
    assert.equal(report.edgeCount,28);
    assert.equal(report.g0Pairs,14);
    assert.equal(report.boundaryEdges.length,0);
    assert.equal(topology.vertices.length,10);
    assert.equal(topology.edges.length,14);
    assert.equal(topology.metrics.eulerCharacteristic,2);
    assert.equal(topology.metrics.closed,true);
    assert.equal(report.validation.classification,'closed_shell_candidate');
    assert.equal(report.validation.meshConformal,false);
    assert.ok(report.validation.meshBoundaryEdges!>0);
    const prepared=s.brepShellMesh(p.id,definition.id);
    assert.equal(prepared.validation.classification,'solid_candidate');
    assert.equal(prepared.validation.meshBoundaryEdges,0);
    assert.equal(prepared.stats.generation,'parametric');
    assert.ok(prepared.stats.sharedBoundarySegments>=28);
    assert.equal(topology.halfEdges.filter(h=>h.sourceEdgeId!==
      JSON.parse(h.id)[1]).length,3);
  });
});

test('shared parametric tessellation stays watertight with different source-face mesh densities',()=>{
  usingService(s=>{
    let p=s.create('mixed density T junction');
    const faces=cube();splitOneCubeEdge(faces,[0.3,0.65]);
    faces.forEach((face,i)=>{face.params.segments=i%2?6:32;});
    const group=shell(faces);
    p=s.commit(p.id,1,'test',{commands:[
      ...faces.map(object=>({op:'add' as const,object})),
      {op:'shell_create',shell:group}
    ]});
    const original=s.brepShell(p.id,group.id);
    assert.equal(original.topology.closed,true);
    assert.ok(original.validation.meshBoundaryEdges!>0);
    const result=s.brepShellMesh(p.id,group.id);
    assert.equal(result.stats.generation,'parametric');
    assert.ok(result.stats.sharedBoundarySegments>=28);
    assert.equal(result.validation.meshBoundaryEdges,0);
    assert.equal(result.validation.meshNonManifoldEdges,0);
    assert.equal(result.validation.classification,'solid_candidate');
    assert.ok(Math.abs(result.validation.signedVolumeMm3!-1000)<0.01);
  });
});

test('conformal shared-edge sampling supports non-unit UV knots and transformed faces',()=>{
  usingService(s=>{
    let p=s.create('transformed knot-space seam');
    const faces=cube();
    for(const face of faces){
      face.nurbsSurface!.knotsU=[10,10,20,20];
      face.nurbsSurface!.knotsV=[100,100,110,110];
      face.position=[14,-8,6];
      face.rotation=[0,0,25];
      face.scale=[1.25,1.25,1.25];
    }
    faces[0].nurbsSurface!.trimLoops=[{
      id:crypto.randomUUID(),role:'outer',
      vertices:([[10,100],[15,100],[20,100],[20,110],[10,110]] as [number,number][])
        .map(uv=>({id:crypto.randomUUID(),uv}))
    }];
    const group=shell(faces);
    p=s.commit(p.id,1,'test',{commands:[
      ...faces.map(object=>({op:'add' as const,object})),
      {op:'shell_create',shell:group}
    ]});
    const prepared=s.brepShellMesh(p.id,group.id);
    assert.equal(prepared.stats.generation,'parametric');
    assert.equal(prepared.validation.meshBoundaryEdges,0);
    assert.equal(prepared.validation.classification,'solid_candidate');
    assert.ok(Math.abs(prepared.validation.signedVolumeMm3!-1953.125)<0.01);
    assert.equal(s.get(p.id).revision,2);
  });
});

test('adaptive shared sampling follows a genuinely bent closed NURBS seam',()=>{
  usingService(s=>{
    let p=s.create('warped closed NURBS shell');
    const faces=cube();
    const maps:((u:number,v:number)=>Vec3)[]=[
      (u,v)=>[10*u,10,10*v],(u,v)=>[10*v,0,10*u],
      (u,v)=>[0,10*u,10*v],(u,v)=>[10,10*v,10*u],
      (u,v)=>[10*u,10*v,0],(u,v)=>[10*v,10*u,10]
    ];
    for(let i=0;i<faces.length;i++){
      const evaluate=maps[i];
      const degreeU=evaluate(0,0)[0]!==evaluate(1,0)[0]?2:1;
      const degreeV=evaluate(0,0)[0]!==evaluate(0,1)[0]?2:1;
      const knotsU=degreeU===2?[0,0,0,1,1,1]:[0,0,1,1];
      const knotsV=degreeV===2?[0,0,0,1,1,1]:[0,0,1,1];
      faces[i].nurbsSurface={degreeU,degreeV,knotsU,knotsV,
        controls:Array.from({length:degreeU+1},(_,u)=>
          Array.from({length:degreeV+1},(_,v)=>{
            const point=evaluate(u/degreeU,v/degreeV);
            return {point:[point[0],point[1],point[2]+(point[0]===5?1.2:0)] as Vec3,
              weight:1};
          }))};
      faces[i].params.segments=i%2?8:16;
    }
    splitOneCubeEdge(faces);
    const group=shell(faces);
    group.tolerance=0.01;
    p=s.commit(p.id,1,'test',{commands:[
      ...faces.map(object=>({op:'add' as const,object})),
      {op:'shell_create',shell:group}
    ]});
    const report=s.brepShell(p.id,group.id);
    assert.equal(report.topology.closed,true);
    const prepared=s.brepShellMesh(p.id,group.id);
    assert.equal(prepared.stats.generation,'parametric');
    assert.equal(prepared.validation.classification,'solid_candidate');
    assert.equal(prepared.validation.meshBoundaryEdges,0);
    assert.equal(prepared.validation.intersections,0);
    assert.ok(prepared.stats.sharedBoundarySegments>26,
      'curved seams should receive finer adaptive boundary samples than planar ones');
    assert.ok(prepared.stats.maxBoundaryChordErrorMm!<=group.tolerance/2);
    assert.ok(Math.abs(prepared.validation.signedVolumeMm3!-1000)<1);
  });
});

test('T-junction sampling must not silently close a seam with a real gap',()=>{
  usingService(s=>{
    let p=s.create('T junction physical gap');
    const faces=cube();splitOneCubeEdge(faces);
    faces[4].position=[0,0,0.015];
    const definition=shell(faces);
    p=s.commit(p.id,1,'test',{commands:[
      ...faces.map(object=>({op:'add' as const,object})),
      {op:'shell_create',shell:definition}
    ]});
    const report=s.brepShell(p.id,definition.id);
    assert.equal(report.g0Pairs<13,true);
    assert.ok(report.boundaryEdges.length>0);
    assert.equal(report.topology.closed,false);
    assert.notEqual(report.validation.classification,'solid_candidate');
    assert.throws(()=>s.exportBrepShell(p.id,definition.id,'stl'),/拓扑未封闭/);
  });
});
