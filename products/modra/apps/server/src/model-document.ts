import type {
  GeometryCompatibilityFields,GeometryDefinition,GeometrySourceFeature,
  ModelDocument,ModelObject,PrimitiveKind,Project,SceneNode
} from '@modra/shared';
import {worldScene} from './native-group-transform.js';

/** Lossless boundary adapter for persisted v1 snapshots. Geometry, features
 * and scene data have independent runtime ownership; storage and external
 * commands keep their existing stable format until a versioned migration. */
const geometryFields=[
  'sketch','sketchHoles','sketchConstraints','path','sections',
  'nurbsCurve','nurbsSurface','tower','towerTemplate','towerLayers','towerFloorOverrides'
] as const;
type GeometryField=(typeof geometryFields)[number];
const fieldsFor:Record<GeometryDefinition['type'],readonly GeometryField[]>={
  primitive:[],sketch:['sketch','sketchHoles','sketchConstraints','path'],
  path:['path'],loft:['sections'],nurbs_curve:['nurbsCurve'],
  nurbs_surface:['nurbsSurface'],
  tower:['tower','towerTemplate','towerLayers','towerFloorOverrides']
};
const types:Record<PrimitiveKind,GeometryDefinition['type']>={
  box:'primitive',cylinder:'primitive',sphere:'primitive',cone:'primitive',
  tube:'primitive',torus:'primitive',
  extrusion:'sketch',profile:'sketch',revolve:'sketch',sweep:'sketch',
  polyline:'path',spline:'path',loft:'loft',
  nurbsCurve:'nurbs_curve',nurbsSurface:'nurbs_surface',latticeTower:'tower'
};
const propertyPresent=(value:object,key:string)=>Object.prototype.hasOwnProperty.call(value,key);
const supplied=(source:ModelObject,fields:readonly GeometryField[])=>{
  const result:GeometryCompatibilityFields={};
  for(const field of fields){
    if(propertyPresent(source,field)){
      // Preserve even explicitly empty legacy arrays, without aliasing them.
      Object.assign(result,{[field]:structuredClone(source[field])});
    }
  }
  return result;
};

/** Source links are features, not geometric control points. Both the storage
 * adapter and legacy delete checks consume the same extraction rules. */
export function sourceFeaturesOf(object:ModelObject):GeometrySourceFeature[]{
  return [
    ...(object.profileRef?[{type:'profile' as const,targetId:object.id,
      sourceId:object.profileRef}]:[]),
    ...(object.pathRef?[{type:'path' as const,targetId:object.id,
      sourceId:object.pathRef}]:[]),
    ...(object.loftRefs?.map((source,index)=>({
      type:'loft' as const,targetId:object.id,sourceId:source.profileId,
      index,height:source.height
    }))??[])
  ];
}
export function partitionGeometryObject(object:ModelObject):GeometryDefinition{
  const type=types[object.kind];
  const relevant=new Set(fieldsFor[type]);
  const properties=supplied(object,fieldsFor[type]);
  const compatible=supplied(object,geometryFields.filter(field=>!relevant.has(field)));
  return {
    id:object.id,kind:object.kind,type,params:structuredClone(object.params),
    ...properties,
    ...(Object.keys(compatible).length?{compatibility:compatible}:{})
  } as GeometryDefinition;
}

/** One canonical partitioning path for both normalization and structural
 * commands. No scene mutation may silently create a second geometry owner. */
export function appendModelObject(document:ModelDocument,object:ModelObject):void{
  if(document.scene.some(node=>node.id===object.id)||
    document.geometry.some(geometry=>geometry.id===object.id))
    throw new Error('对象 ID 已存在');
  document.geometry.push(partitionGeometryObject(object));
  document.scene.push({
    id:object.id,geometryId:object.id,name:object.name,
    position:structuredClone(object.position),rotation:structuredClone(object.rotation),
    scale:structuredClone(object.scale),color:object.color,visible:object.visible
  });
  document.features.sources.push(...sourceFeaturesOf(object));
  if(propertyPresent(object,'modifiers'))
    document.features.modifierListOwners.push(object.id);
  for(const [index,feature] of (object.modifiers??[]).entries()){
    document.features.booleans.push({
      type:'boolean',id:feature.id,targetId:object.id,toolId:feature.toolId,
      operation:feature.operation,index,
      ...(propertyPresent(feature,'enabled')?{enabled:feature.enabled}:{})
    });
  }
}

export function normalizeProject(project:Project):ModelDocument{
  const {objects,groups,brepShells,...metadata}=structuredClone(project);
  const document:ModelDocument={
    schemaVersion:2,metadata,geometry:[],scene:[],
    features:{sources:[],booleans:[],modifierListOwners:[]},
    ...(groups!==undefined?{groups}:{}),
    ...(brepShells!==undefined?{shells:brepShells}:{})
  };
  for(const object of objects)appendModelObject(document,object);
  return document;
}

/** Convert the normalized document back into the established Rust/REST shape.
 * Strict identity checks prevent a partial v2 document from losing features.
 * Shared geometry instances are not yet representable in a v1 snapshot.
 */
export function materializeObjects(document:ModelDocument):ModelObject[]{
  return expandDocumentObjects(document,false);
}

/** Native v2 scenes may share one geometry definition between multiple
 * independently named/transformed scene nodes. The legacy adapter remains
 * strict, so it can never silently flatten a shared project into v1 history.
 * Expansion here is an ephemeral Rust/mesh input, not persisted duplication.
 */
