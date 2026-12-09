import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createObject,type PrimitiveKind,type Project} from '@modra/shared';
import {newProject} from './domain.js';
import {nativeBranchFromProject,applyInstanceCommands} from './native-instances.js';
import {materializeSharedObjects} from './model-document.js';
import {NativeTemplateCache} from './native-template-cache.js';
import {meshFor} from './kernel.js';

function fixture(kind:PrimitiveKind='box'){
  const project=newProject('template regression');
  const prototype=createObject(kind);
  prototype.params.segments=20;
  project.objects=[prototype];
  const branch=nativeBranchFromProject(project);
  const second=crypto.randomUUID(),third=crypto.randomUUID();
  const curved=kind==='sphere'||kind==='torus';
  const expanded=applyInstanceCommands(branch,[
    {op:'instantiate',sourceId:prototype.id,id:second,
      position:[117,27,-42],rotation:curved?[0,0,0]:[27,34,45],
      scale:curved?[1,1,1]:[1.75,0.7,2.4],
      color:'#123abc'},
    {op:'instantiate',sourceId:prototype.id,id:third,
      position:[-70,59,28],rotation:curved?[0,0,0]:[-32,68,0],
      scale:curved?[1,1,1]:[0.9,2.1,0.6],
      color:'#ff5500'}
  ]);
  return {expanded,second,third,prototype};
}
function assertMatchesRust(kind:PrimitiveKind){
  const {expanded}=fixture(kind);
  const cache=new NativeTemplateCache();
  const compact=cache.plan(expanded)!;
  assert.equal(compact.templates.length,1);
  assert.equal(compact.instances.length,3);
  assert.equal(compact.generatedTemplates,1);
  const transformed=cache.render(expanded)!;
  const project:Project={
    ...expanded.document.metadata,objects:materializeSharedObjects(expanded.document)
  };
  const rust=meshFor(project);
  assert.equal(transformed.mesh.triangles,rust.triangles);
  assert.equal(transformed.mesh.parts.length,rust.parts.length);
  for(const [index,part] of transformed.mesh.parts.entries()){
    const original=rust.parts[index];
    assert.equal(part.id,original.id);
    assert.equal(part.name,original.name);
    assert.equal(part.color,original.color);
    assert.deepEqual(part.indices,original.indices);
    assert.equal(part.positions.length,original.positions.length);
    let maxPositionError=0,minNormalDot=1;
    for(let j=0;j<part.positions.length;j++){
      maxPositionError=Math.max(maxPositionError,
        Math.abs(part.positions[j]-original.positions[j]));
    }
    for(let j=0;j<part.normals.length;j+=3){
      const a=[part.normals[j],part.normals[j+1],part.normals[j+2]];
      const b=[original.normals[j],original.normals[j+1],original.normals[j+2]];
      const dot=a.reduce((sum,v,axis)=>sum+v*b[axis],0);
      minNormalDot=Math.min(minNormalDot,dot);
    }
    assert.ok(maxPositionError<0.015,
      kind+' transformed position error '+maxPositionError);
    assert.ok(minNormalDot>0.999,
      kind+' transformed normal dot '+minNormalDot);
  }
  assert.equal(transformed.quality.valid,true);
}

for(const kind of ['box','cylinder','sphere','cone','tube','torus'] as const){
  test(kind+' shared local template world mesh matches direct Rust tessellation',()=>{
    assertMatchesRust(kind);
  });
}

test('per-content deduplication, template regeneration and independent geometry detach',()=>{
  const {expanded,second,prototype}=fixture('box');
  const cache=new NativeTemplateCache();
  const initial=cache.plan(expanded)!;
  assert.equal(initial.generatedTemplates,1);
  assert.equal(cache.size,1);
  const secondRender=cache.plan(expanded)!;
  assert.equal(secondRender.generatedTemplates,0);
  assert.equal(secondRender.reusedTemplates,1);
  const translated=applyInstanceCommands(expanded,[{
    op:'scene_update',id:second,patch:{position:[198,12,30],rotation:[15,15,60]}
  }]);
  const third=cache.plan(translated)!;
  assert.equal(third.generatedTemplates,0,'scene-only edits must not invoke Rust');
  const detId=crypto.randomUUID();
  const detached=applyInstanceCommands(translated,[{
    op:'detach',id:second,geometryId:detId
  }]);
  assert.equal(detached.document.geometry.length,2);
  const identical=cache.plan(detached)!;
  assert.equal(identical.templates.length,1,
    'identical but independently owned geometry must share GPU/Rust template');
  const modified=applyInstanceCommands(detached,[{
    op:'geometry_update',geometryId:detId,patch:{
      params:{...prototype.params,width:70}
    }
  }]);
  const updated=cache.plan(modified)!;
  assert.equal(updated.templates.length,2);
  assert.equal(updated.generatedTemplates,1);
  assert.equal(cache.size,2);
  assert.equal(cache.plan(modified)?.generatedTemplates,0);
  assert.equal(cache.render(modified)?.mesh.parts.length,3);
  assert.equal(cache.usedBytes>0,true);
});

