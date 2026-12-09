import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createObject,type MeshResult,type ModelObject,type Project} from '@modra/shared';
import {ProjectRepository} from './repository.js';
import {ModraService} from './service.js';
import {newProject} from './domain.js';
import {MeshCache} from './mesh-cache.js';
import {analyzeMesh} from './mesh-quality.js';
import {exportMesh,meshFor,runKernel} from './kernel.js';

const repo=()=>mkdtempSync(join(tmpdir(),'modra-incremental-'));
const stable=(mesh:MeshResult)=>mesh.parts.map(part=>({
  id:part.id,ownerId:part.ownerId,component:part.component,floor:part.floor,
  positions:part.positions,normals:part.normals,indices:part.indices
}));

test('cold generation batches objects; repeated render reuses all parts without changing mesh',()=>{
  const directory=repo();
  try{
    const service=new ModraService(new ProjectRepository(directory));
    let p=service.create('cold batch');
    const a=createObject('cylinder'),b=createObject('sphere'),c=createObject('torus');
    p=service.commit(p.id,p.revision,'test',{commands:[
      {op:'add',object:a},{op:'add',object:b},{op:'add',object:c}
    ]});
    const fresh=new MeshCache();
    const cold=fresh.render(p);
    assert.equal(cold.stats.generated.length,4);
    assert.equal(cold.stats.reused.length,0);
    assert.deepEqual(stable(cold.mesh),stable(meshFor(p)));
    const warm=fresh.render(p);
    assert.equal(warm.stats.generated.length,0);
    assert.equal(warm.stats.reused.length,4);
    assert.deepEqual(warm.mesh.bounds,cold.mesh.bounds);
    assert.equal(fresh.counters.hits,4);
    assert.equal(fresh.counters.misses,4);
    assert.ok(fresh.usedBytes>0&&fresh.usedBytes<96*1024*1024);
  }finally{rmSync(directory,{recursive:true,force:true});}
});

test('non-geometric scene edits reuse cached geometry while preserving exact output metadata',()=>{
  const p=newProject('scene styling');
  const circle=createObject('cylinder','target cylinder');
  const cutter=createObject('sphere','cutter');
  cutter.params.radius=7;
  circle.modifiers=[{id:crypto.randomUUID(),toolId:cutter.id,operation:'subtract'}];
  p.objects.push(circle,cutter,createObject('profile','reference curve'));
  const cache=new MeshCache();
  const original=cache.render(p);
  const originalBefore=structuredClone(original.mesh);
  const edited=structuredClone(p);
  edited.objects[0].name='Renamed box';
  edited.objects[0].color='#aabbcc';
  edited.objects[0].visible=false;
  edited.objects.find(o=>o.id===circle.id)!.name='Renamed Boolean target';
  edited.objects.find(o=>o.id===circle.id)!.color='#ddaaff';
  edited.objects.find(o=>o.id===cutter.id)!.name='Renamed invisible cutter';
  edited.objects.find(o=>o.id===cutter.id)!.color='#ffaa00';
  edited.objects.find(o=>o.kind==='profile')!.color='#cecece';
  const warm=cache.render(edited);
  assert.deepEqual(warm.stats.generated,[]);
  assert.deepEqual(new Set(warm.stats.reused),
    new Set([circle.id,edited.objects.find(o=>o.kind==='profile')!.id]));
  assert.deepEqual(stable(warm.mesh),stable(meshFor(edited)));
  assert.deepEqual(warm.mesh,meshFor(edited),
    'reused parts must reflect current names and colors like uncached Rust');
  assert.deepEqual(original.mesh,originalBefore,
    'cache presentation must not mutate any previous result');
  const unhidden=structuredClone(edited);
  unhidden.objects[0].visible=true;
  const restored=cache.render(unhidden);
  assert.deepEqual(restored.stats.generated,[]);
  assert.deepEqual(restored.mesh,meshFor(unhidden));
});

