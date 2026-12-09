import type {MeshPart,MeshQualityIssue,MeshQualityReport,MeshResult,ModelObject} from '@modra/shared';
import {detectSelfIntersections} from './self-intersection.js';

type PartMetrics={
  boundaryEdges:number;nonManifoldEdges:number;degenerateTriangles:number;
  selfIntersections:number;selfIntersectionComplete:boolean;issues:MeshQualityIssue[]
};
type Edge={count:number;orientation:number};
const key=(x:number,y:number,z:number)=>[x,y,z].map(n=>Math.round(n*10000)).join(',');
const sq=(p:number[])=>p.reduce((sum,n)=>sum+n*n,0);
const vec=(p:number[],q:number[])=>[p[0]-q[0],p[1]-q[1],p[2]-q[2]];
const cross=(p:number[],q:number[])=>[
  p[1]*q[2]-p[2]*q[1],p[2]*q[0]-p[0]*q[2],p[0]*q[1]-p[1]*q[0]
];
const descriptions:Record<MeshQualityIssue['code'],string>={
  invalid_index:'网格索引越界或顶点/索引数据长度不匹配',
  non_finite:'网格存在 NaN 或 Infinity 坐标或法线',
  degenerate_triangle:'网格存在零面积或退化三角面',
  open_boundary:'网格边界未封闭，可能存在孔洞或开口',
  non_manifold:'同一网格边由超过两个三角面共享',
  inconsistent_winding:'相邻三角面的公共边方向不一致',
  empty_solid:'可见实体未生成任何有效三角面',
  self_intersection:'同一网格存在相互穿透或面重叠的非相邻三角面',
  self_intersection_incomplete:'自交检测达到计算预算，结果为部分检查'
};

/** Meshes use separate vertices for flat faces. Weld positions for incidence
 * checks only; do not mutate positions or normals in the exported geometry.
 * A 1e-4 mm grid agrees with the kernel manifold tests.
 */