export function materializeSharedObjects(document:ModelDocument):ModelObject[]{
  return expandDocumentObjects(document,true);
}

function expandDocumentObjects(document:ModelDocument,allowShared:boolean):ModelObject[]{
  if(document.schemaVersion!==2)throw new Error('不支持的模型文档版本');
  if(!allowShared&&Object.keys(document.groupTransforms??{}).length)
    throw new Error('旧项目格式无法保存分组局部变换');
  const world=allowShared&&document.groupTransforms?
    worldScene(document):undefined;
  const geometry=new Map(document.geometry.map(item=>[item.id,item]));
  const sceneIds=new Set<string>();
  if(geometry.size!==document.geometry.length||
    (!allowShared&&document.scene.length!==geometry.size))
    throw new Error('模型文档的几何定义与场景节点数量不一致');
  const modifiers=new Map<string,ModelObject['modifiers']>();
  for(const owner of document.features.modifierListOwners){
    if(modifiers.has(owner))throw new Error('布尔特征列表所有者重复');
    modifiers.set(owner,[]);
  }
  const stepsByOwner=new Map<string,typeof document.features.booleans>();
  const featureIds=new Set<string>();
  const allSceneIds=new Set(document.scene.map(node=>node.id));
  if(allSceneIds.size!==document.scene.length)
    throw new Error('场景节点 ID 重复');
  for(const step of document.features.booleans){
    if(featureIds.has(step.id))throw new Error('布尔特征 ID 重复');
    featureIds.add(step.id);
    const steps=stepsByOwner.get(step.targetId)??[];
    steps.push(step);stepsByOwner.set(step.targetId,steps);
  }
  for(const [owner,steps] of stepsByOwner){
    // Native v2 feature targets are SceneNode IDs, NOT GeometryDefinition
    // IDs. Linked instances must retain independent ordered CSG histories.
    if(!allSceneIds.has(owner))throw new Error('布尔特征引用的目标对象不存在');
    if(!modifiers.has(owner))modifiers.set(owner,[]);
    steps.sort((a,b)=>a.index-b.index);
    if(steps.some((item,index)=>item.index!==index))
      throw new Error('布尔特征顺序必须从零连续递增');
    modifiers.set(owner,steps.map(step=>({
      id:step.id,toolId:step.toolId,operation:step.operation,
      ...(propertyPresent(step,'enabled')?{enabled:step.enabled}:{})
    })));
  }
  const links=new Map<string,GeometrySourceFeature[]>();
  for(const source of document.features.sources){
    const list=links.get(source.targetId)??[];
    list.push(source);links.set(source.targetId,list);
  }
  const records=document.scene.map(node=>{
    if(sceneIds.has(node.id))throw new Error('场景节点 ID 重复');
    sceneIds.add(node.id);
    const definition=geometry.get(node.geometryId);
    if(!definition)throw new Error('场景节点引用的几何定义不存在：'+node.geometryId);
    if(types[definition.kind]!==definition.type)
      throw new Error('几何类型与定义不一致：'+definition.kind);
    if(!allowShared&&node.id!==node.geometryId)
      throw new Error('旧项目格式不支持多个场景实例共享几何定义');
    const {id:_,kind,type,params,compatibility,...localFields}=definition;
    const object:ModelObject={
      id:node.id,name:node.name,kind,params:structuredClone(params),
      position:structuredClone(world?.get(node.id)?.position??node.position),
      rotation:structuredClone(world?.get(node.id)?.rotation??node.rotation),
      scale:structuredClone(world?.get(node.id)?.scale??node.scale),
      color:node.color,visible:node.visible,
      ...structuredClone(localFields),...structuredClone(compatibility??{})
    };
    if(modifiers.has(node.id))object.modifiers=structuredClone(modifiers.get(node.id));
    const sources=links.get(node.id)??[];
    const profile=sources.filter(item=>item.type==='profile');
    const path=sources.filter(item=>item.type==='path');
    const loft=sources.filter(item=>item.type==='loft');
    if(profile.length>1||path.length>1)throw new Error('同一对象不能重复引用同类几何源');
    if(profile[0])object.profileRef=profile[0].sourceId;
    if(path[0])object.pathRef=path[0].sourceId;
    if(loft.length){
      const sorted=loft.sort((a,b)=>a.index-b.index);
      if(sorted.some((source,index)=>source.index!==index))
        throw new Error('放样源截面顺序无效');
      object.loftRefs=sorted.map(source=>({
        profileId:source.sourceId,height:source.height
      }));
    }
    return object;
  });
  const referenced=new Set(document.scene.map(node=>node.geometryId));
  for(const item of document.geometry){
    if(!referenced.has(item.id))throw new Error('未使用的几何定义：'+item.id);
  }
  for(const owner of modifiers.keys()){
    if(!sceneIds.has(owner))throw new Error('布尔特征列表引用了不存在的场景对象');
  }
  for(const source of document.features.sources){
    if(!sceneIds.has(source.targetId)||!sceneIds.has(source.sourceId))
      throw new Error('几何特征引用了不存在的对象');
  }
  for(const step of document.features.booleans){
    if(!sceneIds.has(step.toolId))throw new Error('布尔工具对象不存在');
  }
  return records;
}

export function restoreLegacyProject(document:ModelDocument):Project{
  return {
    ...structuredClone(document.metadata),objects:materializeObjects(document),
    ...(document.groups!==undefined?{groups:structuredClone(document.groups)}:{}),
    ...(document.shells!==undefined?{brepShells:structuredClone(document.shells)}:{})
  };
}