test('profile and Boolean tool invalidation only regenerate their consumers',()=>{
  const directory=repo();
  try{
    const service=new ModraService(new ProjectRepository(directory));
    let project=service.create('dependency invalidation');
    const independent=createObject('box','unrelated');
    const profile=createObject('profile','source');
    profile.sketch=[[0,-10],[10,-10],[10,10],[0,10]];
    const extrude=createObject('extrusion','dependent');
    extrude.profileRef=profile.id;
    const revolve=createObject('revolve','dependent2');
    revolve.profileRef=profile.id;
    const tool=createObject('cylinder','cutter');
    tool.params.radius=3;
    const target=createObject('box','boolean target');
    target.modifiers=[{id:crypto.randomUUID(),toolId:tool.id,operation:'subtract'}];
    project=service.commit(project.id,project.revision,'test',{commands:[
      {op:'add',object:independent},{op:'add',object:profile},
      {op:'add',object:extrude},{op:'add',object:revolve},
      {op:'add',object:tool},{op:'add',object:target}
    ]});
    const cache=new MeshCache();
    cache.render(project);
    const changed=structuredClone(project);
    changed.objects.find(o=>o.id===profile.id)!.sketch=[[0,-9],[15,-9],[15,9],[0,9]];
    let incremental=cache.render(changed);
    assert.deepEqual(new Set(incremental.stats.generated),new Set([profile.id,extrude.id,revolve.id]));
    assert.deepEqual(new Set(incremental.stats.reused),
      new Set([project.objects[0].id,independent.id,target.id]));
    assert.deepEqual(stable(incremental.mesh),stable(meshFor(changed)));
    assert.equal(incremental.quality.valid,true);
    const cutterChanged=structuredClone(changed);
    cutterChanged.objects.find(o=>o.id===tool.id)!.params.radius=5;
    incremental=cache.render(cutterChanged);
    assert.deepEqual(incremental.stats.generated,[target.id]);
    assert.equal(incremental.stats.reused.length,5);
    assert.deepEqual(stable(incremental.mesh),stable(meshFor(cutterChanged)));
    const hidden=structuredClone(cutterChanged);
    hidden.objects.find(o=>o.id===extrude.id)!.visible=false;
    incremental=cache.render(hidden);
    assert.deepEqual(incremental.stats.generated,[]);
    assert.equal(incremental.mesh.parts.some(p=>p.id===extrude.id),false);
    cache.clear();
    assert.equal(cache.size,0);assert.equal(cache.usedBytes,0);
  }finally{rmSync(directory,{recursive:true,force:true});}
});

test('preview and commit share computed geometry; restore reuses previous fingerprints',()=>{
  const directory=repo();
  try{
    const service=new ModraService(new ProjectRepository(directory));
    const p=service.create('revision cache');
    const source=createObject('profile');
    const extrude=createObject('extrusion');
    extrude.profileRef=source.id;
    const committed=service.commit(p.id,1,'test',{commands:[
      {op:'add',object:source},{op:'add',object:extrude}
    ]});
    const before=service.meshCache.counters.misses;
    const preview=service.preview(p.id,2,[{
      op:'update',id:source.id,patch:{sketch:[[-12,-12],[12,-12],[12,12],[-12,12]]}
    }]);
    assert.equal(service.meshCache.counters.misses-before,2);
    const misses=service.meshCache.counters.misses;
    const result=service.commit(p.id,2,'test',{previewId:preview.previewId});
    service.mesh(p.id);
    assert.equal(service.meshCache.counters.misses,misses);
    const reverted=service.travel(p.id,result.revision,'undo');
    assert.equal(service.meshCache.counters.misses,misses,
      'undo should reuse unchanged hashes from original project');
    assert.equal(reverted.revision,4);
    assert.equal(service.quality(p.id).quality.valid,true);
  }finally{rmSync(directory,{recursive:true,force:true});}
});

