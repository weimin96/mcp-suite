import {createHash} from 'node:crypto';
import type {
  InstanceBranch,MeshPart,MeshQualityReport,MeshResult,ModelObject,
  NativeRenderPlan,Vec3
} from '@modra/shared';
import {kernelSignature,meshForEvaluated} from './kernel.js';
import {materializeSharedObjects} from './model-document.js';
import {analyzeMesh} from './mesh-quality.js';
import {aggregateMeshQuality,type MeshEvaluationStats} from './mesh-cache.js';

const eligibleKinds=new Set(['box','cylinder','sphere','cone','tube','torus']);
const MAX_TEMPLATES=96;
const MAX_BYTES=48*1024*1024;
const MAX_WORLD_BYTES=96*1024*1024;
const MAX_WORLD_ENTRIES=500;
type Template={id:string;part:MeshPart;bounds:NonNullable<MeshResult['bounds']>;
  bytes:number};
type World={part:MeshPart;quality:MeshQualityReport;bounds:MeshResult['bounds'];
  bytes:number};
type Instance=Extract<NativeRenderPlan,{mode:'instanced'}>['instances'][number];
type Compact=Extract<NativeRenderPlan,{mode:'instanced'}>;

/** The same S -> Rx -> Ry -> Rz -> T transform used by Rust's Builder.
 * All native-instance scales are positive; this means triangles retain
 * their winding, and inverse-transpose normals remain well-defined.
 */
