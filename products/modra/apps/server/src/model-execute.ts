import {booleanOperations,createObject,primitiveKinds,type InstanceCommand,type MeshQualityReport,
  type ModelCommand,type ModelObject} from '@modra/shared';
import {isDeepStrictEqual} from 'node:util';
import {z} from 'zod';
import {commandSchema,objectSchema} from './domain.js';

const alias=z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,31}$/);
const selector=z.strictObject({
  name:z.string().min(1).max(80).optional(),
  kind:objectSchema.shape.kind.optional(),
  near:z.strictObject({
    position:objectSchema.shape.position,
    radius:z.number().finite().nonnegative()
  }).optional().describe('对象世界坐标原点的欧氏距离上限')
}).refine(value=>Object.keys(value).length>0,'至少提供一个对象选择条件');
const reference=z.union([objectSchema.shape.id,z.strictObject({alias}),z.strictObject({select:selector})]);
const [,update,remove]=commandSchema.options;
const sources={
  profileRef:reference.nullable().optional(),
  pathRef:reference.nullable().optional(),
  loftRefs:z.array(z.strictObject({profileId:reference,
    height:z.number().finite().min(-100000).max(100000)})).min(2).max(8).nullable().optional()
};
const sceneFields=objectSchema.pick({name:true,position:true,rotation:true,scale:true,color:true,visible:true});
const geometryFields=objectSchema.omit({
  id:true,kind:true,modifiers:true,name:true,position:true,rotation:true,scale:true,color:true,visible:true,
  profileRef:true,pathRef:true,loftRefs:true
}).partial();
const nonempty=(value:object)=>Object.keys(value).length>0;
const stepSchema=z.discriminatedUnion('op',[
  z.strictObject({
    op:z.literal('add'),alias,
    kind:objectSchema.shape.kind,name:objectSchema.shape.name.optional(),
    position:objectSchema.shape.position.optional(),
    params:objectSchema.shape.params.partial().optional(),
    geometry:geometryFields.omit({params:true}).optional(),
    ...sources
  }),
  update.extend({id:reference,patch:update.shape.patch.extend(sources).refine(nonempty,'至少提供一个需要修改的字段')}),
  remove.extend({id:reference}),
  z.strictObject({
    op:z.literal('boolean'),targetId:reference,toolId:reference,
    operation:z.enum(booleanOperations)
  }),
  z.strictObject({op:z.literal('instantiate'),sourceId:reference,alias,...sceneFields.partial().shape}),
  z.strictObject({op:z.literal('detach'),id:reference}),
  z.strictObject({op:z.literal('geometry_update'),geometryId:objectSchema.shape.id,
    patch:geometryFields.refine(nonempty,'至少提供一个需要修改的字段')})
]);

export const modelExecuteInput={
  format:z.enum(['v1','v2']).optional().describe('预期权威格式。已知格式时可与版本一同锁定'),
  mode:z.enum(['preview','commit']).default('preview'),
  commands:z.array(stepSchema).min(1).max(80)
};
export const modelExecuteSchema=z.strictObject(modelExecuteInput);
export type ModelExecuteInput=z.infer<typeof modelExecuteSchema>;

