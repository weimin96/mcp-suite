import type {
  FeatureGraph,FeatureGraphEdge,FeatureGraphNode,FeatureGraphStep,
  FeatureRebuildPlan,GeometrySourceFeature,ModelDocument,ModelObject,PrimitiveKind,Project
} from '@modra/shared';
import {normalizeProject,sourceFeaturesOf} from './model-document.js';

/** Canonical dependency descriptors used by validation, evaluation, and
 * inspection. Keep these semantics in one place: the scene and geometry
 * outputs are derived, rather than storing competing feature graphs.
 */
export function objectDependencies(object:ModelObject):FeatureGraphEdge[]{
  const to=object.id;
  return [
    ...sourceFeaturesOf(object).map(sourceEdge),
    ...(object.modifiers?.map(feature=>({
      from:feature.toolId,to,role:'boolean' as const,featureId:feature.id,
      enabled:feature.enabled!==false
    }))??[])
  ];
}
function sourceEdge(link:GeometrySourceFeature):FeatureGraphEdge{
  return link.type==='loft'?
    {from:link.sourceId,to:link.targetId,role:'loft',
      index:link.index,height:link.height}:
    {from:link.sourceId,to:link.targetId,role:link.type};
}

const curveKinds=new Set<PrimitiveKind>(['polyline','spline','nurbsCurve']);
const solidKinds=new Set<PrimitiveKind>([
  'box','cylinder','cone','sphere','tube','torus','extrusion','revolve','loft','sweep'
]);
function outputOf(kind:PrimitiveKind):FeatureGraphNode['output']{
  if(kind==='latticeTower')return 'assembly';
  if(kind==='nurbsSurface')return 'surface';
  if(kind==='profile')return 'profile';
  return curveKinds.has(kind)?'curve':solidKinds.has(kind)?'solid':'assembly';
}

/** The graph is derived in O(V+E), with deterministic ordering independent of
 * hash-map iteration. Cycles report an actionable chain of object names.
 * These are object-level dependencies; feature steps additionally retain
 * stable feature IDs and their sequential order on each Boolean target.
 */
export function buildFeatureGraph(project:Project,scope:'project'|'geometry'='project'):FeatureGraph{
  return buildFeatureGraphFromDocument(normalizeProject(project),scope);
}
export function buildFeatureGraphFromDocument(document:ModelDocument,
  scope:'project'|'geometry'='project'):FeatureGraph{
  const geometries=new Map(document.geometry.map(geometry=>[geometry.id,geometry]));
  if(geometries.size!==document.geometry.length)throw new Error('存在重复的几何定义 ID');
  const byId=new Map(document.scene.map(scene=>[
    scene.id,geometries.get(scene.geometryId)
  ]));
  if(byId.size!==document.scene.length)throw new Error('存在重复的对象 ID');
  const allIds=new Set(byId.keys());
  const tools=new Set(document.features.booleans.map(step=>step.toolId));
  const steps:FeatureGraphStep[]=document.features.booleans.map(step=>({
    id:step.id,type:'boolean',operation:step.operation,
    targetId:step.targetId,toolId:step.toolId,index:step.index,
    enabled:step.enabled!==false
  }));
  const sources=new Map<string,FeatureGraphEdge[]>();
  const booleans=new Map<string,FeatureGraphEdge[]>();
  for(const link of document.features.sources){
    const list=sources.get(link.targetId)??[];
    list.push(sourceEdge(link));sources.set(link.targetId,list);
  }
  for(const step of document.features.booleans){
    const list=booleans.get(step.targetId)??[];
    list.push({from:step.toolId,to:step.targetId,role:'boolean',
      featureId:step.id,enabled:step.enabled!==false});
    booleans.set(step.targetId,list);
  }
  const edges:FeatureGraphEdge[]=document.scene.flatMap(node=>[
    ...(sources.get(node.id)??[]),...(booleans.get(node.id)??[])
  ]);
  const nodes:FeatureGraphNode[]=document.scene.map(node=>{
    const definition=geometries.get(node.geometryId);
    if(!definition)throw new Error('场景节点引用的几何定义不存在：'+node.geometryId);
    return {
      id:node.id,name:node.name,kind:definition.kind,entity:'object',
      output:outputOf(definition.kind),visible:node.visible,
      role:tools.has(node.id)?'boolean_tool':'model'
    };
  });
  // Local mesh jobs often contain only the target and its active cutters.
  // The persisted B-rep assembly is *not* part of that isolated job; only
  // full-project graph inspection/validation must resolve shell members.
  for(const shell of scope==='project'?(document.shells??[]):[]){
    if(allIds.has(shell.id))throw new Error('B-rep 壳体 ID 与对象或其他壳体重复');
    allIds.add(shell.id);
    nodes.push({id:shell.id,name:shell.name,kind:'brepShell',entity:'shell',
      output:'shell',visible:true,role:'shell'});
    for(const surfaceId of shell.objectIds){
      edges.push({from:surfaceId,to:shell.id,role:'surface'});
    }
  }
  const byName=new Map(nodes.map(node=>[node.id,node.name]));
  const dependencies=new Map(nodes.map(node=>[node.id,[] as string[]]));
  for(const edge of edges){
    const source=byId.get(edge.from);
    if(!source){
      throw new Error('几何引用不存在：「'+(byName.get(edge.to)??edge.to)+'」→ '+edge.from);
    }
    if(edge.role==='profile'||edge.role==='loft'){
      if(source.kind!=='profile')throw new Error(
        '“'+(byName.get(edge.to)??edge.to)+'”引用了错误的几何源类型：'+
        (byName.get(source.id)??source.id));
    }else if(edge.role==='path'){
      if(!['polyline','spline'].includes(source.kind))throw new Error(
        '“'+(byName.get(edge.to)??edge.to)+'”引用了错误的几何源类型：'+
        (byName.get(source.id)??source.id));
    }else if(edge.role==='surface'){
      if(source.kind!=='nurbsSurface')throw new Error('B-rep 壳体只能引用已有的 NURBS 曲面');
    }
    dependencies.get(edge.to)!.push(edge.from);
  }
  const state=new Map<string,0|1|2>();
  const stack:string[]=[];
  const order:string[]=[];
  const visit=(id:string):void=>{
    const current=state.get(id)??0;
    if(current===2)return;
    if(current===1){
      const begin=stack.indexOf(id);
      const cycle=[...stack.slice(begin),id].map(entry=>byName.get(entry)??entry);
      throw new Error('几何依赖存在循环引用：'+cycle.join(' → '));
    }
    state.set(id,1);stack.push(id);
    for(const source of dependencies.get(id)??[])visit(source);
    stack.pop();state.set(id,2);order.push(id);
  };
  for(const node of nodes)visit(node.id);
  const roots=nodes.filter(node=>!(dependencies.get(node.id)?.length)).map(node=>node.id);
  return {projectId:document.metadata.id,revision:document.metadata.revision,
    nodes,edges,order,roots,steps};
}