function makeTransform(instance:Instance){
  const [sx,sy,sz]=instance.scale;
  const [rx,ry,rz]=instance.rotation.map(v=>v*Math.PI/180);
  const [sinX,cosX]=[Math.sin(rx),Math.cos(rx)];
  const [sinY,cosY]=[Math.sin(ry),Math.cos(ry)];
  const [sinZ,cosZ]=[Math.sin(rz),Math.cos(rz)];
  const rotate=(x:number,y:number,z:number):Vec3=>{
    const a=y*cosX-z*sinX,b=y*sinX+z*cosX;
    const c=x*cosY+b*sinY,d=-x*sinY+b*cosY;
    return [c*cosZ-a*sinZ,c*sinZ+a*cosZ,d];
  };
  return {
    point:(point:Vec3):Vec3=>{
      const [x,y,z]=rotate(point[0]*sx,point[1]*sy,point[2]*sz);
      return [Math.fround(x+instance.position[0]),
        Math.fround(y+instance.position[1]),
        Math.fround(z+instance.position[2])];
    },
    normal:(normal:Vec3):Vec3=>{
      const [x,y,z]=rotate(normal[0]/sx,normal[1]/sy,normal[2]/sz);
      const length=Math.hypot(x,y,z);
      return length>1e-10?[x/length,y/length,z/length]:[0,1,0];
    }
  };
}
function meshBounds(parts:MeshPart[]):MeshResult['bounds']{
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
function mergeBounds(results:MeshResult['bounds'][]):MeshResult['bounds']{
  let min:Vec3|null=null,max:Vec3|null=null;
  for(const bounds of results){
    if(!bounds)continue;
    if(!min){min=[...bounds.min];max=[...bounds.max];continue;}
    for(let axis=0;axis<3;axis++){
      min[axis]=Math.min(min[axis],bounds.min[axis]);
      max![axis]=Math.max(max![axis],bounds.max[axis]);
    }
  }
  return min?{min,max:max!}:null;
}
function transformedAabb(template:Template,instance:Instance):MeshResult['bounds']{
  const {min,max}=template.bounds;
  const transform=makeTransform(instance);
  const points:Vec3[]=[];
  for(const x of [min[0],max[0]])
    for(const y of [min[1],max[1]])
      for(const z of [min[2],max[2]])points.push(transform.point([x,y,z]));
  return {
    min:[0,1,2].map(axis=>Math.min(...points.map(p=>p[axis]))) as Vec3,
    max:[0,1,2].map(axis=>Math.max(...points.map(p=>p[axis]))) as Vec3
  };
}

export function transformNativeMesh(template:MeshPart,instance:Instance):MeshPart{
  const {point,normal}=makeTransform(instance);
  const positions:number[]=[],normals:number[]=[];
  for(let i=0;i+2<template.positions.length;i+=3){
    positions.push(...point([template.positions[i],template.positions[i+1],
      template.positions[i+2]]));
    normals.push(...normal([template.normals[i],template.normals[i+1],
      template.normals[i+2]]));
  }
  return {
    id:instance.id,name:instance.name,color:instance.color,
    positions,normals,indices:template.indices
  };
}

/** Primitive-only fast path. A definition is tessellated by Rust ONCE,
 * independently of how many scene instances reference it. GPU clients use
 * compact templates directly; traditional mesh/GLB exports expand transforms
 * without re-running the Rust tessellator.
 *
 * Boolean features, source links, B-rep shells and architectural components
 * are deliberately excluded until their world-space semantics can be shared
 * safely. Callers must fall back to the normal verified MeshCache for those.
 */
export class NativeTemplateCache{
  private templates=new Map<string,Template>();
  private bytes=0;
  private world=new Map<string,World>();
  private worldBytes=0;
  readonly counters={generated:0,reused:0};

  clear(){
    this.templates.clear();this.bytes=0;this.world.clear();this.worldBytes=0;
  }
  get size(){return this.templates.size;}
  get usedBytes(){return this.bytes;}
  get worldSize(){return this.world.size;}
  get worldUsedBytes(){return this.worldBytes;}

  eligible(branch:InstanceBranch){
    const {document}=branch;
    if(document.features.sources.length||document.features.booleans.length||
      document.shells?.length)return false;
    const world=materializeSharedObjects(document);
    const byId=new Map(world.map(node=>[node.id,node]));
    return document.scene.every(scene=>{
        const definition=document.geometry.find(item=>item.id===scene.geometryId);
        const resolved=byId.get(scene.id)!;
        return definition!==undefined&&eligibleKinds.has(definition.kind)&&
          !(definition.params.bevel && definition.params.bevel>0)&&
          // Curved meshes with closed periodic seams can have different
          // f32 weld positions after world rotations/non-uniform scaling.
          // The Rust path remains authoritative for those transformations.
          (!['sphere','torus'].includes(definition.kind)||
            (resolved.rotation.every(value=>value===0)&&
              resolved.scale.every(value=>value===1)));
      });
  }
  plan(branch:InstanceBranch):Compact|null{
    if(!this.eligible(branch))return null;
    const {document}=branch;
    const objects=materializeSharedObjects(document);
    const byId=new Map(objects.map(object=>[object.id,object]));
    const generation=kernelSignature();
    const required=new Map<string,ModelObject>();
    const instances:Instance[]=[];
    for(const node of document.scene){
      if(!node.visible)continue;
      const obj=byId.get(node.id)!;
      const key=createHash('sha256')
        .update(generation)
        .update(JSON.stringify({kind:obj.kind,params:obj.params}))
        .digest('hex');
      if(!required.has(key))required.set(key,obj);
      instances.push({
        id:node.id,templateId:key,name:node.name,color:node.color,
        position:[...obj.position],rotation:[...obj.rotation],scale:[...obj.scale]
      });
    }
    if(required.size>MAX_TEMPLATES)return null;
    const misses:ModelObject[]=[];
    for(const [key,obj] of required){
      if(this.templates.has(key))continue;
      misses.push({
        ...structuredClone(obj),id:key,
        name:'local-template',color:'#ffffff',visible:true,
        position:[0,0,0],rotation:[0,0,0],scale:[1,1,1],modifiers:[]
      });
    }
    const pending:Template[]=[];
    if(misses.length){
      const result=meshForEvaluated(misses);
      const byTemplate=new Map(result.parts.map(part=>[part.id,part]));
      for(const obj of misses){
        const part=byTemplate.get(obj.id);
        if(!part)throw new Error('Rust 未生成本地模板网格：'+obj.kind);
        const bounds=meshBounds([part]);
        if(!bounds)throw new Error('Rust 本地模板网格无边界');
        const bytes=(part.positions.length+part.normals.length+
          part.indices.length)*4;
        if(bytes>MAX_BYTES)throw new Error('实例模板网格超出内存上限');
        pending.push({id:obj.id,part,bounds,bytes});
      }
    }
    const newById=new Map(pending.map(item=>[item.id,item]));
    const requiredBytes=[...required.keys()].reduce((sum,key)=>
      sum+(this.templates.get(key)??newById.get(key)!).bytes,0);
    if(requiredBytes>MAX_BYTES)return null;
    // Preserve all templates needed by this render. LRU eviction can only
    // remove unrelated content; otherwise a cold miss near the cache limit
    // would accidentally evict another template used in the same scene.
    for(const template of pending){
      while(this.templates.size>=MAX_TEMPLATES||
        this.bytes+template.bytes>MAX_BYTES){
        const victim=[...this.templates.keys()].find(key=>!required.has(key));
        if(!victim)throw new Error('原生模板缓存无法分配请求的几何集合');
        const removed=this.templates.get(victim)!;
        this.templates.delete(victim);this.bytes-=removed.bytes;
      }
      this.templates.set(template.id,template);
      this.bytes+=template.bytes;
    }
    // Retouch entries only after all misses are inserted. This is LRU and
    // does not allow unbounded allocations across repeated scene revisions.
    const templateParts:Array<{id:string;part:MeshPart}>=[];
    for(const key of required.keys()){
      const entry=this.templates.get(key);
      if(!entry)throw new Error('所需的实例模板已被缓存驱逐');
      this.templates.delete(key);this.templates.set(key,entry);
      templateParts.push({id:key,part:entry.part});
    }
    const bounds=mergeBounds(instances.map(instance=>
      transformedAabb(this.templates.get(instance.templateId)!,instance)));
    const triangles=instances.reduce((total,instance)=>
      total+this.templates.get(instance.templateId)!.part.indices.length/3,0);
    this.counters.generated+=misses.length;
    this.counters.reused+=required.size-misses.length;
    return {
      mode:'instanced',revision:document.metadata.revision,
      templates:templateParts,instances,triangles,bounds,
      generatedTemplates:misses.length,reusedTemplates:required.size-misses.length
    };
  }
  render(branch:InstanceBranch):{
    mesh:MeshResult;quality:MeshQualityReport;stats:MeshEvaluationStats
  }|null{
    const start=performance.now();
    const plan=this.plan(branch);
    if(!plan)return null;
    const templates=new Map(plan.templates.map(item=>[item.id,item.part]));
    const byId=new Map(materializeSharedObjects(branch.document).map(item=>[item.id,item]));
    const entries:World[]=[];
    const generated:string[]=[],reused:string[]=[];
    for(const instance of plan.instances){
      const key=createHash('sha256').update(JSON.stringify(instance)).digest('hex');
      let entry=this.world.get(key);
      if(entry){
        this.world.delete(key);this.world.set(key,entry);
        reused.push(instance.id);
      }else{
        const part=transformNativeMesh(templates.get(instance.templateId)!,instance);
        const bounds=meshBounds([part]);
        const quality=analyzeMesh({
          parts:[part],triangles:part.indices.length/3,bounds
        },[byId.get(instance.id)!]);
        const bytes=(part.positions.length+part.normals.length+
          part.indices.length)*4;
        entry={part,quality,bounds,bytes};
        generated.push(instance.id);
        if(bytes<=MAX_WORLD_BYTES){
          while(this.world.size>=MAX_WORLD_ENTRIES||
            this.worldBytes+bytes>MAX_WORLD_BYTES){
            const oldest=this.world.keys().next().value;
            if(!oldest)break;
            const removed=this.world.get(oldest)!;
            this.world.delete(oldest);
            this.worldBytes-=removed.bytes;
          }
          this.world.set(key,entry);
          this.worldBytes+=bytes;
        }
      }
      entries.push(entry);
    }
    const parts=entries.map(entry=>entry.part);
    const mesh:MeshResult={
      parts,triangles:plan.triangles,
      bounds:mergeBounds(entries.map(entry=>entry.bounds))
    };
    const quality=aggregateMeshQuality(entries.map(entry=>entry.quality));
    return {mesh,quality,stats:{
      generated,reused,
      triangles:plan.triangles,
      durationMs:Math.round((performance.now()-start)*100)/100
    }};
  }
}