type ObjectSummary=Pick<ModelObject,'id'|'name'|'kind'|'position'>;
type SourceRefs=z.infer<z.ZodObject<typeof sources>>;
export function compileModelCommands(commands:ModelExecuteInput['commands'],format:'v1'|'v2',
  objects:readonly ObjectSummary[]){
  const aliases=new Map<string,string>();
  const changedIds=new Set<string>();
  const featureIds:string[]=[];
  const legacy:ModelCommand[]=[];
  const native:InstanceCommand[]=[];
  const resolve=(ref:z.infer<typeof reference>):string=>{
    if(typeof ref==='string')return ref;
    if('alias' in ref){
      const id=aliases.get(ref.alias);
      if(!id)throw new Error('未知对象别名：'+ref.alias);
      return id;
    }
    const {name,kind,near}=ref.select;
    const matches=objects.filter(object=>
      (name===undefined||object.name===name)&&
      (kind===undefined||object.kind===kind)&&
      (!near||Math.hypot(...object.position.map((value,index)=>value-near.position[index]))<=near.radius)
    ).map(object=>object.id).sort();
    if(matches.length===0)throw new Error('对象选择器未匹配：'+JSON.stringify(ref.select));
    if(matches.length>1)throw new Error('对象选择器匹配多个对象：'+matches.join(', '));
    return matches[0];
  };
  const resolveSources=({profileRef,pathRef,loftRefs}:SourceRefs)=>{
    const one=(ref:SourceRefs['profileRef'])=>ref==null?ref:resolve(ref);
    return {
      ...(profileRef!==undefined?{profileRef:one(profileRef)}:{}),
      ...(pathRef!==undefined?{pathRef:one(pathRef)}:{}),
      ...(loftRefs!==undefined?{loftRefs:loftRefs?.map(({profileId,height})=>({profileId:resolve(profileId),height}))??null}:{})
    };
  };
  const bind=(label:string,id:string)=>{
    if(aliases.has(label))throw new Error('重复对象别名：'+label);
    aliases.set(label,id);
    changedIds.add(id);
  };
  const v2Only=(op:string)=>{
    if(format!=='v2')throw new Error(op+' 仅支持 v2 权威模型');
  };
  for(const step of commands){
    switch(step.op){
      case 'add':{
        const object=createObject(step.kind,step.name);
        const {profileRef,pathRef,loftRefs}=resolveSources(step);
        Object.assign(object,step.geometry);
        Object.assign(object.params,step.params);
        if(step.position)object.position=step.position;
        if(profileRef!=null)object.profileRef=profileRef;
        if(pathRef!=null)object.pathRef=pathRef;
        if(loftRefs!=null)object.loftRefs=loftRefs;
        bind(step.alias,object.id);
        const command={op:'add' as const,object};
        legacy.push(command);
        native.push(command);
        break;
      }
      case 'update':{
        const id=resolve(step.id);
        changedIds.add(id);
        const {profileRef,pathRef,loftRefs,...fields}=step.patch;
        const refs=resolveSources({profileRef,pathRef,loftRefs});
        if(format==='v1'){
          legacy.push({op:'update',id,patch:{...fields,...refs}});
          break;
        }
        const {name,position,rotation,scale,color,visible,...geometry}=fields;
        if(nonempty(geometry))throw new Error('v2 几何修改需使用 geometry_update 并指定共享几何 ID');
        const scene=Object.fromEntries(Object.entries({name,position,rotation,scale,color,visible})
          .filter(([,value])=>value!==undefined));
        if(nonempty(scene))native.push({op:'scene_update',id,patch:scene});
        if(nonempty(refs))native.push({op:'source_update',id,patch:refs});
        break;
      }
      case 'remove':{
        const id=resolve(step.id);
        changedIds.add(id);
        legacy.push({op:'remove',id});
        native.push({op:'remove_instance',id});
        break;
      }
      case 'boolean':{
        const targetId=resolve(step.targetId),toolId=resolve(step.toolId);
        const featureId=crypto.randomUUID();
        changedIds.add(targetId);
        changedIds.add(toolId);
        featureIds.push(featureId);
        const command={op:'add_boolean' as const,targetId,toolId,featureId,operation:step.operation};
        legacy.push(command);
        native.push(command);
        break;
      }
      case 'instantiate':{
        v2Only(step.op);
        const {alias:label,sourceId,...fields}=step;
        const id=crypto.randomUUID();
        native.push({...fields,id,sourceId:resolve(sourceId)});
        bind(label,id);
        break;
      }
      case 'detach':{
        v2Only(step.op);
        const id=resolve(step.id);
        changedIds.add(id);
        native.push({op:'detach',id,geometryId:crypto.randomUUID()});
        break;
      }
      case 'geometry_update':
        v2Only(step.op);
        native.push(step);
        break;
    }
  }
  if(native.length>80)throw new Error('展开后最多允许 80 条原生命令');
  return {legacy,native,aliases:Object.fromEntries(aliases),changedIds:[...changedIds],featureIds};
}

export function summarizeQuality({valid,selfIntersectionComplete,issues}:MeshQualityReport){
  const status=selfIntersectionComplete&&valid?'valid':
    issues.some(issue=>issue.severity==='error'&&issue.code!=='self_intersection_incomplete')?'invalid':
      !selfIntersectionComplete?'incomplete':'invalid';
  return {status,valid,selfIntersectionComplete,issueCount:issues.length,
    issues:issues.slice(0,8).map(({code,severity,objectId,count})=>({code,severity,objectId,count}))};
}

export function modelDiff<T extends {id:string}>(before:readonly T[],after:readonly T[]){
  const old=new Map(before.map(item=>[item.id,item]));
  const next=new Set(after.map(item=>item.id));
  return {
    added:after.filter(item=>!old.has(item.id)).map(item=>item.id),
    removed:before.filter(item=>!next.has(item.id)).map(item=>item.id),
    updated:after.filter(item=>old.has(item.id)&&!isDeepStrictEqual(old.get(item.id),item)).map(item=>item.id)
  };
}

export function describeAgentContract(){
  return {
    formats:{
      v1:{operations:['add','update','remove','boolean'],previewId:true},
      v2:{operations:['add','update','remove','boolean','instantiate','detach','geometry_update'],
        previewId:false,updateFields:['scene','sourceReferences']}
    },
    selectors:{type:'object',fields:['name','kind','near'],scope:'baseRevision',distance:'worldOriginEuclidean'},
    kinds:primitiveKinds,maxCommands:80,defaultMode:'preview'
  };
}
