import type {
  GeometryDefinition,InstanceCommand,ModelDocument,ModelObject,PrimitiveParams,Vec3
} from '@modra/shared';
import {planBooleanAddition} from './booleanPreviewPlan';

/** The portable Rust kernel accepts a deliberately small world-space scene.
 * The preview planner never changes document semantics: it projects the
 * server's already materialized world objects, which keeps group transforms,
 * shared geometry and feature ownership authoritative on the server.
 */
export const maxNativePreviewObjects=16;
const maxModifiers=4;
const maxInputBytes=256*1024;
const portableKinds:ReadonlySet<string>=new Set([
  'box','sphere','cylinder','cone','tube','torus'
]);
const parameterKeys:ReadonlySet<string>=new Set([
  'width','depth','height','radius','topRadius','innerRadius','segments','bevel'
]);
const booleanOperations:ReadonlySet<string>=new Set(['subtract','union','intersect']);
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const colorPattern=/^#[0-9a-fA-F]{6}$/;

export type NativeV2PreviewKind='geometry_update'|'scene_update'|'add_boolean';

export type NativeV2PreviewPlan={
  projectId:string;
  /** The server revision the authoritative document and objects came from. */
  baseRevision:number;
  kind:NativeV2PreviewKind;
  /** Scene IDs whose presentation or geometry changes in this projection. */
  affectedObjectIds:string[];
  /** Full authoritative world objects with only the previewed edit applied. */
  objects:ModelObject[];
  /** Bounded portable-kernel request. Never persisted or sent to the server. */
  request:{version:1;scene:{objects:ModelObject[]}};
};

type Projection={
  geometryById:Map<string,GeometryDefinition>;
  geometryIdBySceneId:Map<string,string>;
};

const isRecord=(value:unknown):value is Record<string,unknown>=>
  typeof value==='object'&&value!==null&&!Array.isArray(value);

function finite(value:unknown,minimum=-10000,maximum=10000){
  return typeof value==='number'&&Number.isFinite(value)&&
    value>=minimum&&value<=maximum;
}
function finiteVec(value:unknown,scale=false):value is Vec3{
  if(!Array.isArray(value)||value.length!==3)return false;
  return value.every(part=>finite(part,scale?0:-10000,scale?1000:10000))&&
    (!scale||value.every(part=>part>0));
}
function sameParams(left:PrimitiveParams,right:PrimitiveParams){
  return (['width','depth','height','radius','topRadius','innerRadius','segments'] as const)
    .every(key=>left[key]===right[key])&&(left.bevel??0)===(right.bevel??0);
}
/** Intersect the server's persisted parameter constraints with the portable
 * kernel bounds, so an accepted plan cannot preview a value the server would
 * reject before writing. */
function validParams(params:unknown):params is PrimitiveParams{
  if(!isRecord(params))return false;
  if(Object.keys(params).some(key=>!parameterKeys.has(key)))return false;
  for(const key of ['width','depth','height','radius','innerRadius'] as const){
    const value=params[key];
    if(!finite(value)||(value as number)<=0)return false;
  }
  if(!finite(params.topRadius,0)||!Number.isInteger(params.segments)||
    (params.segments as number)<6||(params.segments as number)>128)return false;
  if(params.bevel!==undefined&&(!finite(params.bevel,0)||(params.bevel as number)<0))
    return false;
  return true;
}
function definedKeys(value:Record<string,unknown>){
  return Object.keys(value).filter(key=>value[key]!==undefined);
}

/** The document and the Web renderer projection are read in one snapshot.
 * Reject any mismatch instead of silently previewing a different revision or
 * a partial/ambiguous document. */
