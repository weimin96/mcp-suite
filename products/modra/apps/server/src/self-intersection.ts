import type {MeshPart,Vec3} from '@modra/shared';

type Triangle={
  index:number;points:[Vec3,Vec3,Vec3];min:Vec3;max:Vec3;center:Vec3;
  vertexKeys:[string,string,string];
};
type Node={min:Vec3;max:Vec3;items?:Triangle[];left?:Node;right?:Node};
type IntersectionResult={
  count:number;complete:boolean;trianglePairs:[number,number][];
};

const LEAF_SIZE=12;
const MAX_INTERSECTIONS=256;
// Dense SDF Boolean meshes have many triangles whose bounding boxes touch
// around shared vertices. A half-million tests produces false "incomplete"
// statuses on ordinary modeled solids. Keep a finite, explicit budget.
const MAX_PAIR_CHECKS=3_000_000;
const sub=(a:Vec3,b:Vec3):Vec3=>[a[0]-b[0],a[1]-b[1],a[2]-b[2]];
const dot=(a:Vec3,b:Vec3)=>a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
const cross=(a:Vec3,b:Vec3):Vec3=>[
  a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]
];
const size2=(v:Vec3)=>dot(v,v);
const pointKey=(v:Vec3)=>v.map(n=>Math.round(n*10000)).join(',');
const overlapping=(a:Node|Triangle,b:Node|Triangle,epsilon:number)=>
  a.min.every((v,i)=>v<=b.max[i]+epsilon&&b.min[i]<=a.max[i]+epsilon);
const volume=(node:Node)=>node.max.reduce((p,v,i)=>p*(v-node.min[i]+1e-5),1);

function makeNode(items:Triangle[],depth=0):Node{
  const min=[Infinity,Infinity,Infinity] as Vec3;
  const max=[-Infinity,-Infinity,-Infinity] as Vec3;
  for(const item of items)for(let axis=0;axis<3;axis++){
    min[axis]=Math.min(min[axis],item.min[axis]);
    max[axis]=Math.max(max[axis],item.max[axis]);
  }
  if(items.length<=LEAF_SIZE||depth>=30)return {min,max,items};
  const extents=max.map((v,i)=>v-min[i]);
  const axis=extents.indexOf(Math.max(...extents));
  items.sort((a,b)=>a.center[axis]-b.center[axis]);
  const middle=items.length>>1;
  return {min,max,left:makeNode(items.slice(0,middle),depth+1),
    right:makeNode(items.slice(middle),depth+1)};
}

function segmentPiercesTriangle(p:Vec3,q:Vec3,t:Triangle,epsilon:number):boolean{
  const [a,b,c]=t.points;
  const direction=sub(q,p),ab=sub(b,a),ac=sub(c,a);
  const h=cross(direction,ac),det=dot(ab,h);
  const scale=Math.sqrt(size2(ab)*size2(ac)*size2(direction));
  if(Math.abs(det)<=1e-10*scale)return false;
  const inverse=1/det,origin=sub(p,a);
  const u=dot(origin,h)*inverse;
  const v=dot(direction,cross(origin,ab))*inverse;
  const along=dot(ac,cross(origin,ab))*inverse;
  // Strict interior crossings: tangential point/edge contacts are not
  // self-intersections. The epsilon is scaled by edge length.
  const tolerance=Math.max(1e-9,epsilon/Math.max(1,Math.sqrt(size2(direction))));
  return along>tolerance&&along<1-tolerance&&
    u>tolerance&&v>tolerance&&u+v<1-tolerance;
}

type P2=[number,number];
const area=(points:P2[])=>points.reduce((sum,point,i)=>{
  const next=points[(i+1)%points.length];
  return sum+point[0]*next[1]-next[0]*point[1];
},0)/2;
const side=(a:P2,b:P2,p:P2)=>
  (b[0]-a[0])*(p[1]-a[1])-(b[1]-a[1])*(p[0]-a[0]);

function coplanarOverlap(a:Triangle,b:Triangle,normal:Vec3,epsilon:number):boolean{
  const dimension=normal.map(Math.abs).indexOf(Math.max(...normal.map(Math.abs)));
  const to2d=(p:Vec3):P2=>dimension===0?[p[1],p[2]]:
    dimension===1?[p[0],p[2]]:[p[0],p[1]];
  let polygon=a.points.map(to2d);
  const clip=b.points.map(to2d);
  const sign=Math.sign(area(clip));
  if(sign===0)return false;
  for(let i=0;i<3;i++){
    const start=clip[i],end=clip[(i+1)%3],input=polygon;
    polygon=[];
    for(let j=0;j<input.length;j++){
      const current=input[j],previous=input[(j+input.length-1)%input.length];
      const d0=side(start,end,previous)*sign;
      const d1=side(start,end,current)*sign;
      const in0=d0>=0,in1=d1>=0;
      if(in0!==in1){
        const ratio=d0/(d0-d1);
        polygon.push([previous[0]+ratio*(current[0]-previous[0]),
          previous[1]+ratio*(current[1]-previous[1])]);
      }
      if(in1)polygon.push(current);
    }
    if(!polygon.length)return false;
  }
  const measure=polygon.length>=3?Math.abs(area(polygon)):0;
  const original=Math.min(Math.abs(area(a.points.map(to2d))),
    Math.abs(area(clip)));
  const projected=[...a.points,...b.points].map(to2d);
  const span=Math.max(
    Math.max(...projected.map(p=>p[0]))-Math.min(...projected.map(p=>p[0])),
    Math.max(...projected.map(p=>p[1]))-Math.min(...projected.map(p=>p[1]))
  );
  // Ignore a seam-width sliver of overlap caused by f32 endpoint drift.
  return measure>Math.max(epsilon*epsilon,original*1e-8,epsilon*span);
}

