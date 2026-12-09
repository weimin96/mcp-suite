import type {
  BrepShellTopology,BrepShellValidation,MeshPart,MeshResult,Project,Vec3
} from '@modra/shared';
import {meshFor} from './kernel.js';
import {detectSelfIntersections} from './self-intersection.js';
import {inspectShellMeshConformity} from './shell-mesh-conformity.js';

const cross=(a:Vec3,b:Vec3):Vec3=>[
  a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]
];
const dot=(a:Vec3,b:Vec3)=>
  a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
const relative=(a:Vec3,b:Vec3):Vec3=>
  [a[0]-b[0],a[1]-b[1],a[2]-b[2]];
const MAX_INTERSECTION_TRIANGLES=30000;

/** The geometry test is separate from exact B-rep incidence. Mesh volume is
 * an approximation and BVH intersection search has a finite budget. Unknown
 * checks must never promote the graph to a solid candidate.
 */
export function validateShellGeometry(project:Project,topology:BrepShellTopology,
  tolerance:number,prepared?:MeshResult):BrepShellValidation{
  const issues:string[]=[];
  const empty:Omit<BrepShellValidation,'issues'>={
    classification:'open_shell',signedVolumeMm3:null,absoluteVolumeMm3:null,
    intersections:null,intersectionCheckComplete:false,volumeThresholdMm3:null,
    meshBoundaryEdges:null,meshNonManifoldEdges:null,
    meshWindingIssues:null,meshConformal:null
  };
  if(!topology.metrics.manifold){
    issues.push('壳体存在非流形顶点、非流形边或面定向冲突');
    return {...empty,classification:'invalid_shell',issues};
  }
  if(!topology.metrics.closed){
    issues.push('壳体存在开放边、边界顶点或多个不连通的曲面片区');
    return {...empty,issues};
  }
  const members=new Set(topology.faces.map(f=>f.objectId));
  const objects=project.objects.filter(o=>members.has(o.id))
    .map(o=>({...o,visible:true,modifiers:[]}));
  if(objects.length!==members.size)throw new Error('B-rep 壳体引用了不存在的曲面');
  const mesh=prepared??meshFor({...project,objects});
  if(mesh.parts.length!==objects.length||!mesh.bounds||mesh.triangles===0){
    issues.push('闭合候选缺少完整的曲面网格');
    return {...empty,classification:'invalid_shell',issues};
  }
  const midpoint=mesh.bounds.min.map((v,i)=>(v+mesh.bounds!.max[i])/2) as Vec3;
  const extents=mesh.bounds.max.map((v,i)=>v-mesh.bounds!.min[i]);
  const volumeThresholdMm3=Math.max(tolerance**3,
    extents.reduce((product,v)=>product*v,1)*1e-7);
  let signedVolumeMm3=0,invalidMesh=false;
  // MeshPart accepts typed buffers as well as JS arrays. Use mutable work
  // arrays for cross-object assembly instead of calling push on a union.
  const positions:number[]=[],indices:number[]=[],normals:number[]=[];
  const merged:MeshPart={
    id:topology.shellId,name:'B-rep shell evaluation',
    positions,indices,normals,color:'#ffffff'
  };
  for(const part of mesh.parts){
    const offset=positions.length/3;
    for(const coordinate of part.positions)positions.push(coordinate);
    for(const normal of part.normals)normals.push(normal);
    for(const vertex of part.indices)indices.push(vertex+offset);
    if(part.indices.length%3)invalidMesh=true;
    for(let i=0;i+2<part.indices.length;i+=3){
      const vertexIds=[part.indices[i],part.indices[i+1],part.indices[i+2]];
      if(vertexIds.some(index=>!Number.isSafeInteger(index)||index<0||
        index*3+2>=part.positions.length)){
        invalidMesh=true;continue;
      }
      const vertices=vertexIds.map(index=>
        Array.from(part.positions.slice(index*3,index*3+3)) as Vec3);
      if(vertices.some(v=>v.length!==3||v.some(n=>!Number.isFinite(n)))){
        invalidMesh=true;continue;
      }
      const [a,b,c]=vertices.map(v=>relative(v,midpoint));
      const ab=relative(b,a),ac=relative(c,a),bc=relative(c,b);
      const areaVector=cross(ab,ac);
      const edgeScale=Math.max(dot(ab,ab),dot(ac,ac),dot(bc,bc));
      if(dot(areaVector,areaVector)<Math.max(1e-20,edgeScale*edgeScale*1e-12)){
        invalidMesh=true;continue;
      }
      signedVolumeMm3+=dot(a,cross(b,c))/6;
    }
  }
  if(invalidMesh||!Number.isFinite(signedVolumeMm3)){
    issues.push('网格存在无效坐标、越界索引或退化三角面');
    return {...empty,classification:'invalid_shell',issues};
  }
  const absoluteVolumeMm3=Math.abs(signedVolumeMm3);
  const conformity=inspectShellMeshConformity(merged,tolerance);
  const meshData={meshBoundaryEdges:conformity.boundaryEdges,
    meshNonManifoldEdges:conformity.nonManifoldEdges,
    meshWindingIssues:conformity.windingIssues,
    meshConformal:conformity.conformal};
  if(conformity.boundaryEdges>0)
    issues.push('网格存在 '+conformity.boundaryEdges+' 条未配对边：跨面三角剖分不一致，不能视为严密封闭网格');
  if(conformity.nonManifoldEdges>0)
    issues.push('网格存在 '+conformity.nonManifoldEdges+' 条非流形边');
  if(conformity.windingIssues>0)
    issues.push('网格存在 '+conformity.windingIssues+' 条三角面绕向冲突边');
  if(signedVolumeMm3<=volumeThresholdMm3)
    issues.push(signedVolumeMm3< -volumeThresholdMm3?
      '封闭壳体的表面法线整体朝内（负有向体积）':
      '有向体积过小，无法形成非退化的三维实体');
  if(mesh.triangles>MAX_INTERSECTION_TRIANGLES){
    issues.push('面数超过交叉检查预算，无法证明壳体没有自交');
    return {classification:signedVolumeMm3>volumeThresholdMm3&&
      conformity.nonManifoldEdges===0&&conformity.windingIssues===0?
      'closed_shell_candidate':'invalid_shell',signedVolumeMm3,absoluteVolumeMm3,
      intersections:null,intersectionCheckComplete:false,volumeThresholdMm3,
      ...meshData,issues};
  }
  const checked=detectSelfIntersections(merged);
  if(checked.count>0)issues.push('壳体曲面之间或曲面内部存在三角面穿透或面积重叠');
  if(!checked.complete)issues.push('自交检查达到预算，结果不完整');
  const invalid=signedVolumeMm3<=volumeThresholdMm3||checked.count>0||
    conformity.nonManifoldEdges>0||conformity.windingIssues>0;
  const classification=invalid?'invalid_shell':
    checked.complete&&conformity.conformal?'solid_candidate':'closed_shell_candidate';
  return {signedVolumeMm3,absoluteVolumeMm3,
    intersections:checked.count,intersectionCheckComplete:checked.complete,
    volumeThresholdMm3,classification,...meshData,issues};
}
