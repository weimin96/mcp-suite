/** Reproducible single-process Modra instance benchmark.
 * Use the release Rust kernel and a scene of 60 spheres by default. All numbers are
 * measured at runtime; no hard-coded speedup claims or simulated results.
 *
 * Run from repository root:
 *   npm run benchmark:native:modra -- --count 300
 */
import assert from 'node:assert/strict';
import {createObject,type MeshResult} from '@modra/shared';
import {newProject} from '../apps/server/src/domain.js';
import {MeshCache} from '../apps/server/src/mesh-cache.js';
import {NativeTemplateCache} from '../apps/server/src/native-template-cache.js';
import {nativeBranchFromProject} from '../apps/server/src/native-instances.js';

const args=process.argv.slice(2);
const count=args.length===0?60:Number(args[1]);
if(args.length!==0&&(args.length!==2||args[0]!=='--count'||
  !/^[1-9]\d*$/.test(args[1])||!Number.isSafeInteger(count))){
  throw new Error('Usage: benchmark-native-templates.mts [--count <positive integer>]');
}
const prototype=createObject('sphere','Benchmark sphere');
prototype.params.segments=32;
const project=newProject('native-instance-performance-baseline');
project.objects=Array.from({length:count},(_,index)=>({
  ...structuredClone(prototype),id:crypto.randomUUID(),name:'Sphere '+index,
  color:index%2?'#aabbcc':'#ccbb99',
  position:[index%10*100,20,Math.floor(index/10)*100] as [number,number,number]
}));
const branch=nativeBranchFromProject({...project,objects:[project.objects[0]]});
branch.document.scene=project.objects.map(item=>({
  ...structuredClone(branch.document.scene[0]),id:item.id,
  name:item.name,color:item.color,position:[...item.position]
}));
const legacyCache=new MeshCache(),nativeCache=new NativeTemplateCache();
const measure=<T>(fn:()=>T)=>{
  const start=performance.now();
  const value=fn();
  return {ms:Math.round((performance.now()-start)*100)/100,value};
};
const legacyCold=measure(()=>legacyCache.render(project));
const legacyColdCacheBytes=legacyCache.usedBytes;
const legacyWarm=measure(()=>legacyCache.render(project));
const movedLegacy={
  ...project,objects:project.objects.map((item,index)=>index===0?
    {...item,position:[11,20,15] as [number,number,number]}:item)
};
const legacyMoved=measure(()=>legacyCache.render(movedLegacy));

const compactCold=measure(()=>nativeCache.plan(branch));
const compactWarm=measure(()=>nativeCache.plan(branch));
const movedNative=structuredClone(branch);
movedNative.document.scene[0].position=[11,20,15];
const compactMoved=measure(()=>nativeCache.plan(movedNative));

const fullCache=new NativeTemplateCache();
const fullCold=measure(()=>fullCache.render(branch));
const fullWarm=measure(()=>fullCache.render(branch));
const fullMoved=measure(()=>fullCache.render(movedNative));

function assertBounds(actual:MeshResult['bounds'],expected:MeshResult['bounds'],label:string){
  assert.ok(actual&&expected,label+' missing bounds');
  for(const edge of ['min','max'] as const){
    for(let axis=0;axis<3;axis++){
      assert.ok(Math.abs(actual[edge][axis]-expected[edge][axis])<=0.001,
        label+' '+edge+' axis '+axis+': '+actual[edge][axis]+' vs '+expected[edge][axis]);
    }
  }
}

const plan=compactCold.value;
assert.ok(plan,'cold native geometry unavailable');

