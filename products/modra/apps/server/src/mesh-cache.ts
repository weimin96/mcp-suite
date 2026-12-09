import {createHash} from 'node:crypto';
import type {MeshPart,MeshQualityReport,MeshResult,ModelObject,Project,Vec3} from '@modra/shared';
import {evaluateDocument,type EvaluatedObject} from './geometry-dependencies.js';
import {kernelSignature,meshForEvaluated} from './kernel.js';
import {analyzeMesh} from './mesh-quality.js';
import {normalizeProject} from './model-document.js';

type Entry={mesh:MeshResult;quality:MeshQualityReport;bytes:number};
export type MeshEvaluationStats={
  generated:string[];reused:string[];durationMs:number;triangles:number;
};
const MAX_BYTES=96*1024*1024;
const MAX_ENTRIES=256;

const standalone=(object:EvaluatedObject):ModelObject=>{
  const {profileRef:_,pathRef:__,loftRefs:___,pathMode:____,...renderable}=object;
  // pathMode is a kernel-only evaluation attribute, not part of the persistent
  // domain model. Preserve it for linked spline sweeps.
  return {...renderable,...(object.pathMode?{pathMode:object.pathMode}:{})} as ModelObject;
};
/** Non-tower mesh topology and vertex positions do not depend on the
 * owning scene node's name, color or visibility (the latter only selects
 * whether to draw it). The tower's per-component styles remain part of
 * its mesh fingerprint until those specialized styles are decoupled.
 */
function geometryFingerprintSource(objects:ModelObject[]):unknown[]{
  return objects.map(object=>{
    if(object.kind==='latticeTower')return object;
    const {name:_,color:__,visible:___,...geometry}=object;
    return geometry;
  });
}
/** Apply current scene presentation to cached geometry without changing
 * the cached entry or aliasing mutable metadata across revisions.
 */
function present(entry:Entry,object:EvaluatedObject):Entry{
  if(object.kind==='latticeTower')return entry;
  const parts=entry.mesh.parts.map(part=>({
    ...part,name:object.name,color:object.color
  }));
  const issues=entry.quality.issues.map(issue=>({
    ...issue,
    ...(issue.objectId===object.id?{objectName:object.name}:{})
  }));
  return {
    ...entry,
    mesh:{...entry.mesh,parts},
    quality:{...entry.quality,issues}
  };
}
function bounds(parts:MeshPart[]):MeshResult['bounds']{
  let min:Vec3|null=null,max:Vec3|null=null;
  for(const part of parts){
    for(let i=0;i+2<part.positions.length;i+=3){
      const point=[part.positions[i],part.positions[i+1],part.positions[i+2]] as Vec3;
      if(!min){min=[...point];max=[...point];}
      else for(let axis=0;axis<3;axis++){
        min[axis]=Math.min(min[axis],point[axis]);
        max![axis]=Math.max(max![axis],point[axis]);
      }
    }
  }
  return min?{min,max:max!}:null;
}
/** Merge independently verified mesh parts without re-running expensive
 * self-intersection scans over parts unchanged in scene revisions. */
export function aggregateMeshQuality(reports:MeshQualityReport[]):MeshQualityReport{
  const report:MeshQualityReport={
    valid:true,triangles:0,checkedParts:0,boundaryEdges:0,
    nonManifoldEdges:0,degenerateTriangles:0,
    selfIntersections:0,selfIntersectionComplete:true,issues:[]
  };
  for(const q of reports){
    report.valid&&=q.valid;
    report.triangles+=q.triangles;report.checkedParts+=q.checkedParts;
    report.boundaryEdges+=q.boundaryEdges;
    report.nonManifoldEdges+=q.nonManifoldEdges;
    report.degenerateTriangles+=q.degenerateTriangles;
    report.selfIntersections+=q.selfIntersections;
    report.selfIntersectionComplete&&=q.selfIntersectionComplete;
    report.issues.push(...q.issues);
  }
  // Keep response payload bounded on large architectural assemblies.
  report.issues=report.issues.slice(0,100);
  return report;
}
const qualityOf=(entries:Entry[])=>aggregateMeshQuality(entries.map(entry=>entry.quality));

/** Bounded content-addressed cache at *output-object* granularity. A target
 * fingerprint includes fully evaluated geometry and every Boolean cutter, so
 * upstream edits, transforms, material changes and feature order invalidate
 * exactly the affected output without version-specific invalidation lists.
 * Linked sources are not duplicated in the project or changed by evaluation.
 */
