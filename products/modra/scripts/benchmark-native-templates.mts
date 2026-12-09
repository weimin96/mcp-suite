/** Reproducible single-process Modra instance benchmark.
 * Use release Rust kernel and a fixed 60-sphere scene. All numbers are
 * measured at runtime; no hard-coded speedup claims or simulated results.
 *
 * Run from repository root:
 *   npm run benchmark:native
 */
import {createObject} from '@modra/shared';
import {newProject} from '../apps/server/src/domain.js';
import {MeshCache} from '../apps/server/src/mesh-cache.js';
import {NativeTemplateCache} from '../apps/server/src/native-template-cache.js';
import {nativeBranchFromProject} from '../apps/server/src/native-instances.js';

const count=60;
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

const fullCold=measure(()=>nativeCache.render(branch));
const fullWarm=measure(()=>nativeCache.render(branch));
const fullMoved=measure(()=>nativeCache.render(movedNative));

const plan=compactCold.value;
if(!plan||plan.mode!=='instanced')throw new Error('无法构建原生模板渲染计划');
const oldBytes=Buffer.byteLength(JSON.stringify(legacyCold.value.mesh));
const compactBytes=Buffer.byteLength(JSON.stringify(plan));
const round=(value:number)=>Math.round(value*100)/100;
console.log(JSON.stringify({
  setup:{count,kind:'sphere',segments:32,triangles:legacyCold.value.mesh.triangles},
  legacyFullWorldMesh:{
    coldMs:legacyCold.ms,warmMs:legacyWarm.ms,
    oneMovedMs:legacyMoved.ms,coldObjectRebuilds:legacyCold.value.stats.generated.length,
    coldCacheBytes:legacyCache.usedBytes,wireBytes:oldBytes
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
    worldCacheBytes:nativeCache.worldUsedBytes
  },
  comparison:{
    coldFullMeshSpeedup:round(legacyCold.ms/fullCold.ms),
    coldCompactPlanVsFullMesh:round(legacyCold.ms/compactCold.ms),
    note:'Compact plan and full world mesh are different outputs; do not treat their latency ratio as a like-for-like kernel speedup.'
  }
},null,2));