for(const [phase,compact,expanded,legacy] of [
  ['cold',plan,fullCold.value,legacyCold.value],
  ['warm',compactWarm.value,fullWarm.value,legacyWarm.value],
  ['moved',compactMoved.value,fullMoved.value,legacyMoved.value]
] as const){
  assert.ok(compact&&expanded,phase+' native geometry unavailable');
  assert.equal(compact.templates.length,1,phase+' repeated template count');
  for(const length of [compact.instances.length,expanded.mesh.parts.length,legacy.mesh.parts.length]){
    assert.equal(length,count,phase+' object count');
  }
  assert.equal(compact.triangles,legacy.mesh.triangles,phase+' compact triangle count');
  assert.equal(expanded.mesh.triangles,legacy.mesh.triangles,phase+' expanded triangle count');
  assertBounds(compact.bounds,legacy.mesh.bounds,phase+' compact scene');
  assertBounds(expanded.mesh.bounds,legacy.mesh.bounds,phase+' expanded scene');

  const [template]=compact.templates;
  for(const [index,instance] of compact.instances.entries()){
    const part=expanded.mesh.parts[index];
    const reference=legacy.mesh.parts[index];
    const label=phase+' instance '+index;
    assert.equal(instance.templateId,template.id,label+' template reference');
    assert.equal(part.id,instance.id,label+' expanded ID');
    assert.equal(reference.id,instance.id,label+' legacy ID');
    assert.deepEqual(part.indices,template.part.indices,label+' expanded indices');
    assert.deepEqual(reference.indices,template.part.indices,label+' legacy indices');
    assert.equal(part.positions.length,template.part.positions.length,label+' expanded vertex count');
    assert.equal(reference.positions.length,part.positions.length,label+' legacy vertex count');
    // The fixture uses translation only. Check every vertex so an interior
    // instance cannot pass merely because the scene bounds are unchanged.
    for(let offset=0;offset<part.positions.length;offset++){
      const expected=Math.fround(template.part.positions[offset]+instance.position[offset%3]);
      assert.equal(part.positions[offset],expected,label+' expanded position '+offset);
      assert.ok(Math.abs(reference.positions[offset]-expected)<=0.001,
        label+' legacy position '+offset);
    }
  }
}

const oldBytes=Buffer.byteLength(JSON.stringify(legacyCold.value.mesh));
const compactBytes=Buffer.byteLength(JSON.stringify(plan));
const round=(value:number)=>Math.round(value*100)/100;
console.log(JSON.stringify({
  verification:{phases:['cold','warm','moved'],boundsTolerance:0.001,exactIndices:true},
  setup:{count,kind:'sphere',segments:32,triangles:legacyCold.value.mesh.triangles},
  legacyFullWorldMesh:{
    coldMs:legacyCold.ms,warmMs:legacyWarm.ms,
    oneMovedMs:legacyMoved.ms,coldObjectRebuilds:legacyCold.value.stats.generated.length,
    coldCacheBytes:legacyColdCacheBytes,wireBytes:oldBytes
  },
  nativeCompactGpuPlan:{
    coldMs:compactCold.ms,warmMs:compactWarm.ms,
    oneMovedMs:compactMoved.ms,
    templateCount:plan.templates.length,instances:plan.instances.length,
    coldTemplateBuilds:plan.generatedTemplates,
    templateCacheBytes:nativeCache.usedBytes,
    wireBytes:compactBytes,
    sizeReductionPct:round((1-compactBytes/oldBytes)*100)
  },
  nativeExpandedFullMesh:{
    coldMs:fullCold.ms,warmMs:fullWarm.ms,
    oneMovedMs:fullMoved.ms,
    coldInstanceTransforms:fullCold.value?.stats.generated.length,
    movedInstanceTransforms:fullMoved.value?.stats.generated.length,
    worldCacheBytes:fullCache.worldUsedBytes
  },
  comparison:{
    coldFullMeshSpeedup:round(legacyCold.ms/fullCold.ms),
    coldCompactPlanVsFullMesh:round(legacyCold.ms/compactCold.ms),
    note:'Compact plan and full world mesh are different outputs; do not treat their latency ratio as a like-for-like kernel speedup.'
  }
},null,2));