function inspectPart(part:MeshPart,owner:ModelObject,closed:boolean):PartMetrics{
  const totals:PartMetrics={
    boundaryEdges:0,nonManifoldEdges:0,degenerateTriangles:0,
    selfIntersections:0,selfIntersectionComplete:true,issues:[]
  };
  const count=new Map<MeshQualityIssue['code'],number>();
  const record=(code:MeshQualityIssue['code'],quantity=1)=>{
    count.set(code,(count.get(code)??0)+quantity);
  };
  if(part.positions.length%3||part.normals.length!==part.positions.length||part.indices.length%3){
    record('invalid_index');
  }
  let nonFinite=false;
  for(const values of [part.positions,part.normals]){
    for(const value of values)if(!Number.isFinite(value)){nonFinite=true;break;}
    if(nonFinite)break;
  }
  if(nonFinite)record('non_finite');
  const edges=new Map<string,Edge>();
  const pts=(index:number):number[]=>Array.from(part.positions.slice(index*3,index*3+3));
  const vertexCount=part.positions.length/3;
  for(let i=0;i+2<part.indices.length;i+=3){
    const indices=Array.from(part.indices.slice(i,i+3));
    if(indices.some(index=>!Number.isSafeInteger(index)||index>=vertexCount)){
      record('invalid_index');continue;
    }
    const points=indices.map(pts);
    if(points.some(point=>point.some(value=>!Number.isFinite(value))))continue;
    const ab=vec(points[1],points[0]),ac=vec(points[2],points[0]);
    const crossSq=sq(cross(ab,ac));
    const edgeScale=Math.max(sq(ab),sq(ac),sq(vec(points[2],points[1])));
    if(crossSq<Math.max(1e-20,edgeScale*edgeScale*1e-12)){
      totals.degenerateTriangles++;record('degenerate_triangle');continue;
    }
    const corners=points.map(point=>key(...(point as [number,number,number])));
    for(let index=0;index<3;index++){
      const a=corners[index],b=corners[(index+1)%3];
      if(a===b){record('degenerate_triangle');totals.degenerateTriangles++;continue;}
      const normal=a<b?1:-1;
      const edgeKey=a<b?a+'|'+b:b+'|'+a;
      const previous=edges.get(edgeKey);
      if(previous){previous.count++;previous.orientation+=normal;}
      else edges.set(edgeKey,{count:1,orientation:normal});
    }
  }
  for(const edge of edges.values()){
    if(edge.count===1)totals.boundaryEdges++;
    if(edge.count>2)totals.nonManifoldEdges++;
    if(edge.count===2&&edge.orientation!==0)record('inconsistent_winding');
  }
  if(totals.boundaryEdges)record('open_boundary',totals.boundaryEdges);
  if(totals.nonManifoldEdges)record('non_manifold',totals.nonManifoldEdges);
  for(const [code,quantity] of count){
    // The architectural assembly consists of individually open floors, strips
    // and beams; curve previews also need not be closed CAD solids.
    const isBoundaryIssue=code==='open_boundary'||code==='non_manifold'||code==='inconsistent_winding';
    const severity=isBoundaryIssue&&!closed?'warning':'error';
    totals.issues.push({
      code,severity,objectId:owner.id,objectName:owner.name,
      component:part.component,floor:part.floor,count:quantity,description:descriptions[code]
    });
  }
  if(!count.has('invalid_index')&&!count.has('non_finite')&&
    !count.has('degenerate_triangle')){
    const intersections=detectSelfIntersections(part);
    totals.selfIntersections=intersections.count;
    totals.selfIntersectionComplete=intersections.complete;
    if(intersections.count)totals.issues.push({
      code:'self_intersection',severity:closed?'error':'warning',
      objectId:owner.id,objectName:owner.name,component:part.component,
      floor:part.floor,count:intersections.count,
      description:descriptions.self_intersection,
      trianglePairs:intersections.trianglePairs
    });
    if(!intersections.complete)totals.issues.push({
      // A closed solid cannot pass validation if its self-intersection check
      // ran out of budget. Open surfaces remain permitted for editing.
      code:'self_intersection_incomplete',severity:closed?'error':'warning',
      objectId:owner.id,objectName:owner.name,component:part.component,
      floor:part.floor,count:1,description:descriptions.self_intersection_incomplete
    });
  }
  return totals;
}

export function analyzeMesh(mesh:MeshResult,objects:ModelObject[]):MeshQualityReport{
  const byId=new Map(objects.map(item=>[item.id,item]));
  const result:MeshQualityReport={
    valid:true,triangles:mesh.triangles,checkedParts:mesh.parts.length,
    boundaryEdges:0,nonManifoldEdges:0,degenerateTriangles:0,
    selfIntersections:0,selfIntersectionComplete:true,issues:[]
  };
  for(const part of mesh.parts){
    const owner=byId.get(part.ownerId??part.id);
    if(!owner)throw new Error('网格包含未知的对象 ID：'+part.id);
    const closed=!['latticeTower','polyline','spline','profile','nurbsCurve','nurbsSurface'].includes(owner.kind);
    const quality=inspectPart(part,owner,closed);
    result.boundaryEdges+=quality.boundaryEdges;
    result.nonManifoldEdges+=quality.nonManifoldEdges;
    result.degenerateTriangles+=quality.degenerateTriangles;
    result.selfIntersections+=quality.selfIntersections;
    result.selfIntersectionComplete&&=quality.selfIntersectionComplete;
    result.issues.push(...quality.issues);
  }
  // Boolean intersection may legitimately produce no mesh. Other solid
  // operations should not silently succeed with empty output.
  const rendered=new Set(mesh.parts.map(part=>part.ownerId??part.id));
  const consumedTools=new Set(objects.flatMap(item=>item.modifiers?.map(modifier=>modifier.toolId)??[]));
  for(const object of objects){
    if(!object.visible||consumedTools.has(object.id)||rendered.has(object.id))continue;
    result.issues.push({
      code:'empty_solid',severity:object.modifiers?.length?'warning':'error',
      objectId:object.id,objectName:object.name,
      count:1,description:descriptions.empty_solid
    });
  }
  result.valid=!result.issues.some(issue=>issue.severity==='error');
  return result;
}
