import {booleanOperations,createObject} from '@modra/shared';
import {z} from 'zod';
import {commandSchema,objectSchema} from './domain.js';
import type {ScopedModraService} from './worker-commands.js';

const alias=z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,31}$/);
const reference=z.union([objectSchema.shape.id,z.strictObject({alias})]);
const [,update,remove]=commandSchema.options;
const stepSchema=z.discriminatedUnion('op',[
  z.strictObject({
    op:z.literal('add'),alias,
    kind:objectSchema.shape.kind,name:objectSchema.shape.name.optional(),
    position:objectSchema.shape.position.optional(),
    params:objectSchema.shape.params.partial().optional()
  }),
  update.extend({id:reference}).refine(({patch})=>Object.keys(patch).length>0,'至少提供一个需要修改的字段'),
  remove.extend({id:reference}),
  z.strictObject({
    op:z.literal('boolean'),targetId:reference,toolId:reference,
    operation:z.enum(booleanOperations)
  })
]);

export const modelExecuteInput={
  mode:z.enum(['preview','commit']).default('preview'),
  commands:z.array(stepSchema).min(1).max(80)
};

export async function modelExecute(service:ScopedModraService,projectId:string,baseRevision:number,
  {commands,mode}:z.infer<z.ZodObject<typeof modelExecuteInput>>){
  const aliases=new Map<string,string>();
  const changedIds=new Set<string>();
  const featureIds:string[]=[];
  const resolve=(ref:z.infer<typeof reference>)=>{
    if(typeof ref==='string')return ref;
    const id=aliases.get(ref.alias);
    if(!id)throw new Error('未知对象别名：'+ref.alias);
    return id;
  };
  const compiled=commands.map((step):z.infer<typeof commandSchema>=>{
    switch(step.op){
      case 'add':{
        if(aliases.has(step.alias))throw new Error('重复对象别名：'+step.alias);
        const object=createObject(step.kind,step.name);
        Object.assign(object.params,step.params);
        if(step.position)object.position=step.position;
        aliases.set(step.alias,object.id);
        changedIds.add(object.id);
        return {op:'add',object};
      }
      case 'update':
      case 'remove':{
        const id=resolve(step.id);
        changedIds.add(id);
        return {...step,id};
      }
      case 'boolean':{
        const targetId=resolve(step.targetId);
        const toolId=resolve(step.toolId);
        const featureId=crypto.randomUUID();
        changedIds.add(targetId);
        changedIds.add(toolId);
        featureIds.push(featureId);
        return {op:'add_boolean',targetId,toolId,featureId,operation:step.operation};
      }
    }
  });
  // Commit the same candidate that was validated, reporting its quality even
  // if another request advances the head immediately after the commit.
  const preview=await service.preview(projectId,baseRevision,compiled);
  const {valid,selfIntersectionComplete,issues}=preview.quality;
  const summary={projectId,baseRevision,mode,aliases:Object.fromEntries(aliases),
    changedIds:[...changedIds],featureIds,quality:{valid,selfIntersectionComplete,issueCount:issues.length}};
  if(mode==='preview')return {...summary,previewId:preview.previewId};
  const project=await service.commit(projectId,baseRevision,'mcp',{previewId:preview.previewId});
  return {...summary,revision:project.revision};
}
