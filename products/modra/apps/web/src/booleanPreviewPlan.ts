import type {BooleanOperation,ModelCommand,ModelObject,Project} from '@modra/shared';

type AddBoolean=Extract<ModelCommand,{op:'add_boolean'}>;

const portableSolidKinds:ReadonlySet<string>=new Set(['box','sphere','cylinder','cone','tube','torus']);
const maxObjects=16;
const maxModifiers=4;

function supportsPortableSolid(object:ModelObject){
  return portableSolidKinds.has(object.kind)&&!object.profileRef&&!object.pathRef&&!object.loftRefs?.length;
}

/** The portable kernel remeshes at most one Boolean-bearing or beveled-box
 * object per request, even when the other modifiers are disabled. */
function expensiveObject(object:ModelObject){
  return (object.modifiers??[]).some(modifier=>modifier.enabled!==false)||
    (object.kind==='box'&&(object.params.bevel??0)>0);
}

/**
 * Applies one Boolean feature to a complete world-space scene projection.
 * The v1 dialog and the v2 workbench both use this exact mesh-level rule:
 * retain every object, append only the new feature to the target, and keep
 * referenced tools because the kernel hides them throughout, including tools
 * of disabled features. No input object or project is mutated.
 */
export function planBooleanAddition(objects:ModelObject[],
  feature:{targetId:string;toolId:string;operation:BooleanOperation;featureId:string}
):ModelObject[]|undefined{
  if(objects.length>maxObjects)return;
  const byId=new Map<string,ModelObject>();
  for(const object of objects){
    if(byId.has(object.id))return;
    byId.set(object.id,object);
  }
  const target=byId.get(feature.targetId);
  const tool=byId.get(feature.toolId);
  if(!target||!tool||target.id===tool.id||!target.visible)return;

  // Mirror the server's project invariants: tools exist, are separate
  // standalone objects, and each tool and feature ID belongs to one feature.
  const usedTools=new Set<string>();
  const featureIds=new Set<string>();
  for(const object of objects){
    if(!supportsPortableSolid(object))return;
    const modifiers=object.modifiers??[];
    if(modifiers.length>maxModifiers)return;
    for(const modifier of modifiers){
      const modifierTool=byId.get(modifier.toolId);
      if(!modifierTool||modifierTool.id===object.id||modifierTool.modifiers?.length)return;
      if(usedTools.has(modifier.toolId)||featureIds.has(modifier.id))return;
      usedTools.add(modifier.toolId);
      featureIds.add(modifier.id);
    }
  }
  if(usedTools.has(target.id)||usedTools.has(tool.id))return;
  if(tool.modifiers?.length||featureIds.has(feature.featureId))return;
  if((target.modifiers?.length??0)>=maxModifiers)return;

  const projected=objects.map(object=>object===target?{
    ...object,
    modifiers:[...(object.modifiers??[]),{
      id:feature.featureId,toolId:feature.toolId,operation:feature.operation
    }]
  }:object);
  if(projected.filter(expensiveObject).length>1)return;
  return projected;
}

/**
 * Projects the dialog's intent onto a complete scene for the portable kernel.
 * It accepts either the legacy new-tool pair or a Boolean using an existing
 * standalone object, and rejects anything the whole-scene kernel would reject.
 *
 * Every original object is retained so IDs, feature order, visibility and
 * disabled modifiers keep their meaning; referenced tools stay in the scene
 * because the kernel hides them, including tools of disabled features. Only
 * the new feature is appended, and no input object or project is mutated.
 */
export function planBooleanPreview(project:Project,commands:ModelCommand[]):ModelObject[]|undefined{
  if(project.brepShells?.length)return;
  let added:ModelObject|undefined;
  let feature:AddBoolean;
  if(commands.length===2){
    const [first,second]=commands;
    if(first.op!=='add'||second.op!=='add_boolean'||second.toolId!==first.object.id)return;
    added=first.object;feature=second;
  }else if(commands.length===1){
    const [only]=commands;
    if(only.op!=='add_boolean')return;
    feature=only;
  }else return;
  const objects=added?[...project.objects,added]:[...project.objects];
  return planBooleanAddition(objects,feature);
}
