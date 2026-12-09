import type {MeshPart,Vec3} from '@modra/shared';

type Occurrence={count:number;balance:number};
export type ShellMeshConformity={
  boundaryEdges:number;nonManifoldEdges:number;windingIssues:number;conformal:boolean;
};

/** Audit global triangle-edge incidence after *spatial* vertex welding.
 * Each source NURBS face owns its own mesh vertices; they do not share buffer
 * indices. Consequently, a stitched shell must be tested by world positions,
 * not by the original indices. A quantized grid is conservative: vertices
 * separated by less than the sewing tolerance may end up in different cells,
 * which can downgrade a candidate but must never promote a broken seam.
 * In particular, split-edge T junctions appear here as unmatched mesh edges.
 */
export function inspectShellMeshConformity(
  part:MeshPart,tolerance:number
):ShellMeshConformity{
  // At model scales where f32 roundoff exceeds this grid, we can only return
  // a conservative negative. We do not silently snap mesh data for export.
  const grid=Math.max(1e-4,tolerance/4);
  const positions=part.positions;
  const coordinate=(i:number):Vec3=>[
    positions[i*3],positions[i*3+1],positions[i*3+2]
  ];
  const vertices=new Map<number,string>();
  const key=(index:number)=>{
    const cached=vertices.get(index);if(cached)return cached;
    const value=coordinate(index).map(n=>Math.round(n/grid)).join(',');
    vertices.set(index,value);return value;
  };
  const edges=new Map<string,Occurrence>();
  for(let i=0;i+2<part.indices.length;i+=3){
    const a=key(part.indices[i]),b=key(part.indices[i+1]),c=key(part.indices[i+2]);
    const corners=[a,b,c];
    for(let j=0;j<3;j++){
      const start=corners[j],end=corners[(j+1)%3];
      if(start===end)continue;
      const positive=start<end;
      const edgeId=positive?start+'|'+end:end+'|'+start;
      const info=edges.get(edgeId)??{count:0,balance:0};
      info.count++;info.balance+=positive?1:-1;
      edges.set(edgeId,info);
    }
  }
  let boundaryEdges=0,nonManifoldEdges=0,windingIssues=0;
  for(const {count,balance} of edges.values()){
    if(count===1)boundaryEdges++;
    else if(count>2)nonManifoldEdges++;
    else if(balance!==0)windingIssues++;
  }
  return {boundaryEdges,nonManifoldEdges,windingIssues,
    conformal:boundaryEdges===0&&nonManifoldEdges===0&&windingIssues===0};
}