/** Transitive impact is a graph query rather than a second bespoke invalidation
 * algorithm. It captures Boolean cutters, linked profiles/paths/loft sections,
 * and shell groups. Affected IDs are returned in topological rebuild order.
 */
export function affectedFeatures(graph:FeatureGraph,changedIds:readonly string[]):FeatureRebuildPlan{
  const ids=new Set(graph.nodes.map(node=>node.id));
  for(const id of changedIds){
    if(!ids.has(id))throw new Error('特征图中不存在需要分析的对象：'+id);
  }
  const downstream=new Map<string,string[]>();
  for(const edge of graph.edges){
    if(edge.role==='boolean'&&edge.enabled===false)continue;
    const list=downstream.get(edge.from)??[];
    list.push(edge.to);
    downstream.set(edge.from,list);
  }
  const seen=new Set(changedIds);
  const pending=[...changedIds];
  while(pending.length){
    const id=pending.shift()!;
    for(const next of downstream.get(id)??[]){
      if(!seen.has(next)){seen.add(next);pending.push(next);}
    }
  }
  const shells=new Set(graph.nodes.filter(node=>node.entity==='shell').map(node=>node.id));
  const affected=graph.order.filter(id=>seen.has(id)&&!shells.has(id));
  return {
    changed:[...new Set(changedIds)],
    affected,affectedShells:graph.order.filter(id=>seen.has(id)&&shells.has(id)),
    unaffected:graph.order.filter(id=>!seen.has(id)&&!shells.has(id)),
    affectedSteps:graph.steps.filter(step=>seen.has(step.targetId)).map(step=>step.id)
  };
}

/** Calculates meaningful source changes between two compatible snapshots.
 * It is diagnostic, not a replacement for the output-level content cache.
 * Reorders, new and removed objects count as edits; deleting a reference
 * causes its former consumers to be rechecked as well.
 */
export function planFeatureRebuild(before:Project,after:Project):FeatureRebuildPlan{
  if(before.id!==after.id)throw new Error('不能比较不同项目的特征图');
  const previous=new Map(before.objects.map(o=>[o.id,JSON.stringify(o)]));
  const next=new Map(after.objects.map(o=>[o.id,JSON.stringify(o)]));
  const changed=[...new Set([...previous.keys(),...next.keys()])]
    .filter(id=>previous.get(id)!==next.get(id));
  // Evaluate both directions, since removal of a previous reference may
  // invalidate a consumer even if it has disappeared in the new snapshot.
  const oldGraph=buildFeatureGraph(before);
  const newGraph=buildFeatureGraph(after);
  const oldChanged=changed.filter(id=>oldGraph.nodes.some(node=>node.id===id));
  const newChanged=changed.filter(id=>newGraph.nodes.some(node=>node.id===id));
  const oldImpact=affectedFeatures(oldGraph,oldChanged);
  const newImpact=affectedFeatures(newGraph,newChanged);
  const affected=new Set([...oldImpact.affected,...newImpact.affected]);
  const affectedShells=new Set<string>();
  const originalShells=new Map((before.brepShells??[]).map(s=>[s.id,JSON.stringify(s)]));
  const revisedShells=new Map((after.brepShells??[]).map(s=>[s.id,JSON.stringify(s)]));
  for(const id of new Set([...originalShells.keys(),...revisedShells.keys()])){
    if(originalShells.get(id)!==revisedShells.get(id))affectedShells.add(id);
  }
  for(const shell of [...oldImpact.affectedShells,...newImpact.affectedShells])
    affectedShells.add(shell);
  const current=new Set(newGraph.nodes.filter(node=>node.entity==='object').map(node=>node.id));
  const knownShells=[...new Set([...oldGraph.order,...newGraph.order])]
    .filter(id=>affectedShells.has(id));
  return {
    changed,affected:newGraph.order.filter(id=>affected.has(id)&&current.has(id)),
    affectedShells:knownShells,
    unaffected:newGraph.order.filter(id=>current.has(id)&&!affected.has(id)),
    affectedSteps:newGraph.steps.filter(step=>affected.has(step.targetId)).map(step=>step.id)
  };
}
