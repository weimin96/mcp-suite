import type {BrepTopology,NurbsSurface,TrimLoop,TrimVertex,Vec2} from '@modra/shared';
import {z} from 'zod';

const coordinate=z.number().finite().min(-100000).max(100000);
const trimVertexSchema=z.strictObject({
  id:z.string().uuid(),
  uv:z.tuple([coordinate,coordinate])
});
const trimLoopSchema=z.strictObject({
  id:z.string().uuid(),
  role:z.enum(['outer','hole']),
  vertices:z.array(trimVertexSchema).min(3).max(32)
});
export const trimLoopsSchema=z.array(trimLoopSchema).max(9);

const cross=(a:Vec2,b:Vec2,c:Vec2)=>
  (b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0]);
const signedArea=(ring:Vec2[])=>
  ring.reduce((sum,a,i)=>{
    const b=ring[(i+1)%ring.length];
    return sum+a[0]*b[1]-b[0]*a[1];
  },0)/2;
const onSegment=(a:Vec2,b:Vec2,p:Vec2,epsilon:number)=>
  Math.abs(cross(a,b,p))<=epsilon*epsilon &&
  p[0]>=Math.min(a[0],b[0])-epsilon&&p[0]<=Math.max(a[0],b[0])+epsilon&&
  p[1]>=Math.min(a[1],b[1])-epsilon&&p[1]<=Math.max(a[1],b[1])+epsilon;
function segmentsIntersect(a:Vec2,b:Vec2,c:Vec2,d:Vec2,epsilon:number){
  const ab1=cross(a,b,c),ab2=cross(a,b,d);
  const cd1=cross(c,d,a),cd2=cross(c,d,b);
  if((ab1>epsilon*epsilon&&ab2< -epsilon*epsilon||
      ab1< -epsilon*epsilon&&ab2>epsilon*epsilon)&&
    (cd1>epsilon*epsilon&&cd2< -epsilon*epsilon||
      cd1< -epsilon*epsilon&&cd2>epsilon*epsilon))return true;
  return onSegment(a,b,c,epsilon)||onSegment(a,b,d,epsilon)||
    onSegment(c,d,a,epsilon)||onSegment(c,d,b,epsilon);
}
/** Strict winding-number test; boundary points are NOT within the polygon. */
function strictlyInside(p:Vec2,ring:Vec2[],epsilon:number):boolean{
  let winding=0;
  for(let i=0;i<ring.length;i++){
    const a=ring[i],b=ring[(i+1)%ring.length];
    if(onSegment(a,b,p,epsilon))return false;
    if(a[1]<=p[1]&&b[1]>p[1]&&cross(a,b,p)>0)winding++;
    if(a[1]>p[1]&&b[1]<=p[1]&&cross(a,b,p)<0)winding--;
  }
  return winding!==0;
}
function ringSegments(ring:Vec2[]){
  return ring.map((a,index)=>[a,ring[(index+1)%ring.length]] as const);
}
function separated(a:Vec2[],b:Vec2[],epsilon:number){
  return ringSegments(a).every(([start,end])=>
    ringSegments(b).every(([otherStart,otherEnd])=>
      !segmentsIntersect(start,end,otherStart,otherEnd,epsilon)));
}
export function validateTrimLoops(surface:NurbsSurface):void{
  const loops=surface.trimLoops;
  if(!loops?.length)return;
  trimLoopsSchema.parse(loops);
  if(loops[0].role!=='outer'||loops.slice(1).some(loop=>loop.role!=='hole'))
    throw new Error('修剪边界必须先有且仅有一个外环，其余为内孔');
  const u0=surface.knotsU[surface.degreeU];
  const u1=surface.knotsU[surface.controls.length];
  const v0=surface.knotsV[surface.degreeV];
  const v1=surface.knotsV[surface.controls[0].length];
  const span=Math.max(u1-u0,v1-v0);
  const eps=Math.max(1e-11,span*1e-9);
  const minArea=Math.max(1e-16,(u1-u0)*(v1-v0)*1e-10);
  const loopIds=new Set<string>(),vertexIds=new Set<string>();
  const rings=loops.map((loop,index)=>{
    if(loopIds.has(loop.id))throw new Error('修剪环 ID 不能重复');
    loopIds.add(loop.id);
    const ring=loop.vertices.map(vertex=>{
      if(vertexIds.has(vertex.id))throw new Error('修剪顶点 ID 不能重复');
      vertexIds.add(vertex.id);
      const [u,v]=vertex.uv;
      if(u<u0||u>u1||v<v0||v>v1)
        throw new Error('修剪顶点必须在 NURBS 节点参数域内');
      return vertex.uv;
    });
    const area=signedArea(ring);
    if(Math.abs(area)<=minArea)throw new Error('修剪环面积不能为零');
    if((index===0&&area<=0)||(index>0&&area>=0))
      throw new Error(index===0?'外修剪环必须逆时针':'内孔修剪环必须顺时针');
    for(let i=0;i<ring.length;i++){
      const [a,b]=[ring[i],ring[(i+1)%ring.length]];
      if(Math.hypot(a[0]-b[0],a[1]-b[1])<=eps)
        throw new Error('修剪环存在重合的相邻顶点');
      for(let j=i+1;j<ring.length;j++){
        if(j===i+1||(i===0&&j===ring.length-1))continue;
        if(segmentsIntersect(a,b,ring[j],ring[(j+1)%ring.length],eps))
          throw new Error('修剪环不允许自交或重叠');
      }
    }
    return ring;
  });
  for(let i=1;i<rings.length;i++){
    const hole=rings[i];
    if(!hole.every(p=>strictlyInside(p,rings[0],eps))||
      !separated(hole,rings[0],eps))
      throw new Error('修剪内孔必须完全位于外环内部且不能相切');
    for(let j=1;j<i;j++){
      if(!separated(hole,rings[j],eps)||
        strictlyInside(hole[0],rings[j],eps)||
        strictlyInside(rings[j][0],hole,eps))
        throw new Error('修剪内孔不能交叉、重叠或相互嵌套');
    }
  }
}