function trianglesIntersect(a:Triangle,b:Triangle,epsilon:number):boolean{
  const shared=a.vertexKeys.filter(key=>b.vertexKeys.includes(key)).length;
  const na=cross(sub(a.points[1],a.points[0]),sub(a.points[2],a.points[0]));
  const nb=cross(sub(b.points[1],b.points[0]),sub(b.points[2],b.points[0]));
  const lenA=Math.sqrt(size2(na)),lenB=Math.sqrt(size2(nb));
  if(lenA<1e-12||lenB<1e-12)return false;
  const parallel=Math.abs(dot(na,nb)/(lenA*lenB))>1-1e-9;
  const coplanar=parallel&&
    b.points.every(p=>Math.abs(dot(na,sub(p,a.points[0]))/lenA)<=epsilon);
  if(coplanar)return coplanarOverlap(a,b,na,epsilon);
  // Shared mesh edges are topological neighbors, not internal intersections.
  if(shared>=2)return false;
  const hasPiercingEdge=(x:Triangle,y:Triangle)=>
    x.points.some((p,i)=>segmentPiercesTriangle(p,x.points[(i+1)%3],y,epsilon));
  return hasPiercingEdge(a,b)||hasPiercingEdge(b,a);
}

/** BVH broadphase + triangle triangle narrowphase. Analyze faces *within one
 * mesh part* to avoid treating independent architectural elements as one
 * merged solid. This is a surface intersection check, not a B-rep validator.
 * Returns complete=false rather than silently claiming that a capped
 * inspection covered the entire mesh.
 */
export function detectSelfIntersections(part:MeshPart):IntersectionResult{
  const triangles:Triangle[]=[];
  const vertexCount=part.positions.length/3;
  for(let offset=0;offset+2<part.indices.length;offset+=3){
    const indices=Array.from(part.indices.slice(offset,offset+3));
    if(indices.some(index=>!Number.isSafeInteger(index)||index>=vertexCount))continue;
    const points=indices.map(index=>
      Array.from(part.positions.slice(index*3,index*3+3)) as Vec3) as [Vec3,Vec3,Vec3];
    if(points.some(p=>p.some(v=>!Number.isFinite(v))))continue;
    const edges=[sub(points[1],points[0]),sub(points[2],points[0])];
    if(size2(cross(edges[0],edges[1]))<1e-20)continue;
    const min=[0,1,2].map(axis=>Math.min(...points.map(p=>p[axis]))) as Vec3;
    const max=[0,1,2].map(axis=>Math.max(...points.map(p=>p[axis]))) as Vec3;
    triangles.push({index:offset/3,points,min,max,
      center:min.map((value,i)=>(value+max[i])/2) as Vec3,
      vertexKeys:points.map(pointKey) as [string,string,string]});
  }
  if(triangles.length<2)return {count:0,complete:true,trianglePairs:[]};
  const root=makeNode(triangles);
  const dimensions=root.max.map((v,i)=>v-root.min[i]);
  // The Rust kernel uses f32 trigonometry. A closed revolution's 2π endpoint
  // can differ from 0 by a few micrometers (model unit: mm); those are welded
  // at the topology layer (1e-4 mm) and must not be treated as intersections.
  const epsilon=Math.max(1e-4,Math.max(...dimensions)*1e-7);
  const trianglePairs:[number,number][]=[];
  let count=0,checks=0,complete=true;
  const evaluate=(a:Triangle,b:Triangle)=>{
    if(!overlapping(a,b,epsilon))return;
    if(++checks>MAX_PAIR_CHECKS){complete=false;return;}
    if(trianglesIntersect(a,b,epsilon)){
      count++;
      if(trianglePairs.length<8)trianglePairs.push([a.index,b.index]);
      if(count>=MAX_INTERSECTIONS)complete=false;
    }
  };
  const walk=(a:Node,b:Node)=>{
    if(!complete||!overlapping(a,b,epsilon))return;
    if(a===b){
      if(a.items){
        for(let i=0;i<a.items.length;i++)for(let j=i+1;j<a.items.length;j++){
          evaluate(a.items[i],a.items[j]);
          if(!complete)return;
        }
      }else{
        walk(a.left!,a.left!);
        walk(a.left!,a.right!);
        walk(a.right!,a.right!);
      }
      return;
    }
    if(a.items&&b.items){
      for(const x of a.items)for(const y of b.items){
        evaluate(x,y);
        if(!complete)return;
      }
      return;
    }
    if(!a.items&&(b.items||volume(a)>volume(b))){
      walk(a.left!,b);walk(a.right!,b);
    }else{
      walk(a,b.left!);walk(a,b.right!);
    }
  };
  walk(root,root);
  return {count,complete,trianglePairs};
}
