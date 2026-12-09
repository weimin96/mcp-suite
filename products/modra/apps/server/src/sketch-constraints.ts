import type {ModelObject,Vec2} from '@modra/shared';

const TOLERANCE=1e-6;
const rings=(object:ModelObject):Vec2[][]=>[object.sketch??[],...(object.sketchHoles??[])];

export function verifySketchConstraints(object:ModelObject):void{
  const outlines=rings(object);
  const ids=new Set<string>(),edges=new Set<string>();
  for(const constraint of object.sketchConstraints??[]){
    const ring=outlines[constraint.ring];
    if(!ring||constraint.edge>=ring.length)throw new Error('草图约束指向不存在的边');
    const edgeKey=`${constraint.ring}:${constraint.edge}`;
    if(ids.has(constraint.id)||edges.has(edgeKey))throw new Error('草图约束不能重复或冲突');
    ids.add(constraint.id);
    edges.add(edgeKey);
    const a=ring[constraint.edge],b=ring[(constraint.edge+1)%ring.length];
    const axis=constraint.type==='horizontal'?1:0;
    if(Math.abs(a[axis]-b[axis])>TOLERANCE){
      throw new Error('草图约束未满足：'+(constraint.type==='horizontal'?'水平':'垂直'));
    }
  }
}

/** Solve horizontal/vertical edge equality relations using connected components.
 * For an edit, the changed vertex is the anchor of its equality component.
 * Contradictory edits in one component are rejected rather than silently lost.
 */
export function solveSketchConstraints(object:ModelObject,previous:ModelObject|null):void{
  const outlines=rings(object),before=previous?rings(previous):[];
  for(let ringIndex=0;ringIndex<outlines.length;ringIndex++){
    const points=outlines[ringIndex];
    const constraints=(object.sketchConstraints??[]).filter(c=>c.ring===ringIndex);
    if(!constraints.length)continue;
    const previousRing=before[ringIndex];
    for(const axis of [0,1] as const){
      const parent=points.map((_,i)=>i);
      const find=(i:number):number=>{
        while(parent[i]!==i){parent[i]=parent[parent[i]];i=parent[i];}
        return i;
      };
      const union=(a:number,b:number)=>{parent[find(b)]=find(a);};
      for(const c of constraints){
        if(c.edge>=points.length)throw new Error('草图约束指向不存在的边');
        if((axis===0&&c.type==='vertical')||(axis===1&&c.type==='horizontal')){
          union(c.edge,(c.edge+1)%points.length);
        }
      }
      const groups=new Map<number,number[]>();
      points.forEach((_,index)=>{
        const root=find(index);
        const group=groups.get(root)??[];
        group.push(index);
        groups.set(root,group);
      });
      for(const members of groups.values()){
        if(members.length<2)continue;
        const changed=previousRing?.length===points.length?members.filter(index=>
          Math.abs(points[index][axis]-previousRing[index][axis])>TOLERANCE):[];
        const value=points[(changed[0]??members[0])][axis];
        if(changed.some(index=>Math.abs(points[index][axis]-value)>TOLERANCE)){
          throw new Error('草图约束冲突：同一水平或垂直关系中有不同目标坐标');
        }
        for(const index of members)points[index][axis]=value;
      }
    }
  }
  verifySketchConstraints(object);
}
