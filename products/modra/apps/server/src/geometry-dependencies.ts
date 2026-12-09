import type {LoftSection,ModelDocument,ModelObject,Project} from '@modra/shared';
import {buildFeatureGraphFromDocument,objectDependencies} from './feature-graph.js';
import {materializeObjects,normalizeProject} from './model-document.js';

/** The canonical project keeps stable IDs and editable source coordinates.
 * Only this evaluator substitutes linked geometry, immediately before mesh
 * generation. Source transforms never leak into a consumer's local frame.
 */
export type EvaluatedObject=ModelObject & {pathMode?:'spline'};

export function dependencyIds(object:ModelObject):string[]{
  return objectDependencies(object).map(edge=>edge.from);
}

export function evaluateGeometry(project:Project):EvaluatedObject[]{
  return evaluateDocument(normalizeProject(project));
}

/** Resolve source geometry from v2 feature definitions, not optional fields
 * mixed into a scene node. This is the kernel's compatibility boundary:
 * materialize only the final evaluated legacy object payload for Rust.
 * Source transforms stay in their own SceneNode and cannot leak into the
 * local control points of their consumers.
 */
export function evaluateDocument(document:ModelDocument):EvaluatedObject[]{
  buildFeatureGraphFromDocument(document,'geometry');
  const restored=materializeObjects(document);
  const objects=new Map(restored.map(object=>[object.id,object]));
  const sources=new Map<string,typeof document.features.sources>();
  for(const reference of document.features.sources){
    const list=sources.get(reference.targetId)??[];
    list.push(reference);sources.set(reference.targetId,list);
  }
  const source=(consumer:ModelObject,id:string,kinds:ModelObject['kind'][])=>{
    const target=objects.get(id);
    if(!target)throw new Error(`“${consumer.name}”的几何引用不存在：${id}`);
    if(!kinds.includes(target.kind))
      throw new Error(`“${consumer.name}”引用了错误的几何源类型：${target.name}`);
    return target;
  };
  return restored.map(object=>{
    const evaluated:EvaluatedObject={...object};
    const links=sources.get(object.id)??[];
    for(const link of links.filter(item=>item.type==='profile')){
      const profile=source(object,link.sourceId,['profile']);
      if(!profile.sketch)throw new Error('关联的封闭截面缺少轮廓');
      evaluated.sketch=structuredClone(profile.sketch);
    }
    for(const link of links.filter(item=>item.type==='path')){
      const path=source(object,link.sourceId,['polyline','spline']);
      if(!path.path)throw new Error('关联曲线缺少控制点');
      evaluated.path=structuredClone(path.path);
      evaluated.pathMode=path.kind==='spline'?'spline':undefined;
    }
    const loft=links.filter(item=>item.type==='loft');
    if(loft.length){
      evaluated.sections=loft.sort((a,b)=>a.index-b.index)
        .map(({sourceId,height}):LoftSection=>{
        const profile=source(object,sourceId,['profile']);
        if(!profile.sketch)throw new Error('放样引用的截面缺少轮廓');
        return {height,points:structuredClone(profile.sketch)};
      });
    }
    return evaluated;
  });
}
