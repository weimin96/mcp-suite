import {isDeepStrictEqual} from 'node:util';
import {z} from 'zod';
import type {InstanceBranch,ModelObject,Project,RevisionFieldValue,RevisionObjectChange,RevisionObjectComparison} from '@modra/shared';

const revision=z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const digest=z.string().regex(/^[a-f0-9]{64}$/);
export const comparisonInput={
  source:z.enum(['v1','v2']),fromRevision:revision,toRevision:revision,
  fromDigest:digest.optional(),toDigest:digest.optional(),
  offset:z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
  limit:z.number().int().min(1).max(30).default(15)
};
const input=z.object(comparisonInput);
export type ComparisonInput=z.infer<typeof input>;
export function validateComparison(value:unknown):ComparisonInput{
  const args=input.parse(value);
  if(args.source==='v2'&&(!args.fromDigest||!args.toDigest))
    throw new Error('比较原生版本须使用分支历史中的两个 SHA-256 摘要');
  return args;
}
type Snapshot={digest:string;project:Project;native?:InstanceBranch};

function compact(value:unknown):RevisionFieldValue{
  if(value===undefined||value===null)return null;
  if(typeof value==='number'||typeof value==='boolean')return value;
  if(typeof value==='string')return value.length<=120?value:value.slice(0,119)+'…';
  if(Array.isArray(value)){
    if(value.length<=4&&value.every(v=>typeof v==='number'||typeof v==='string'&&v.length<=64))return value;
    return {collection:'array',count:value.length};
  }
  return {collection:'object',count:Object.keys(value).length};
}
function scene(snapshot:Snapshot){
  const bindings=new Map(snapshot.native?.document.scene.map(node=>[node.id,node.geometryId]));
  const groups=new Map<string,string[]>();
  for(const group of snapshot.project.groups??[])for(const id of group.objectIds){
    const list=groups.get(id)??[];list.push(group.id);groups.set(id,list);
  }
  return new Map(snapshot.project.objects.map(object=>[object.id,{
    object,geometryId:bindings.get(object.id)??object.id,groupIds:(groups.get(object.id)??[]).sort()
  }]));
}
type SceneObject=ReturnType<typeof scene> extends Map<string,infer O>?O:never;
function fields(row:SceneObject){
  const flat=new Map<string,unknown>([['geometryId',row.geometryId],['groupIds',row.groupIds]]);
  for(const [key,value] of Object.entries(row.object)){
    if(key==='id')continue;
    // All primitive/tower parameters are scalar; other nested fields may contain
    // thousands of control points. Compare their content, only summarize it.
    if((key==='params'||key==='tower')&&value!=null&&typeof value==='object'&&!Array.isArray(value)){
      for(const [k,v] of Object.entries(value))flat.set(key+'.'+k,v);
    }else flat.set(key,value);
  }
  return flat;
}
const label=(o:ModelObject)=>({id:o.id,name:o.name,kind:o.kind});
export function compareSnapshots(args:ComparisonInput,before:Snapshot,after:Snapshot):RevisionObjectComparison|null{
  if(args.fromDigest&&args.fromDigest!==before.digest||args.toDigest&&args.toDigest!==after.digest)return null;
  const a=scene(before),b=scene(after),counts={added:0,removed:0,modified:0,unchanged:0};
  const items:RevisionObjectChange[]=[];let total=0;
  for(const id of [...new Set([...a.keys(),...b.keys()])].sort()){
    const old=a.get(id),now=b.get(id);
    let item:RevisionObjectChange;
    if(!old&&now)item={...label(now.object),status:'added',fields:[]};
    else if(old&&!now)item={...label(old.object),status:'removed',fields:[]};
    else if(old&&now){
      const x=fields(old),y=fields(now),changes:RevisionObjectChange['fields']=[];
      for(const field of [...new Set([...x.keys(),...y.keys()])].sort()){
        if(!isDeepStrictEqual(x.get(field),y.get(field)))
          changes.push({field,before:compact(x.get(field)),after:compact(y.get(field))});
      }
      if(!changes.length){counts.unchanged++;continue;}
      item={...label(now.object),status:'modified',fields:changes};
    }else continue;
    counts[item.status]++;
    if(total>=args.offset&&items.length<args.limit)items.push(item);
    total++;
  }
  return {projectId:before.project.id,source:args.source,fromRevision:args.fromRevision,toRevision:args.toRevision,
    fromDigest:before.digest,toDigest:after.digest,counts,offset:args.offset,
    nextOffset:args.offset+items.length<total?args.offset+items.length:null,items};
}
