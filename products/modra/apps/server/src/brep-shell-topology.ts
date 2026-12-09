import type {
  BrepBoundarySample,BrepShell,BrepShellTopology,Vec3
} from '@modra/shared';
import type {BrepSewBase} from './brep-sewing.js';

/** Per-source IDs are only guaranteed unique within each surface. Namespace
 * them by the owning face before constructing cross-face topology.
 */
const edgeRef=(faceId:string,edgeId:string)=>JSON.stringify([faceId,edgeId]);
const vertexRef=(objectId:string,vertexId:string)=>JSON.stringify([objectId,vertexId]);
const magnitude=(a:Vec3,b:Vec3)=>Math.hypot(a[0]-b[0],a[1]-b[1],a[2]-b[2]);
const cellKey=(p:Vec3,tolerance:number)=>p.map(x=>Math.floor(x/tolerance)).join(':');

/** Rebuild a canonical oriented half-edge graph from the live parametric
 * source wires and G0 seam equivalence classes. No triangle vertex welding.
 * Edge/vertex identities depend on source IDs, not floating-point mesh order.
 */
export function buildShellTopology(
  shell:BrepShell,revision:number,samples:BrepBoundarySample[],sewing:BrepSewBase
):BrepShellTopology{
  const halfEdges:BrepShellTopology['halfEdges']=[];
  const loops:BrepShellTopology['loops']=[];
  const faces:BrepShellTopology['faces']=shell.objectIds.map(objectId=>({
    id:objectId+':face',objectId,loopIds:[]
  }));
  const faceById=new Map(faces.map(face=>[face.id,face]));
  const halfBySource=new Map<string,BrepShellTopology['halfEdges'][number]>();
  const halfById=new Map<string,BrepShellTopology['halfEdges'][number]>();
  const cornerPositions=new Map<string,Vec3>();
  const cornerHalfEdges=new Map<string,Set<string>>();
  const loopById=new Map<string,BrepShellTopology['loops'][number]>();
  const requireCorner=(key:string,position:Vec3,halfId:string)=>{
    const old=cornerPositions.get(key);
    if(old&&magnitude(old,position)>shell.tolerance)
      throw new Error('B-rep 环共享顶点的三维坐标不一致');
    if(!old)cornerPositions.set(key,position);
    const edges=cornerHalfEdges.get(key)??new Set<string>();
    edges.add(halfId);
    cornerHalfEdges.set(key,edges);
  };
  for(const sample of samples){
    const face=faceById.get(sample.faceId);
    if(!face||sample.positions.length!==9)
      throw new Error('B-rep 样点对应的曲面或边界无效');
    const loopId=vertexRef(sample.objectId,sample.loopId);
    let loop=loopById.get(loopId);
    if(!loop){
      loop={id:loopId,faceId:sample.faceId,role:sample.loopRole,halfEdgeIds:[]};
      loopById.set(loopId,loop);
      loops.push(loop);
      face.loopIds.push(loopId);
    }
    if(loop.faceId!==sample.faceId||loop.role!==sample.loopRole)
      throw new Error('B-rep 环引用不一致');
    const source=edgeRef(sample.faceId,sample.edgeId);
    if(halfBySource.has(source))throw new Error('B-rep 半边 ID 重复');
    const startVertexId=vertexRef(sample.objectId,sample.startVertexId);
    const endVertexId=vertexRef(sample.objectId,sample.endVertexId);
    const half={id:source,sourceEdgeId:sample.parentEdgeId??sample.edgeId,faceId:sample.faceId,
      loopId,edgeId:'',startVertexId,endVertexId,twinId:null,
      uvStart:sample.uvStart,uvEnd:sample.uvEnd};
    halfEdges.push(half);
    halfById.set(half.id,half);
    halfBySource.set(source,half);
    loop.halfEdgeIds.push(half.id);
    requireCorner(startVertexId,sample.positions[0],half.id);
    requireCorner(endVertexId,sample.positions[8],half.id);
  }
  for(const loop of loops){
    const wires=loop.halfEdgeIds.map(id=>halfById.get(id)!);
    if(wires.length<3)throw new Error('B-rep 修剪环必须至少包含三条边');
    for(let i=0;i<wires.length;i++){
      if(wires[i].endVertexId!==wires[(i+1)%wires.length].startVertexId)
        throw new Error('B-rep 修剪环的半边首尾不连续');
    }
  }
  const edges:BrepShellTopology['edges']=[];
  const membership=new Map<string,string>();
  for(const cluster of sewing.edgeClusters){
    const members=cluster.members.map(({faceId,edgeId})=>{
      const half=halfBySource.get(edgeRef(faceId,edgeId));
      if(!half)throw new Error('B-rep 共享边引用不存在');
      if(membership.has(half.id))throw new Error('B-rep 半边重复归属拓扑边');
      membership.set(half.id,cluster.id);
      half.edgeId=cluster.id;
      return half;
    });
    if(members.length!==(cluster.status==='boundary'?1:
      cluster.status==='shared'?2:members.length)||members.length<1)
      throw new Error('B-rep 拓扑边的关联面数无效');
    edges.push({id:cluster.id,halfEdgeIds:members.map(m=>m.id),status:cluster.status});
  }
  if(membership.size!==halfEdges.length)
    throw new Error('B-rep 并非全部面边界都归属一条拓扑边');

  // Canonical shared vertices are derived from all coincident source corners,
  // including point-only contacts. Such contacts are later tested as separate
  // vertex fans, rather than silently accepted as manifold connections.
  const cornerIds=[...cornerPositions.keys()].sort();
  const parent=new Map(cornerIds.map(id=>[id,id]));
  const root=(key:string):string=>{
    let p=parent.get(key)!;
    if(p===key)return key;
    p=root(p);parent.set(key,p);return p;
  };
  const unite=(a:string,b:string)=>{
    const ra=root(a),rb=root(b);
    if(ra!==rb)parent.set(ra<rb?rb:ra,ra<rb?ra:rb);
  };
  const cells=new Map<string,string[]>();
  for(const cornerId of cornerIds){
    const point=cornerPositions.get(cornerId)!;
    const coords=point.map(x=>Math.floor(x/shell.tolerance));
    for(let dx=-1;dx<=1;dx++)for(let dy=-1;dy<=1;dy++)for(let dz=-1;dz<=1;dz++){
      const existing=cells.get([coords[0]+dx,coords[1]+dy,coords[2]+dz].join(':'))??[];
      for(const other of existing){
        if(magnitude(point,cornerPositions.get(other)!)<=shell.tolerance)
          unite(cornerId,other);
      }
    }
    const key=cellKey(point,shell.tolerance),list=cells.get(key)??[];
    list.push(cornerId);cells.set(key,list);
  }
  const grouped=new Map<string,string[]>();
  for(const id of cornerIds){
    const key=root(id),group=grouped.get(key)??[];
    group.push(id);grouped.set(key,group);
  }
  const links=new Map<string,string[]>();
  const connectCorners=(a:string,b:string)=>{
    if(root(a)!==root(b))
      throw new Error('B-rep 共享边端点未能构建一致的拓扑顶点');
    links.set(a,[...(links.get(a)??[]),b]);
    links.set(b,[...(links.get(b)??[]),a]);
  };
  for(const pair of sewing.pairs){
    const a=halfBySource.get(edgeRef(pair.faceA,pair.edgeA));
    const b=halfBySource.get(edgeRef(pair.faceB,pair.edgeB));
    if(!a||!b||a.edgeId!==b.edgeId)
      throw new Error('B-rep 共享边的配对与拓扑簇冲突');
    if(pair.direction==='opposite'){
      a.twinId=b.id;b.twinId=a.id;
      connectCorners(a.startVertexId,b.endVertexId);
      connectCorners(a.endVertexId,b.startVertexId);
    }else{
      connectCorners(a.startVertexId,b.startVertexId);
      connectCorners(a.endVertexId,b.endVertexId);
    }
  }
  const vertices:BrepShellTopology['vertices']=[];
  const nonManifoldVertexIds:string[]=[];
  for(const sourceVertexIds of grouped.values()){
    sourceVertexIds.sort();
    const id=sourceVertexIds[0];
    const incident=new Set<string>();
    const positions=sourceVertexIds.map(k=>cornerPositions.get(k)!);
    for(const ref of sourceVertexIds){
      for(const halfId of cornerHalfEdges.get(ref)??[])incident.add(halfId);
    }
    const seen=new Set<string>(),pending=[sourceVertexIds[0]];
    while(pending.length){
      const next=pending.pop()!;
      if(seen.has(next))continue;
      seen.add(next);
      pending.push(...(links.get(next)??[]));
    }
    const degrees=sourceVertexIds.map(k=>(links.get(k)??[]).length);
    const connected=seen.size===sourceVertexIds.length;
    const interior=connected&&degrees.every(d=>d===2);
    const boundary=connected&&(sourceVertexIds.length===1&&degrees[0]===0||
      degrees.filter(d=>d===1).length===2&&degrees.every(d=>d===1||d===2));
    const manifold=interior?'interior':boundary?'boundary':'non_manifold';
    if(manifold==='non_manifold')nonManifoldVertexIds.push(id);
    const position=positions[0].map((_,axis)=>
      positions.reduce((sum,point)=>sum+point[axis],0)/positions.length) as Vec3;
    vertices.push({id,position,sourceVertexIds,
      incidentHalfEdgeIds:[...incident].sort(),manifold});
  }
  // A trimmed NURBS face is a disk with zero or more punctures. Counting
  // each punctured face as +1 incorrectly reports genus-1 shells as spheres.
  // The Euler contribution of an individual face is 1 - hole count.
  const holeCount=loops.filter(loop=>loop.role==='hole').length;
  const metrics:BrepShellTopology['metrics']={
    vertices:vertices.length,edges:edges.length,faces:faces.length,loops:loops.length,
    eulerCharacteristic:vertices.length-edges.length+faces.length-holeCount,
    connectedComponents:sewing.connectedComponents,
    nonManifoldVertexIds,
    manifold:nonManifoldVertexIds.length===0&&
      sewing.nonManifoldEdges.length===0&&sewing.orientationIssues.length===0,
    closed:false
  };
  metrics.closed=metrics.manifold&&sewing.boundaryEdges.length===0&&
    sewing.connectedComponents===1&&vertices.every(v=>v.manifold==='interior')&&
    metrics.eulerCharacteristic<=2&&metrics.eulerCharacteristic%2===0;
  return {shellId:shell.id,revision,kind:'sewn_shell',
    faces,loops,edges,halfEdges,vertices,metrics};
}
