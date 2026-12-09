import type {BrepBoundarySample,BrepSewPair,BrepSewReport,BrepShell,Vec3} from '@modra/shared';

export type BrepSewBase=Omit<BrepSewReport,'topology'|'validation'>;

const distance=(a:Vec3,b:Vec3)=>Math.hypot(a[0]-b[0],a[1]-b[1],a[2]-b[2]);
const clamp=(x:number,min:number,max:number)=>Math.min(max,Math.max(min,x));
const bucketKey=(p:Vec3,cell:number)=>p.map(v=>Math.floor(v/cell)).join(',');
const neighborhood=(p:Vec3,cell:number)=>{
  const [x,y,z]=p.map(v=>Math.floor(v/cell));
  const keys:string[]=[];
  for(let i=-1;i<=1;i++)for(let j=-1;j<=1;j++)for(let k=-1;k<=1;k++)
    keys.push([x+i,y+j,z+k].join(','));
  return keys;
};

/**
 * A sampled G0 sewing *diagnostic*, not a topological weld, solid Boolean, or
 * proof of an exact geometric edge. Endpoints and 7 interior f64 samples
 * must coincide within the shell's requested tolerance in world-space mm.
 * The edge graph is rebuilt from live surface control points on every query.
 */
export function analyzeSewing(
  shell:BrepShell,revision:number,samples:BrepBoundarySample[]
):BrepSewBase{
  const tolerance=shell.tolerance;
  const byCell=new Map<string,number[]>();
  const pairs:{a:number;b:number;maxGap:number;direction:'opposite'|'same';
    angleDeg:number|null}[]=[];
  // Use a conservative broadphase: each edge is inserted under *both*
  // endpoint cells. A genuinely matching edge must share at least one
  // endpoint within tolerance (possibly in an adjacent quantized cell).
  for(let index=0;index<samples.length;index++){
    const item=samples[index];
    if(item.positions.length!==9||item.positions.some(p=>p.length!==3||
      p.some(v=>!Number.isFinite(v))))
      throw new Error('B-rep 求值返回无效的曲面边界采样');
    const candidates=new Set<number>();
    for(const endpoint of [item.positions[0],item.positions[8]]){
      for(const key of neighborhood(endpoint,tolerance)){
        for(const other of byCell.get(key)??[])candidates.add(other);
      }
    }
    for(const otherIndex of candidates){
      const other=samples[otherIndex];
      if(item.objectId===other.objectId)continue;
      // Full curve samples rule out pairing edges which only touch endpoints.
      const direct=Math.max(...item.positions.map((p,i)=>distance(p,other.positions[i])));
      const reverse=Math.max(...item.positions.map((p,i)=>distance(p,other.positions[8-i])));
      const direction=direct<=reverse?'same':'opposite';
      const maxGap=Math.min(direct,reverse);
      if(maxGap>tolerance)continue;
      let angleDeg:number|null=null;
      if(item.normals.length===3&&other.normals.length===3){
        const angles:number[]=[];
        for(let k=0;k<3;k++){
          const first=item.normals[k],second=other.normals[direction==='opposite'?2-k:k];
          if(!first||!second){angles.length=0;break;}
          const dot=first.reduce((sum,n,i)=>sum+n*second[i],0);
          // Worst of three tangent-plane deviations along the seam. Normals
          // are unoriented; winding is separately validated.
          angles.push(Math.acos(clamp(Math.abs(dot),0,1))*180/Math.PI);
        }
        if(angles.length===3)angleDeg=Math.max(...angles);
      }
      pairs.push({a:otherIndex,b:index,maxGap,direction,angleDeg});
    }
    for(const endpoint of [item.positions[0],item.positions[8]]){
      const key=bucketKey(endpoint,tolerance);
      const list=byCell.get(key)??[];
      list.push(index);byCell.set(key,list);
    }
  }
  // Connected components on *edge coincidence graph* handle triple or
  // higher edge incidence without arbitrary first-match selection.
  const edgeParent=samples.map((_,i)=>i);
  const findEdge=(i:number):number=>{
    while(edgeParent[i]!==i){
      edgeParent[i]=edgeParent[edgeParent[i]];
      i=edgeParent[i];
    }
    return i;
  };
  for(const pair of pairs)edgeParent[findEdge(pair.a)]=findEdge(pair.b);
  const clusters=new Map<number,number[]>();
  for(let i=0;i<samples.length;i++){
    const root=findEdge(i),list=clusters.get(root)??[];
    list.push(i);clusters.set(root,list);
  }
  const sewn:BrepSewPair[]=[];
  const edgeClusters:BrepSewBase['edgeClusters']=[];
  const boundaryEdges:string[]=[],nonManifoldEdges:string[]=[],orientationIssues:string[]=[];
  let maxGap=0,g1Pairs=0;
  // Keep a face adjacency graph for separate shells / disconnected islands.
  const faceParent=new Map<string,string>();
  for(const objectId of shell.objectIds)faceParent.set(objectId,objectId);
  const findFace=(id:string):string=>{
    const p=faceParent.get(id)!;
    if(p===id)return id;
    const root=findFace(p);faceParent.set(id,root);return root;
  };
  for(const members of clusters.values()){
    const references=members.map(i=>({
      faceId:samples[i].faceId,edgeId:samples[i].edgeId
    })).sort((a,b)=>(a.faceId+'/'+a.edgeId).localeCompare(b.faceId+'/'+b.edgeId,'en'));
    edgeClusters.push({
      id:references.map(r=>r.faceId+'/'+r.edgeId).join('::'),
      status:members.length===1?'boundary':members.length===2?'shared':'non_manifold',
      members:references
    });
    if(members.length===1){
      boundaryEdges.push(samples[members[0]].edgeId);
    }else if(members.length>2){
      nonManifoldEdges.push(...members.map(i=>samples[i].edgeId));
    }else{
      const [a,b]=members;
      const pair=pairs.find(p=>(p.a===a&&p.b===b)||(p.a===b&&p.b===a));
      if(!pair)throw new Error('B-rep 共享边关系不完整');
      const edgeA=samples[a].edgeId,edgeB=samples[b].edgeId;
      const canonical=[edgeA,edgeB].sort();
      sewn.push({id:canonical.join('::'),edgeA,edgeB,
        faceA:samples[a].faceId,faceB:samples[b].faceId,
        maxGap:pair.maxGap,angleDeg:pair.angleDeg,
        direction:pair.direction});
      maxGap=Math.max(maxGap,pair.maxGap);
      if(pair.angleDeg!==null&&pair.angleDeg<=1)g1Pairs++;
      if(pair.direction==='same')orientationIssues.push(edgeA,edgeB);
      const faceA=findFace(samples[a].objectId),faceB=findFace(samples[b].objectId);
      if(faceA!==faceB)faceParent.set(faceA,faceB);
    }
  }
  const connectedComponents=new Set(shell.objectIds.map(findFace)).size;
  const invalid=nonManifoldEdges.length>0||orientationIssues.length>0;
  const closedCandidate=!invalid&&boundaryEdges.length===0&&
    connectedComponents===1&&sewn.length>0;
  return {
    shellId:shell.id,revision,faceCount:shell.objectIds.length,edgeCount:samples.length,
    sourceEdgeCount:samples.length,virtualCuts:0,
    pairs:sewn,edgeClusters,boundaryEdges,nonManifoldEdges,orientationIssues,
    connectedComponents,maxGap,g0Pairs:sewn.length,g1Pairs,closedCandidate,
    status:invalid?'invalid':closedCandidate?'closed_candidate':'open'
  };
}