function projectDocument(document:ModelDocument,objects:ModelObject[],
  projectId:string,revision:number):Projection|undefined{
  if(document?.schemaVersion!==2||document.metadata?.id!==projectId||
    document.metadata.revision!==revision||!Number.isSafeInteger(revision)||revision<1)
    return;
  if(!document.features||!Array.isArray(document.features.sources)||
    !Array.isArray(document.features.booleans))return;
  // B-rep shells and live profile/path/loft sources are outside the portable
  // kernel. Their world-space effects cannot be reconstructed here.
  if(document.shells?.length||document.features.sources.length)return;
  if(!Array.isArray(document.scene)||!Array.isArray(document.geometry)||
    !Array.isArray(objects)||document.scene.length>maxNativePreviewObjects||
    objects.length!==document.scene.length)return;
  const sceneIds=new Set<string>();
  const geometryIdBySceneId=new Map<string,string>();
  for(const node of document.scene){
    if(!node||typeof node.id!=='string'||!uuid.test(node.id)||sceneIds.has(node.id)||
      typeof node.geometryId!=='string')return;
    sceneIds.add(node.id);
    geometryIdBySceneId.set(node.id,node.geometryId);
  }
  const geometryIds=new Set<string>();
  const geometryById=new Map<string,GeometryDefinition>();
  const referenced=new Set<string>();
  for(const definition of document.geometry){
    if(!definition||typeof definition.id!=='string'||!uuid.test(definition.id)||
      geometryIds.has(definition.id))return;
    if(definition.type!=='primitive'||!portableKinds.has(definition.kind)||
      !validParams(definition.params))return;
    geometryIds.add(definition.id);
    geometryById.set(definition.id,definition);
  }
  for(const sceneId of sceneIds){
    const geometryId=geometryIdBySceneId.get(sceneId)!;
    if(!geometryById.has(geometryId))return;
    referenced.add(geometryId);
  }
  if(referenced.size!==geometryById.size)return;
  const objectsById=new Map<string,ModelObject>();
  for(const object of objects){
    if(!object||typeof object.id!=='string'||!uuid.test(object.id)||
      objectsById.has(object.id)||!sceneIds.has(object.id))return;
    const definition=geometryById.get(geometryIdBySceneId.get(object.id)!);
    if(!definition||definition.kind!==object.kind||
      !sameParams(definition.params,object.params)||
      !portableKinds.has(object.kind)||object.profileRef||object.pathRef||
      object.loftRefs?.length)return;
    objectsById.set(object.id,object);
  }
  if(objectsById.size!==sceneIds.size)return;
  return {geometryById,geometryIdBySceneId};
}

/** Mirror only the portable kernel's published mesh-input bounds and the
 * server's persisted object bounds. Domain validation still belongs to the
 * server command that follows. */
function validPortableObjects(objects:ModelObject[]){
  if(objects.length>maxNativePreviewObjects)return false;
  const byId=new Map(objects.map(object=>[object.id,object]));
  if(byId.size!==objects.length)return false;
  const featureIds=new Set<string>();
  const tools=new Set<string>();
  let expensive=0;
  for(const object of objects){
    if(typeof object.id!=='string'||!uuid.test(object.id)||
      typeof object.name!=='string'||!object.name.trim()||object.name.length>80||
      !portableKinds.has(object.kind)||!validParams(object.params)||
      !finiteVec(object.position)||!finiteVec(object.rotation)||
      !finiteVec(object.scale,true)||typeof object.color!=='string'||
      !colorPattern.test(object.color)||typeof object.visible!=='boolean')return false;
    const modifiers=object.modifiers??[];
    if(modifiers.length>maxModifiers)return false;
    if(modifiers.some(modifier=>modifier.enabled!==undefined&&
      typeof modifier.enabled!=='boolean'))return false;
    if(modifiers.some(modifier=>modifier.enabled!==false)||
      object.kind==='box'&&(object.params.bevel??0)>0)expensive++;
    for(const modifier of modifiers){
      if(!modifier||typeof modifier.id!=='string'||!uuid.test(modifier.id)||
        !uuid.test(modifier.toolId)||!booleanOperations.has(modifier.operation)||
        featureIds.has(modifier.id)||modifier.toolId===object.id||
        tools.has(modifier.toolId))return false;
      const tool=byId.get(modifier.toolId);
      if(!tool||tool.modifiers?.length)return false;
      featureIds.add(modifier.id);
      tools.add(modifier.toolId);
    }
  }
  return expensive<=1;
}

function portableObject(object:ModelObject):ModelObject{
  const modifiers=object.modifiers?.map(modifier=>({
    id:modifier.id,toolId:modifier.toolId,operation:modifier.operation,
    ...(modifier.enabled!==undefined?{enabled:modifier.enabled}:{})
  }));
  // Send exactly the kernel's documented fields. Compatibility fields such as
  // an unused NURBS or tower payload must not inflate the bounded request.
  return {
    id:object.id,name:object.name,kind:object.kind,
    params:structuredClone(object.params),
    position:[...object.position] as Vec3,rotation:[...object.rotation] as Vec3,
    scale:[...object.scale] as Vec3,color:object.color,visible:object.visible,
    ...(modifiers!==undefined?{modifiers}:{})
  };
}

