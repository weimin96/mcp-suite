import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createObject,type ModelObject,type TrimLoop,type Vec2} from '@modra/shared';
import {ModraService} from './service.js';
import {ProjectRepository} from './repository.js';

const path=()=>mkdtempSync(join(tmpdir(),'modra-brep-trim-'));
const loop=(role:'outer'|'hole',uv:Vec2[]):TrimLoop=>({
  id:crypto.randomUUID(),role,
  vertices:uv.map(p=>({id:crypto.randomUUID(),uv:p}))
});
const planar=():ModelObject=>{
  const surface=createObject('nurbsSurface','带内孔 NURBS 面');
  surface.params.segments=12;
  surface.nurbsSurface={
    degreeU:1,degreeV:1,knotsU:[0,0,1,1],knotsV:[0,0,1,1],
    controls:[
      [{point:[0,0,0],weight:1},{point:[0,0,10],weight:1}],
      [{point:[10,0,0],weight:1},{point:[10,0,10],weight:1}]
    ],
    trimLoops:[
      loop('outer',[[0.1,0.1],[0.9,0.1],[0.9,0.9],[0.1,0.9]]),
      loop('hole',[[0.3,0.3],[0.3,0.7],[0.7,0.7],[0.7,0.3]])
    ]
  };
  return surface;
};
const areaXZ=(positions:number[]|Float32Array,indices:number[]|Uint32Array)=>{
  let area=0;
  for(let i=0;i<indices.length;i+=3){
    const at=(vertex:number)=>[positions[vertex*3],positions[vertex*3+2]];
    const a=at(indices[i]),b=at(indices[i+1]),c=at(indices[i+2]);
    area+=Math.abs((b[0]-a[0])*(c[1]-a[1])-(c[0]-a[0])*(b[1]-a[1]))/2;
  }
  return area;
};

test('trimmed NURBS face removes the actual hole in preview, export, and persistent geometry',()=>{
  const directory=path();
  try{
    const service=new ModraService(new ProjectRepository(directory));
    let project=service.create('UV trims');
    const surface=planar();
    const before=service.mesh(project.id);
    const preview=service.preview(project.id,1,[{op:'add',object:surface}]);
    assert.ok(preview.mesh.triangles>before.triangles);
    const part=preview.mesh.parts.find(p=>p.id===surface.id)!;
    assert.ok(part.indices.length>0);
    assert.ok(Math.abs(areaXZ(part.positions,part.indices)-48)<0.005,
      'area must match outer 8² minus hole 4², not merely hide inner triangles');
    for(let i=0;i<part.indices.length;i+=3){
      const centroid=[0,2].map(axis=>
        (part.positions[part.indices[i]*3+axis]+
          part.positions[part.indices[i+1]*3+axis]+
          part.positions[part.indices[i+2]*3+axis])/3);
      assert.ok(!(centroid[0]>3.0001&&centroid[0]<6.9999&&
        centroid[1]>3.0001&&centroid[1]<6.9999),
      'trimmed-out hole cannot contain exported triangle centroids');
    }
    project=service.commit(project.id,project.revision,'test',{previewId:preview.previewId});
    const topo=service.brep(project.id,surface.id);
    assert.equal(topo.faces.length,1);
    assert.equal(topo.loops.length,2);
    assert.equal(topo.edges.length,8);
    assert.equal(topo.vertices.length,8);
    assert.equal(topo.faces[0].holeLoopIds[0],surface.nurbsSurface!.trimLoops![1].id);
    const quality=service.quality(project.id).quality;
    assert.equal(quality.valid,true);
    assert.ok(quality.boundaryEdges>0);
    assert.equal(service.export(project.id,'glb').toString('ascii',0,4),'glTF');
    assert.ok(service.export(project.id,'obj').includes(Buffer.from('v ')));
    assert.ok(service.export(project.id,'stl').length>84);
    const cache=service.meshCache.counters.misses;
    service.mesh(project.id);
    assert.equal(service.meshCache.counters.misses,cache);
    const changed=structuredClone(surface.nurbsSurface!);
    changed.trimLoops![1].vertices[2].uv=[0.75,0.7];
    const updated=service.commit(project.id,project.revision,'test',{commands:[{
      op:'update',id:surface.id,patch:{nurbsSurface:changed}
    }]});
    const topologyAfter=service.brep(project.id,surface.id);
    assert.deepEqual(topologyAfter.edges,topo.edges);
    assert.notDeepEqual(topologyAfter.vertices,topo.vertices);
    assert.equal(updated.revision,3);
    const restored=service.travel(project.id,updated.revision,'undo');
    assert.deepEqual(restored.objects.find(o=>o.id===surface.id)?.nurbsSurface?.trimLoops,
      surface.nurbsSurface!.trimLoops);
    assert.deepEqual(service.brep(project.id,surface.id),topo);
  }finally{rmSync(directory,{recursive:true,force:true});}
});

test('invalid trim loops reject direct commits and previews without writing revisions',()=>{
  const directory=path();
  try{
    const service=new ModraService(new ProjectRepository(directory));
    const project=service.create('trim atomicity');
    const object=planar();
    const bad=structuredClone(object);
    bad.nurbsSurface!.trimLoops![1].vertices[1].uv=[1.5,0.7];
    assert.throws(()=>service.preview(project.id,1,[{op:'add',object:bad}]),/参数域/);
    assert.throws(()=>service.commit(project.id,1,'test',{commands:[{
      op:'add',object:bad
    }]}),/参数域/);
    assert.equal(service.get(project.id).revision,1);
    assert.equal(service.repo.versions(project.id).length,1);
  }finally{rmSync(directory,{recursive:true,force:true});}
});

test('concave UV outer wire, two holes and non-unit knot domain tessellate correct area',()=>{
  const directory=path();
  try{
    const service=new ModraService(new ProjectRepository(directory));
    const project=service.create('concave trimmed patch');
    const object=planar();
    object.nurbsSurface!.knotsU=[10,10,20,20];
    object.nurbsSurface!.knotsV=[-5,-5,5,5];
    const remap=(u:number,v:number):Vec2=>[10+u*10,-5+v*10];
    const wire=(role:'outer'|'hole',points:Vec2[])=>
      loop(role,points.map(([u,v])=>remap(u,v)));
    object.nurbsSurface!.trimLoops=[
      wire('outer',[[0.1,0.1],[0.9,0.1],[0.9,0.4],[0.6,0.4],[0.6,0.9],[0.1,0.9]]),
      wire('hole',[[0.2,0.2],[0.2,0.3],[0.3,0.3],[0.3,0.2]]),
      wire('hole',[[0.7,0.2],[0.7,0.3],[0.8,0.3],[0.8,0.2]])
    ];
    const saved=service.commit(project.id,project.revision,'test',{commands:[{
      op:'add',object
    }]});
    const mesh=service.mesh(project.id).parts.find(p=>p.id===object.id)!;
    assert.ok(mesh.indices.length>0);
    assert.ok(Math.abs(areaXZ(mesh.positions,mesh.indices)-47)<0.01);
    const quality=service.quality(project.id).quality;
    assert.equal(quality.valid,true);
    assert.equal(service.brep(project.id,object.id).edges.length,14);
    assert.equal(saved.objects.find(o=>o.id===object.id)?.nurbsSurface?.knotsU[0],10);
    assert.deepEqual(service.nurbsPoint(project.id,object.id,10,-5).localPoint,[0,0,0]);
  }finally{rmSync(directory,{recursive:true,force:true});}
});
