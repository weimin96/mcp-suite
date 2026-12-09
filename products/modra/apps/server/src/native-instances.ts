import {asNativeStructuralCommand,nativeStructuralOperations,
  type GeometryDefinition,type InstanceCommand,type InstanceBranch,
  type ModelCommand,type ModelDocument,type ModelObject,type NativeStructuralCommand,
  type Project
} from '@modra/shared';
import {materializeSharedObjects,normalizeProject,partitionGeometryObject} from './model-document.js';
import {mutateModelDocument} from './model-document-commands.js';
import {verifyProject} from './domain.js';
import {buildSceneHierarchy} from './scene-hierarchy.js';
import {buildFeatureGraphFromDocument} from './feature-graph.js';
import {z} from 'zod';
import {objectSchema,commandSchema} from './domain.js';
import {
  initializeGroup,localScenePatch,removeGroupPreservingWorld,
  validateGroupTransforms,worldScene
} from './native-group-transform.js';

const id=z.string().uuid();
const vec=z.tuple([z.number().finite(),z.number().finite(),z.number().finite()]);
const name=z.string().trim().min(1).max(80);
const color=z.string().regex(/^#[0-9a-fA-F]{6}$/);
const scenePatch=z.strictObject({
  name:name.optional(),position:vec.optional(),rotation:vec.optional(),
  scale:vec.refine(values=>values.every(v=>v>0&&v<=1000)).optional(),
  color:color.optional(),visible:z.boolean().optional()
});
const geomPatch=objectSchema.pick({
  params:true,sketch:true,sketchHoles:true,sketchConstraints:true,
  path:true,sections:true,nurbsCurve:true,nurbsSurface:true,
  tower:true,towerTemplate:true,towerLayers:true,towerFloorOverrides:true
}).partial();
const sourcePatch=z.strictObject({
  profileRef:id.nullable().optional(),
  pathRef:id.nullable().optional(),
  loftRefs:z.array(z.strictObject({
    profileId:id,height:z.number().finite().min(-100000).max(100000)
  })).min(2).max(8).nullable().optional()
}).refine(p=>Object.values(p).some(v=>v!==undefined),'源引用修改不能为空');
const groupPatch=z.strictObject({
  position:vec.optional(),rotation:vec.optional(),
  scale:z.number().finite().positive().max(1000).optional()
}).refine(value=>Object.values(value).some(v=>v!==undefined),
  '分组变换不能为空');
const nativeStructuralCommands=new Set<string>(nativeStructuralOperations);
/** The v2 direct structure schema reuses the exact existing v1 command field
 * validators. Filter the actual discriminated variants instead of copying
 * their constraints, so MCP/JSON schema advertises only supported direct
 * operations and follows v1 validation changes automatically. */
const structuralOptions=commandSchema.options.filter(option=>
  nativeStructuralCommands.has(option.shape.op.value));
if(structuralOptions.length!==nativeStructuralOperations.length)
  throw new Error('原生 v2 结构命令 schema 与原始结构命令不一致');
const structuralCommandSchema=z.discriminatedUnion('op',structuralOptions as [
  typeof commandSchema.options[number],...typeof commandSchema.options[number][]
]) as z.ZodType<NativeStructuralCommand>;
export const instanceCommandsSchema:z.ZodType<InstanceCommand[]>=z.array(
  z.union([z.discriminatedUnion('op',[
    z.strictObject({op:z.literal('model_command'),command:structuralCommandSchema}),
    z.strictObject({op:z.literal('group_transform'),id,patch:groupPatch}),
    z.strictObject({op:z.literal('source_update'),id,patch:sourcePatch}),
    z.strictObject({op:z.literal('duplicate_independent'),sourceId:id,id,
      name:name.optional(),position:vec.optional()}),
    z.strictObject({op:z.literal('instantiate'),sourceId:id,id,
      name:name.optional(),position:vec.optional(),rotation:vec.optional(),
      scale:scenePatch.shape.scale,color:color.optional(),visible:z.boolean().optional()}),
    z.strictObject({op:z.literal('scene_update'),id,patch:scenePatch}),
    z.strictObject({op:z.literal('geometry_update'),geometryId:id,patch:geomPatch}),
    z.strictObject({op:z.literal('detach'),id,geometryId:id}),
    z.strictObject({op:z.literal('remove_instance'),id})
  ]),structuralCommandSchema])
).min(1).max(80);

/** Versioned native v2 branch. This is intentionally NOT written through the
 * lossy v1 adapter: a linked instance does not duplicate its source geometry
 * in any committed native revision.
 */
export function nativeBranchFromProject(source:Project):InstanceBranch{
  const document=normalizeProject(source);
  document.metadata.revision=1;
  // Imported v1 history refers to a different revision namespace.
  delete document.metadata.undoStack;
  delete document.metadata.redoStack;
  return {format:'modra-native-instances',sourceRevision:source.revision,
    document,history:{undoStack:[],redoStack:[]}};
}

export function validateNativeBranch(branch:InstanceBranch):void{
  if(branch.format!=='modra-native-instances'||
    branch.document?.schemaVersion!==2||
    !Number.isSafeInteger(branch.sourceRevision)||branch.sourceRevision<1)
    throw new Error('原生 v2 分支格式无效');
  if(branch.document.scene.length>200)throw new Error('单项目最多允许 200 个实例对象');
  validateGroupTransforms(branch.document);
  if(branch.history){
    const current=branch.document.metadata.revision;
    for(const stack of [branch.history.undoStack,branch.history.redoStack]){
      if(!Array.isArray(stack)||stack.length>100||
        stack.some(revision=>!Number.isSafeInteger(revision)||revision<1||revision>=current))
        throw new Error('原生实例分支撤销/重做历史无效');
    }
  }
  const projected:Project={
    ...branch.document.metadata,
    objects:materializeSharedObjects(branch.document),
    ...(branch.document.groups!==undefined?{groups:branch.document.groups}:{}),
    ...(branch.document.shells!==undefined?{brepShells:branch.document.shells}:{})
  };
  verifyProject(projected);
  buildFeatureGraphFromDocument(branch.document);
  buildSceneHierarchy(branch.document);
}

const editableGeometry=new Set<string>([
  'params','sketch','sketchHoles','sketchConstraints','path','sections',
  'nurbsCurve','nurbsSurface','tower','towerTemplate','towerLayers','towerFloorOverrides'
]);
const editableScene=new Set(['name','position','rotation','scale','color','visible']);
export function applyInstanceCommands(branch:InstanceBranch,commands:InstanceCommand[]):InstanceBranch{
  if(!commands.length||commands.length>80)throw new Error('原生实例命令数量超出限制');
  const draft=structuredClone(branch);
  const doc=draft.document;
  const scene=(id:string)=>{
    const node=doc.scene.find(item=>item.id===id);
    if(!node)throw new Error('场景实例不存在：'+id);
    return node;
  };
  const definition=(id:string)=>{
    const geometry=doc.geometry.find(item=>item.id===id);
    if(!geometry)throw new Error('几何定义不存在：'+id);
    return geometry;
  };
  const hasBooleanSteps=(id:string)=>
    doc.features.booleans.some(step=>step.targetId===id);
  const isBooleanTool=(id:string)=>
    doc.features.booleans.some(step=>step.toolId===id);
  const cloneSourceLinks=(fromId:string,toId:string)=>{
    // Profile/Path/Loft coordinates are defined in local geometry space.
    // Referencing the SAME source SceneNode is intentional: changing that
    // source must continue to rebuild both the original and its instances.
    doc.features.sources.push(...doc.features.sources
      .filter(link=>link.targetId===fromId)
      .map(link=>({...structuredClone(link),targetId:toId})));
  };
  const applyStructural=(operation:ModelCommand)=>{
    const structural=asNativeStructuralCommand(operation);
    if(structural.op==='group_move'){
      const transform=initializeGroup(doc,structural.id);
      const offset=structural.offset;
      transform.position=transform.position.map((v,i)=>
        v+offset[i]) as [number,number,number];
    }else if(structural.op==='group_remove'){
      removeGroupPreservingWorld(doc,structural.id);
    }else{
      mutateModelDocument(doc,structural);
      if(structural.op==='group_create')
        initializeGroup(doc,structural.id);
    }
  };
  for(const command of commands){
    switch(command.op){
      case 'model_command':
        applyStructural(command.command);
        break;
      case 'add':
      case 'add_boolean':
      case 'remove_boolean':
      case 'set_boolean_enabled':
      case 'move_boolean_feature':
      case 'group_create':
      case 'group_move':
      case 'group_remove':
      case 'shell_create':
      case 'shell_update':
      case 'shell_remove':
      case 'rename_project':
        applyStructural(command);
        break;
      case 'group_transform':{
        const transform=initializeGroup(doc,command.id);
        Object.assign(transform,structuredClone(command.patch));
        break;
      }
      case 'source_update':{
        scene(command.id);
        const {profileRef,pathRef,loftRefs}=command.patch;
        for(const [type,ref] of [
          ['profile',profileRef],['path',pathRef],['loft',loftRefs]
        ] as const){
          if(ref===undefined)continue;
          doc.features.sources=doc.features.sources.filter(source=>
            source.targetId!==command.id||source.type!==type);
          if(ref===null)continue;
          if(type==='loft'){
            for(const [index,entry] of (ref as NonNullable<typeof loftRefs>).entries())
              doc.features.sources.push({type:'loft',targetId:command.id,
                sourceId:entry.profileId,index,height:entry.height});
          }else doc.features.sources.push({
            type,targetId:command.id,sourceId:ref as string
          });
        }
        break;
      }
      case 'instantiate':
      case 'duplicate_independent':{
        if(doc.scene.some(node=>node.id===command.id))
          throw new Error('实例 ID 已存在');
        const original=scene(command.sourceId);
        const sourceWorld=worldScene(doc);
        const origin=sourceWorld.get(original.id)!;
        if(isBooleanTool(origin.id))
          throw new Error('布尔工具由目标实例管理，请复制目标而不是单独复制工具');
        const steps=doc.features.booleans.filter(step=>
          step.targetId===origin.id).sort((a,b)=>a.index-b.index);
        if(doc.scene.length+1+steps.length>200)
          throw new Error('单项目最多允许 200 个实例对象');
        // Boolean cutters are stored in world-space and must follow their
        // owner. Until hierarchical affine transforms are available, linked
        // CSG instances support independent translation only. Rejecting an
        // unsupported rotation/scale is safer than silently misaligning cuts.
        if(command.op==='instantiate'&&steps.length&&(
          (command.rotation&&command.rotation.some((v,i)=>v!==origin.rotation[i]))||
          (command.scale&&command.scale.some((v,i)=>v!==origin.scale[i]))))
          throw new Error('带布尔特征的实例暂不支持改变旋转或缩放，请使用独立平移');
        const position=command.position??[...origin.position];
        const delta=position.map((value,i)=>value-origin.position[i]) as [number,number,number];
        const deepCopy=command.op==='duplicate_independent';
        const copyDefinition=(sourceId:string):string=>{
          if(!deepCopy)return scene(sourceId).geometryId;
          const source=definition(scene(sourceId).geometryId);
          const geometryId=crypto.randomUUID();
          doc.geometry.push({...structuredClone(source),id:geometryId} as GeometryDefinition);
          return geometryId;
        };
        doc.scene.push({
          ...structuredClone(origin),id:command.id,
          geometryId:copyDefinition(origin.id),
          name:command.name??origin.name+(deepCopy?' 副本':' 实例'),
          position:[...position],
          rotation:command.op==='instantiate'?
            command.rotation??[...origin.rotation]:[...origin.rotation],
          scale:command.op==='instantiate'?
            command.scale??[...origin.scale]:[...origin.scale],
          color:command.op==='instantiate'?command.color??origin.color:origin.color,
          visible:command.op==='instantiate'?command.visible??origin.visible:origin.visible
        });
        cloneSourceLinks(origin.id,command.id);
        if(doc.features.modifierListOwners.includes(origin.id))
          doc.features.modifierListOwners.push(command.id);
        for(const step of steps){
          const cutter=sourceWorld.get(step.toolId)!;
          const cutterId=crypto.randomUUID();
          doc.scene.push({
            ...structuredClone(cutter),id:cutterId,name:cutter.name+' 实例',
            geometryId:copyDefinition(cutter.id),
            position:cutter.position.map((v,i)=>v+delta[i]) as [number,number,number]
          });
          cloneSourceLinks(cutter.id,cutterId);
          if(doc.features.modifierListOwners.includes(cutter.id))
            doc.features.modifierListOwners.push(cutterId);
          doc.features.booleans.push({
            ...structuredClone(step),id:crypto.randomUUID(),
            targetId:command.id,toolId:cutterId
          });
        }
        break;
      }
      case 'scene_update':{
        const target=scene(command.id);
        const patch=localScenePatch(doc,command.id,command.patch);
        const differs=(next:readonly number[]|undefined,old:readonly number[])=>
          next?.some((value,i)=>Math.abs(value-old[i])>1e-8)??false;
        if(hasBooleanSteps(command.id)&&(
          differs(patch.rotation,target.rotation)||differs(patch.scale,target.scale)))
          throw new Error('带布尔特征的实例暂不支持改变旋转或缩放，请使用独立平移');
        if(hasBooleanSteps(command.id)&&patch.position){
          const delta=patch.position
            .map((v,i)=>v-target.position[i]) as [number,number,number];
          for(const step of doc.features.booleans.filter(step=>step.targetId===target.id)){
            const cutter=scene(step.toolId);
            cutter.position=cutter.position
              .map((v,i)=>v+delta[i]) as [number,number,number];
          }
        }
        for(const [key,value] of Object.entries(patch)){
          if(!editableScene.has(key)||value===undefined)
            throw new Error('非法场景属性：'+key);
          Object.assign(target,{[key]:structuredClone(value)});
        }
        break;
      }
      case 'geometry_update':{
        const geometry=definition(command.geometryId);
        const linked=doc.scene.filter(node=>node.geometryId===geometry.id)
          .flatMap(node=>doc.features.sources.filter(link=>link.targetId===node.id));
        if(linked.some(link=>
          link.type==='profile'&&(
            command.patch.sketch!==undefined||
            command.patch.sketchHoles!==undefined||
            command.patch.sketchConstraints!==undefined)||
          link.type==='path'&&command.patch.path!==undefined||
          link.type==='loft'&&command.patch.sections!==undefined))
          throw new Error('该共享几何包含实时源引用，请编辑源对象或先解除关联');
        const owner=doc.scene.find(node=>node.geometryId===geometry.id);
        if(!owner)throw new Error('几何定义没有关联的场景对象');
        const existing=materializeSharedObjects(doc).find(obj=>obj.id===owner.id)!;
        for(const [key,value] of Object.entries(command.patch)){
          if(!editableGeometry.has(key)||value===undefined)
            throw new Error('非法几何属性：'+key);
          Object.assign(existing,{[key]:structuredClone(value)});
        }
        const changed=partitionGeometryObject(existing);
        changed.id=geometry.id;
        doc.geometry[doc.geometry.indexOf(geometry)]=changed;
        break;
      }
      case 'detach':{
        const node=scene(command.id);
        if(doc.geometry.some(item=>item.id===command.geometryId))
          throw new Error('独立几何定义 ID 已存在');
        const original=definition(node.geometryId);
        doc.geometry.push({...structuredClone(original),id:command.geometryId} as GeometryDefinition);
        node.geometryId=command.geometryId;
        break;
      }
      case 'remove_instance':{
        scene(command.id);
        if(doc.features.sources.some(item=>
          item.targetId===command.id||item.sourceId===command.id)||
          doc.features.booleans.some(step=>
            step.targetId===command.id||step.toolId===command.id)||
          doc.shells?.some(shell=>shell.objectIds.includes(command.id)))
          throw new Error('实例仍被特征或 B-rep 壳体引用');
        // A two-member group would become a singleton and be auto-removed.
        // Bake both members to world space before losing the parent frame.
        for(const group of (doc.groups??[]).filter(group=>
          group.objectIds.includes(command.id)&&group.objectIds.length<=2))
          removeGroupPreservingWorld(doc,group.id);
        doc.scene=doc.scene.filter(node=>node.id!==command.id);
        doc.features.modifierListOwners=doc.features.modifierListOwners.filter(id=>id!==command.id);
        doc.groups=doc.groups?.map(group=>({
          ...group,objectIds:group.objectIds.filter(id=>id!==command.id)
        })).filter(group=>group.objectIds.length>=2);
        const used=new Set(doc.scene.map(node=>node.geometryId));
        doc.geometry=doc.geometry.filter(item=>used.has(item.id));
        break;
      }
    }
  }
  // Versions are assigned only when the candidate passes every cross-object
  // and Rust-geometry invariant, before the repository publishes its head.
  validateNativeBranch(draft);
  return draft;
}