function finish(kind:NativeV2PreviewKind,projectId:string,revision:number,
  affectedObjectIds:string[],objects:ModelObject[]):NativeV2PreviewPlan|undefined{
  if(!validPortableObjects(objects))return;
  const request={version:1 as const,
    scene:{objects:objects.map(portableObject)}};
  if(new TextEncoder().encode(JSON.stringify(request)).length>maxInputBytes)return;
  return {projectId,baseRevision:revision,kind,affectedObjectIds,
    objects:objects.map(object=>structuredClone(object)),request};
}

type ScenePatch=Extract<InstanceCommand,{op:'scene_update'}>['patch'];
function validScenePatch(patch:ScenePatch){
  const keys=definedKeys(patch as Record<string,unknown>);
  if(!keys.length||keys.some(key=>!['name','position','rotation','scale','color','visible']
    .includes(key)))return false;
  if(patch.name!==undefined&&(typeof patch.name!=='string'||!patch.name.trim()||
    patch.name.length>80))return false;
  if(patch.position!==undefined&&!finiteVec(patch.position))return false;
  if(patch.rotation!==undefined&&!finiteVec(patch.rotation))return false;
  if(patch.scale!==undefined&&!finiteVec(patch.scale,true))return false;
  if(patch.color!==undefined&&(typeof patch.color!=='string'||
    !colorPattern.test(patch.color)))return false;
  if(patch.visible!==undefined&&typeof patch.visible!=='boolean')return false;
  return true;
}

/**
 * Builds one bounded temporary preview from the current v2 command. It keeps
 * every scene object (including hidden Boolean tools), applies the edit only
 * to the authoritative world projection, and rejects any case whose
 * world-space or feature semantics the portable kernel cannot reproduce.
 * Returning undefined means "use the server result only"; it is never a
 * promise that the preview is unavailable forever.
 */
export function planNativeV2Preview({projectId,document,objects,commands,revision}:{
  projectId:string;
  revision:number;
  document:ModelDocument;
  /** Authoritative `api.native.objects` world projection at the same revision. */
  objects:ModelObject[];
  commands:InstanceCommand[];
}):NativeV2PreviewPlan|undefined{
  if(commands.length!==1)return;
  const projection=projectDocument(document,objects,projectId,revision);
  if(!projection)return;
  const command=commands[0];
  if(command.op==='geometry_update'){
    if(!isRecord(command.patch))return;
    const keys=definedKeys(command.patch);
    if(keys.length!==1||keys[0]!=='params')return;
    const params=command.patch.params;
    if(!validParams(params))return;
    const definition=projection.geometryById.get(command.geometryId);
    if(!definition)return;
    const linkedIds=document.scene
      .filter(node=>node.geometryId===command.geometryId)
      .map(node=>node.id);
    if(!linkedIds.length)return;
    const linked=new Set(linkedIds);
    if(objects.every(object=>!linked.has(object.id)||
      sameParams(object.params,params)))return;
    // Shared geometry semantics: every linked instance receives the edited
    // definition, while every other scene object keeps its own projection.
    const projected=objects.map(object=>linked.has(object.id)?
      {...structuredClone(object),params:structuredClone(params)}:
      structuredClone(object));
    return finish('geometry_update',projectId,revision,linkedIds,projected);
  }
  if(command.op==='scene_update'){
    if(!isRecord(command.patch)||!validScenePatch(command.patch))return;
    const target=objects.find(object=>object.id===command.id);
    if(!target)return;
    // Boolean cutters are stored in world space and move with their target.
    // Reconstructing that ownership here would duplicate feature semantics.
    if(document.features.booleans.some(step=>
      step.targetId===command.id||step.toolId===command.id))return;
    const keys=definedKeys(command.patch as Record<string,unknown>);
    if(keys.every(key=>key==='name'))return;
    const projected=objects.map(object=>object.id===command.id?{
      ...structuredClone(object),
      ...structuredClone(command.patch)
    }:structuredClone(object));
    return finish('scene_update',projectId,revision,[command.id],projected);
  }
  if(command.op==='add_boolean'){
    if(!uuid.test(command.featureId)||!uuid.test(command.targetId)||
      !uuid.test(command.toolId)||!booleanOperations.has(command.operation))return;
    const projected=planBooleanAddition(objects,command);
    if(!projected)return;
    return finish('add_boolean',projectId,revision,[command.targetId],projected);
  }
  return;
}