export class MeshCache{
  private cache=new Map<string,Entry>();
  private bytes=0;
  readonly counters={hits:0,misses:0};
  get size(){return this.cache.size;}
  get usedBytes(){return this.bytes;}
  clear(){
    this.cache.clear();this.bytes=0;
  }
  render(project:Project):{mesh:MeshResult;quality:MeshQualityReport;stats:MeshEvaluationStats}{
    const started=performance.now();
    const document=normalizeProject(project);
    const evaluated=evaluateDocument(document);
    const generation=kernelSignature();
    const byId=new Map(evaluated.map(object=>[object.id,object]));
    const toolIds=new Set(document.features.booleans.map(feature=>feature.toolId));
    const steps=new Map<string,typeof document.features.booleans>();
    for(const step of document.features.booleans){
      const list=steps.get(step.targetId)??[];
      list.push(step);steps.set(step.targetId,list);
    }
    const entries:Entry[]=[],parts:MeshPart[]=[];
    const generated:string[]=[],reused:string[]=[];
    const requested:{object:EvaluatedObject;originals:ModelObject[];fingerprint:string}[]=[];
    const located=new Map<string,Entry>();
    for(const object of evaluated){
      if(!object.visible||toolIds.has(object.id))continue;
      // Inactive Boolean steps still exist in the saved feature graph, but
      // they do not influence the output. Exclude their cutters from both
      // the Rust input and the output-content fingerprint. A change to a
      // suppressed tool must not invalidate its target mesh.
      const active=(steps.get(object.id)??[])
        .filter(feature=>feature.enabled!==false)
        .map(feature=>({
          id:feature.id,operation:feature.operation,toolId:feature.toolId,
          ...(feature.enabled===false?{enabled:false}:{})
        }));
      const tools=active.map(feature=>{
        const tool=byId.get(feature.toolId);
        if(!tool)throw new Error('布尔工具对象不存在：'+feature.toolId);
        return tool;
      });
      const originals=[{...object,modifiers:active},...tools].map(standalone);
      const fingerprint=createHash('sha256').update(generation)
        .update(JSON.stringify(geometryFingerprintSource(originals))).digest('hex');
      const entry=this.cache.get(fingerprint);
      if(entry){
        reused.push(object.id);this.counters.hits++;
        this.cache.delete(fingerprint);
        this.cache.set(fingerprint,entry);
        located.set(object.id,entry);
      }else{
        requested.push({object,originals,fingerprint});
      }
    }
    // Cold scenes are built in one Rust kernel invocation; subsequent edits
    // recompute only misses, regardless of object count.
    if(requested.length){
      let generatedMesh:MeshResult;
      try{
        generatedMesh=meshForEvaluated(requested.flatMap(item=>item.originals));
      }catch(error){
        if(requested.length===1){
          const {object}=requested[0];
          throw new Error(`几何生成失败：「${object.name}」(${object.id})：${(error as Error).message}`);
        }
        // Failure-only fallback isolates the exact culprit for the UI/MCP.
        for(const item of requested){
          try{meshForEvaluated(item.originals);}
          catch(cause){
            throw new Error(`几何生成失败：「${item.object.name}」(${item.object.id})：${(cause as Error).message}`);
          }
        }
        throw error;
      }
      const grouped=new Map<string,MeshPart[]>();
      for(const part of generatedMesh.parts){
        const ownerId=part.ownerId??part.id;
        const group=grouped.get(ownerId)??[];
        group.push(part);grouped.set(ownerId,group);
      }
      for(const item of requested){
        const ownParts=grouped.get(item.object.id)??[];
        const mesh:MeshResult={
          parts:ownParts,triangles:ownParts.reduce((n,p)=>n+p.indices.length/3,0),
          bounds:bounds(ownParts)
        };
        const quality=analyzeMesh(mesh,item.originals);
        const bytes=ownParts.reduce((sum,part)=>sum+
          (part.positions.length+part.normals.length+part.indices.length)*4,0);
        const entry={mesh,quality,bytes};
        generated.push(item.object.id);this.counters.misses++;
        located.set(item.object.id,entry);
        if(bytes<=MAX_BYTES){
          while(this.cache.size>=MAX_ENTRIES||this.bytes+bytes>MAX_BYTES){
            const oldest=this.cache.keys().next().value;
            if(!oldest)break;
            const removed=this.cache.get(oldest)!;
            this.bytes-=removed.bytes;this.cache.delete(oldest);
          }
          this.cache.set(item.fingerprint,entry);this.bytes+=bytes;
        }
      }
    }
    for(const object of evaluated){
      const entry=located.get(object.id);
      if(!entry)continue;
      const displayed=present(entry,object);
      entries.push(displayed);
      parts.push(...displayed.mesh.parts);
    }
    const mesh:MeshResult={
      parts,triangles:parts.reduce((sum,part)=>sum+part.indices.length/3,0),
      bounds:bounds(parts)
    };
    return {mesh,quality:qualityOf(entries),stats:{
      generated,reused,durationMs:Math.round((performance.now()-started)*100)/100,
      triangles:mesh.triangles
    }};
  }
}