test('quality diagnostics locate invalid index, degenerate triangles, boundaries and nonmanifold edges',()=>{
  const owner=createObject('box','broken mesh');
  const mesh=(positions:number[],indices:number[]):MeshResult=>({
    parts:[{id:owner.id,name:owner.name,positions,indices,
      normals:new Array(positions.length).fill(0),color:'#ffffff'}],
    triangles:indices.length/3,bounds:null
  });
  const open=analyzeMesh(mesh([0,0,0,1,0,0,0,1,0],[0,1,2]),[owner]);
  assert.equal(open.valid,false);
  assert.equal(open.boundaryEdges,3);
  assert.equal(open.issues[0].objectId,owner.id);
  assert.equal(open.issues[0].code,'open_boundary');
  const invalid=analyzeMesh(mesh([0,0,0,1,0,0,0,1,0],[0,1,99]),[owner]);
  assert.ok(invalid.issues.some(issue=>issue.code==='invalid_index'&&issue.severity==='error'));
  const degenerate=analyzeMesh(mesh([0,0,0,1,0,0,2,0,0],[0,1,2]),[owner]);
  assert.equal(degenerate.degenerateTriangles,1);
  assert.ok(degenerate.issues.some(issue=>issue.code==='degenerate_triangle'));
  const nonmanifold=analyzeMesh(mesh([
    0,0,0,1,0,0,0,1,0,0,-1,0,0,0,1
  ],[0,1,2,0,1,3,0,1,4]),[owner]);
  assert.ok(nonmanifold.nonManifoldEdges>0);
  assert.ok(nonmanifold.issues.some(issue=>issue.code==='non_manifold'));
  const preview={...owner,kind:'polyline' as const};
  const quality=analyzeMesh(mesh([0,0,0,1,0,0,0,1,0],[0,1,2]),[preview]);
  assert.equal(quality.valid,true,'open curve previews should warn but not block the project');
  assert.equal(quality.issues[0].severity,'warning');
  const emptyBoolean={...owner,modifiers:[{
    id:crypto.randomUUID(),toolId:crypto.randomUUID(),operation:'subtract' as const
  }]};
  const empty=analyzeMesh({parts:[],triangles:0,bounds:null},[emptyBoolean]);
  assert.equal(empty.valid,true,'valid subtract/intersect can result in no remaining solid');
  assert.equal(empty.issues[0].code,'empty_solid');
  assert.equal(empty.issues[0].severity,'warning');
});

test('Rust cached-mesh export matches original GLB, OBJ and STL geometry',()=>{
  const base=createObject('box','box');
  const tower=createObject('latticeTower');
  tower.tower!.floorCount=1;tower.tower!.ringCount=4;tower.tower!.columnCount=8;
  for(const style of Object.values(tower.towerLayers??{}))style.visible=false;
  tower.towerLayers!.floors!.visible=true;
  const p={objects:[base,tower]} as Project;
  const mesh=meshFor(p);
  for(const format of ['glb','obj','stl'] as const){
    const packed=exportMesh(mesh,format);
    const full=runKernel(p,format);
    if(format==='obj'){
      // JSON's -0.0 is written as 0; the geometric values are equivalent.
      const normalized=(value:Buffer)=>value.toString('utf8').replace(/(^|\s)-0(?=\s|$)/g,'$10');
      assert.equal(normalized(packed),normalized(full));
    }else{
      assert.equal(packed.length,full.length);
      // Float32's +0 and -0 have the same geometry but different sign bits.
      // All other bytes, including the GLB structure and triangle indices,
      // must remain identical.
      for(let i=0;i<packed.length;i++){
        if(packed[i]===full[i])continue;
        assert.equal(packed[i]^full[i],0x80,`non-zero float difference at ${i}`);
        assert.ok(i>=3&&packed.subarray(i-3,i).every(n=>n===0)&&
          full.subarray(i-3,i).every(n=>n===0),'only -0.0 normalization is allowed');
      }
    }
  }
  const selected={objectId:tower.id,component:'floors',floor:1};
  const packed=exportMesh(mesh,'glb',selected);
  assert.equal(packed.readUInt32LE(8),packed.length);
  assert.equal(packed.subarray(0,4).toString('ascii'),'glTF');
  assert.equal(packed.length,runKernel(p,'glb',selected).length);
});