/** Build a stable single-face UV wire topology; this is an *open shell* only,
 * not a solid and not face sewing. All vertex/edge identities are persistent
 * across edits of coordinates. An untrimmed patch has an implicit domain wire.
 */
export function brepTopology(objectId:string,surface:NurbsSurface):BrepTopology{
  validateTrimLoops(surface);
  const outer=surface.trimLoops?.length?surface.trimLoops:implicitTrimLoops(objectId,surface);
  const faceId=objectId+':face';
  const faces:BrepTopology['faces']=[{
    id:faceId,surfaceId:objectId,outerLoopId:outer[0].id,
    holeLoopIds:outer.slice(1).map(loop=>loop.id)
  }];
  const loops:BrepTopology['loops']=[],edges:BrepTopology['edges']=[];
  const vertices:BrepTopology['vertices']=[];
  for(const loop of outer){
    const edgeIds:string[]=[];
    for(let i=0;i<loop.vertices.length;i++){
      const start=loop.vertices[i],end=loop.vertices[(i+1)%loop.vertices.length];
      const id=loop.id+':edge:'+start.id;
      vertices.push({id:start.id,uv:[...start.uv]});
      edges.push({id,loopId:loop.id,faceId,startVertexId:start.id,endVertexId:end.id,
        geometry:'uv_segment'});
      edgeIds.push(id);
    }
    loops.push({id:loop.id,faceId,role:loop.role,edgeIds});
  }
  return {objectId,kind:'open_shell',faces,loops,edges,vertices};
}
export function implicitTrimLoops(objectId:string,surface:NurbsSurface):TrimLoop[]{
  const u0=surface.knotsU[surface.degreeU];
  const u1=surface.knotsU[surface.controls.length];
  const v0=surface.knotsV[surface.degreeV];
  const v1=surface.knotsV[surface.controls[0].length];
  const points:Vec2[]=[[u0,v0],[u1,v0],[u1,v1],[u0,v1]];
  return [{id:objectId+':domain',role:'outer',vertices:points.map((uv,i)=>({
    id:objectId+':domain:v'+i,uv
  }))}];
}
