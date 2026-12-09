import type {ModelCommand,ModelDocument,ModelObject} from '@modra/shared';
import {appendModelObject,materializeObjects,partitionGeometryObject} from './model-document.js';

/** ModelDocument is the only mutable owner for scene attributes, geometric
 * definitions and feature references. This is a transaction on a private
 * draft: a failed edit never changes the caller's document.
 *
 * All command state changes live here. Domain validation and sketch-constraint
 * solving remain at the existing compatibility boundary.
 */
type DocumentCommand=ModelCommand;

const sceneFields=new Set(['name','position','rotation','scale','color','visible']);
const geometryFields=new Set([
  'params','sketch','sketchHoles','sketchConstraints','path','sections',
  'nurbsCurve','nurbsSurface','tower','towerTemplate','towerLayers','towerFloorOverrides'
]);

export function editModelDocument(document:ModelDocument,command:DocumentCommand):ModelDocument{
  const draft=structuredClone(document);
  mutateModelDocument(draft,command);
  return draft;
}

/** Apply an already validated command to an exclusively owned draft.
 * For a transaction, callers normalize/clone ONCE and invoke this for each
 * command. Never expose this mutating operation to an external request body.
 */
export function mutateModelDocument(draft:ModelDocument,command:DocumentCommand):void{
  const byId=(id:string)=>{
    const scene=draft.scene.find(node=>node.id===id);
    const definition=draft.geometry.find(item=>item.id===scene?.geometryId);
    if(!scene||!definition)throw new Error('找不到要修改的对象');
    return {scene,definition};
  };
  const duplicateAt=(source:ModelObject,sourceObjects:ReadonlyMap<string,ModelObject>,
    newId:string,offset:[number,number,number])=>{
    if(draft.scene.some(node=>node.id===newId))throw new Error('新对象 ID 已存在');
    const modifiers=source.modifiers??[];
    if(draft.scene.length+1+modifiers.length>200)
      throw new Error('单项目最多允许 200 个对象');
    const move=(point:[number,number,number]):[number,number,number]=>
      point.map((v,i)=>v+offset[i]) as [number,number,number];
    const clone:ModelObject={
      ...structuredClone(source),id:newId,name:source.name+' 副本',
      position:move(source.position),modifiers:[]
    };
    for(const modifier of modifiers){
      const tool=sourceObjects.get(modifier.toolId);
      if(!tool)throw new Error('布尔工具不存在');
      const copiedTool:ModelObject={
        ...structuredClone(tool),id:crypto.randomUUID(),name:tool.name+' 副本',
        position:move(tool.position),modifiers:[]
      };
      clone.modifiers!.push({
        id:crypto.randomUUID(),operation:modifier.operation,toolId:copiedTool.id,
        ...(modifier.enabled===false?{enabled:false}:{})
      });
      appendModelObject(draft,copiedTool);
    }
    appendModelObject(draft,clone);
  };
  switch(command.op){
    case 'add':
      appendModelObject(draft,command.object);
      break;
    case 'update':{
      const {scene,definition}=byId(command.id);
      const current=materializeObjects(draft).find(item=>item.id===command.id)!;
      if(current.profileRef&&'sketch' in command.patch&&command.patch.profileRef!==null)
        throw new Error('对象引用外部截面，请编辑源截面或先解除关联');
      if(current.pathRef&&'path' in command.patch&&command.patch.pathRef!==null)
        throw new Error('对象引用外部曲线，请编辑源曲线或先解除关联');
      if(current.loftRefs&&'sections' in command.patch&&command.patch.loftRefs!==null)
        throw new Error('对象引用外部放样截面，请先解除关联');
      const shape=structuredClone(current);
      for(const [key,value] of Object.entries(command.patch)){
        if(key==='profileRef'||key==='pathRef'||key==='loftRefs')continue;
        if(sceneFields.has(key))Object.assign(scene,{[key]:structuredClone(value)});
        else if(geometryFields.has(key))Object.assign(shape,{[key]:structuredClone(value)});
        else throw new Error('不支持的对象修改字段：'+key);
      }
      draft.geometry[draft.geometry.findIndex(item=>item.id===definition.id)]=
        partitionGeometryObject(shape);
      for(const [type,key] of [
        ['profile','profileRef'],['path','pathRef'],['loft','loftRefs']
      ] as const){
        const value=command.patch[key];
        if(value===undefined)continue;
        draft.features.sources=draft.features.sources.filter(source=>
          source.targetId!==command.id||source.type!==type);
        if(value===null)continue;
        if(type==='loft'){
          for(const [index,reference] of (value as NonNullable<ModelObject['loftRefs']>).entries())
            draft.features.sources.push({type:'loft',targetId:command.id,
              sourceId:reference.profileId,height:reference.height,index});
        }else draft.features.sources.push({
          type,targetId:command.id,sourceId:value as string
        });
      }
      break;
    }
    case 'add_boolean':{
      byId(command.targetId);byId(command.toolId);
      if(command.targetId===command.toolId)
        throw new Error('不能用自身进行布尔运算');
      if(!draft.features.modifierListOwners.includes(command.targetId))
        draft.features.modifierListOwners.push(command.targetId);
      const index=draft.features.booleans.filter(step=>step.targetId===command.targetId).length;
      draft.features.booleans.push({
        type:'boolean',id:command.featureId,toolId:command.toolId,
        targetId:command.targetId,operation:command.operation,index
      });
      break;
    }
    case 'remove_boolean':{
      byId(command.targetId);
      const count=draft.features.booleans.length;
      draft.features.booleans=draft.features.booleans.filter(step=>
        !(step.targetId===command.targetId&&step.id===command.featureId));
      if(draft.features.booleans.length===count)throw new Error('布尔特征不存在');
      // Removal has always preserved a present, possibly empty modifiers[].
      for(const [index,feature] of draft.features.booleans
        .filter(step=>step.targetId===command.targetId).entries())feature.index=index;
      break;
    }
    case 'set_boolean_enabled':{
      const feature=draft.features.booleans.find(step=>
        step.targetId===command.targetId&&step.id===command.featureId);
      if(!feature)throw new Error('布尔特征不存在');
      if(command.enabled)delete feature.enabled;
      else feature.enabled=false;
      break;
    }
    case 'move_boolean_feature':{
      const features=draft.features.booleans
        .filter(step=>step.targetId===command.targetId)
        .sort((a,b)=>a.index-b.index);
      const index=features.findIndex(feature=>feature.id===command.featureId);
      if(index<0)throw new Error('布尔特征不存在');
      const next=index+(command.direction==='up'?-1:1);
      if(next<0||next>=features.length)
        throw new Error('布尔特征已经位于此方向的边界');
      features[index].index=next;
      features[next].index=index;
      break;
    }
    case 'remove':{
      byId(command.id);
      if(draft.features.booleans.some(step=>step.toolId===command.id))
        throw new Error('此对象被布尔特征引用，请先删除相关布尔特征');
      if(draft.features.sources.some(link=>link.sourceId===command.id&&link.targetId!==command.id))
        throw new Error('此对象被参数化特征引用，请先解除相关几何关联');
      if(draft.shells?.some(shell=>shell.objectIds.includes(command.id)))
        throw new Error('此曲面被 B-rep 壳体引用，请先删除或修改壳体');
      draft.scene=draft.scene.filter(node=>node.id!==command.id);
      draft.geometry=draft.geometry.filter(definition=>definition.id!==command.id);
      draft.features.sources=draft.features.sources.filter(link=>link.targetId!==command.id);
      draft.features.booleans=draft.features.booleans.filter(step=>step.targetId!==command.id);
      draft.features.modifierListOwners=draft.features.modifierListOwners.filter(id=>id!==command.id);
      draft.groups=(draft.groups??[]).map(group=>({
        ...group,objectIds:group.objectIds.filter(member=>member!==command.id)
      })).filter(group=>group.objectIds.length>=2);
      break;
    }
    case 'duplicate':{
      const sourceObjects=new Map(materializeObjects(draft).map(item=>[item.id,item]));
      const source=sourceObjects.get(command.id);
      if(!source)throw new Error('找不到要复制的对象');
      duplicateAt(source,sourceObjects,command.newId,[15,0,0]);
      break;
    }
    case 'array':{
      const sourceObjects=new Map(materializeObjects(draft).map(item=>[item.id,item]));
      const source=sourceObjects.get(command.id);
      if(!source)throw new Error('阵列源对象不存在');
      if(command.offset.every(value=>value===0))throw new Error('阵列间距不能全部为零');
      for(let i=1;i<=command.count;i++)
        duplicateAt(source,sourceObjects,crypto.randomUUID(),
          command.offset.map(v=>v*i) as [number,number,number]);
      break;
    }
    case 'group_create':{
      draft.groups??=[];
      if(draft.groups.some(group=>group.id===command.id))throw new Error('分组 ID 已存在');
      if(new Set(command.objectIds).size!==command.objectIds.length)
        throw new Error('分组成员重复');
      draft.groups.push({id:command.id,name:command.name,objectIds:[...command.objectIds]});
      break;
    }
    case 'group_move':{
      const group=draft.groups?.find(item=>item.id===command.id);
      if(!group)throw new Error('分组不存在');
      const moved=new Set(group.objectIds);
      for(const id of group.objectIds){
        for(const step of draft.features.booleans.filter(step=>step.targetId===id))
          moved.add(step.toolId);
      }
      for(const node of draft.scene.filter(node=>moved.has(node.id)))
        node.position=node.position.map((value,i)=>value+command.offset[i]) as [number,number,number];
      break;
    }
    case 'group_remove':{
      const before=draft.groups?.length??0;
      draft.groups=draft.groups?.filter(group=>group.id!==command.id)??[];
      if(draft.groups.length===before)throw new Error('分组不存在');
      break;
    }
    case 'shell_create':{
      draft.shells??=[];
      if(draft.shells.some(shell=>shell.id===command.shell.id))
        throw new Error('B-rep 壳体 ID 已存在');
      draft.shells.push(structuredClone(command.shell));
      break;
    }
    case 'shell_update':{
      const shell=draft.shells?.find(item=>item.id===command.id);
      if(!shell)throw new Error('B-rep 壳体不存在');
      Object.assign(shell,structuredClone(command.patch));
      break;
    }
    case 'shell_remove':{
      const before=draft.shells?.length??0;
      draft.shells=draft.shells?.filter(item=>item.id!==command.id)??[];
      if(draft.shells.length===before)throw new Error('B-rep 壳体不存在');
      break;
    }
    case 'rename_project':
      draft.metadata.name=command.name;
      break;
  }
}