test('visibility, empty documents and legacy feature chains never silently reuse invalid templates',()=>{
  const {expanded,prototype,second}=fixture('box');
  const cache=new NativeTemplateCache();
  const hidden=applyInstanceCommands(expanded,[{
    op:'scene_update',id:second,patch:{visible:false}
  }]);
  assert.equal(cache.plan(hidden)?.instances.length,2);
  assert.equal(cache.render(hidden)?.mesh.parts.length,2);
  const bevel=nativeBranchFromProject({
    ...newProject('beveled'),objects:[{
      ...prototype,params:{...prototype.params,bevel:3}
    }]
  });
  assert.equal(cache.plan(bevel),null,'rounded CSG requires world-aware fallback');
  const withFeature=structuredClone(expanded);
  withFeature.document.features.sources.push({
    type:'profile',targetId:second,sourceId:prototype.id
  });
  assert.equal(cache.plan(withFeature),null);
  const withBoolean=structuredClone(expanded);
  withBoolean.document.features.booleans.push({
    id:crypto.randomUUID(),type:'boolean',targetId:prototype.id,
    toolId:second,operation:'subtract',index:0
  });
  assert.equal(cache.plan(withBoolean),null);
  const blank=structuredClone(expanded);
  blank.document.scene=[];blank.document.geometry=[];
  const plan=cache.plan(blank)!;
  assert.equal(plan.instances.length,0);
  assert.equal(plan.triangles,0);
  assert.equal(plan.bounds,null);
});

test('periodic curved primitives fall back to authoritative Rust after rotation or nonuniform scale',()=>{
  for(const kind of ['sphere','torus'] as const){
    const {expanded,second}=fixture(kind);
    const cache=new NativeTemplateCache();
    assert.equal(cache.plan(expanded)?.mode,'instanced');
    const rotated=applyInstanceCommands(expanded,[{
      op:'scene_update',id:second,patch:{rotation:[17,12,24]}
    }]);
    assert.equal(cache.plan(rotated),null);
    const stretched=applyInstanceCommands(expanded,[{
      op:'scene_update',id:second,patch:{scale:[2,1,0.9]}
    }]);
    assert.equal(cache.plan(stretched),null);
  }
});

test('world-space mesh/quality cache invalidates only the changed instance',()=>{
  const {expanded,second,third}=fixture('box');
  const cache=new NativeTemplateCache();
  const cold=cache.render(expanded)!;
  assert.equal(cold.stats.generated.length,3);
  assert.equal(cold.stats.reused.length,0);
  assert.equal(cache.size,1);
  assert.equal(cache.worldSize,3);
  const warm=cache.render(expanded)!;
  assert.equal(warm.stats.generated.length,0);
  assert.equal(warm.stats.reused.length,3);
  assert.deepEqual(warm.mesh,cold.mesh);
  const moved=applyInstanceCommands(expanded,[{
    op:'scene_update',id:second,patch:{position:[139,27,-42]}
  }]);
  const partial=cache.render(moved)!;
  assert.deepEqual(partial.stats.generated,[second]);
  assert.deepEqual(new Set(partial.stats.reused),
    new Set([expanded.document.scene[0].id,third]));
  assert.equal(partial.mesh.parts[0],cold.mesh.parts[0],
    'unaffected instances retain exact immutable world mesh buffers');
  assert.notDeepEqual(partial.mesh.parts[1].positions,cold.mesh.parts[1].positions);
  assert.deepEqual(partial.mesh.parts[2],cold.mesh.parts[2]);
  assert.equal(partial.quality.valid,true);
  const resized=applyInstanceCommands(moved,[{
    op:'geometry_update',geometryId:expanded.document.geometry[0].id,
    patch:{params:{...expanded.document.geometry[0].params,width:64}}
  }]);
  const invalidated=cache.render(resized)!;
  assert.equal(invalidated.stats.generated.length,3);
  assert.equal(invalidated.stats.reused.length,0);
  assert.equal(cache.size,2);
  assert.ok(cache.worldUsedBytes>0);
  cache.clear();
  assert.equal(cache.worldSize,0);
  assert.equal(cache.usedBytes,0);
});

test('template LRU does not evict a still-required cached geometry on a cold miss',()=>{
  const {expanded}=fixture('box');
  const cache=new NativeTemplateCache();
  for(let index=0;index<96;index++){
    const doc=structuredClone(expanded);
    doc.document.geometry[0].params.width=40+index;
    const plan=cache.plan(doc);
    assert.equal(plan?.mode,'instanced');
  }
  assert.equal(cache.size,96);
  const mixed=structuredClone(expanded);
  const duplicateId=crypto.randomUUID();
  mixed.document.geometry.push({
    ...structuredClone(mixed.document.geometry[0]),
    id:duplicateId,params:{...mixed.document.geometry[0].params,width:200}
  });
  mixed.document.scene[1].geometryId=duplicateId;
  const result=cache.plan(mixed);
  assert.equal(result?.templates.length,2);
  assert.equal(result?.generatedTemplates,1);
  assert.equal(cache.size,96);
  assert.equal(cache.render(mixed)?.mesh.parts.length,3);
});
