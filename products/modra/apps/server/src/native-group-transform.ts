import type {GroupTransform,ModelDocument,SceneNode,Vec3} from '@modra/shared';

type Quaternion=[number,number,number,number];
const radians=Math.PI/180;
const degrees=180/Math.PI;
const identity:GroupTransform={position:[0,0,0],rotation:[0,0,0],scale:1};

// Rust uses S -> Rx -> Ry -> Rz -> T. A uniform parent scale leaves each
// child representable by its existing TRS (no implicit shear or vertex bake).
function quaternion(angles:Vec3):Quaternion{
  const [x,y,z]=angles.map(a=>a*radians/2);
  const [sx,cx]=[Math.sin(x),Math.cos(x)];
  const [sy,cy]=[Math.sin(y),Math.cos(y)];
  const [sz,cz]=[Math.sin(z),Math.cos(z)];
  return [sx*cy*cz-cx*sy*sz,cx*sy*cz+sx*cy*sz,
    cx*cy*sz-sx*sy*cz,cx*cy*cz+sx*sy*sz];
}
function multiply(a:Quaternion,b:Quaternion):Quaternion{
  const [x,y,z,w]=a,[X,Y,Z,W]=b;
  return [
    w*X+x*W+y*Z-z*Y,
    w*Y-x*Z+y*W+z*X,
    w*Z+x*Y-y*X+z*W,
    w*W-x*X-y*Y-z*Z
  ];
}
function conjugate(q:Quaternion):Quaternion{return [-q[0],-q[1],-q[2],q[3]];}
function rotate(q:Quaternion,p:Vec3):Vec3{
  const [x,y,z,w]=q;
  // q*v*q^-1 without building a temporary matrix.
  const u:Vec3=[y*p[2]-z*p[1],z*p[0]-x*p[2],x*p[1]-y*p[0]];
  const v:Vec3=[y*u[2]-z*u[1],z*u[0]-x*u[2],x*u[1]-y*u[0]];
  return [p[0]+2*(w*u[0]+v[0]),p[1]+2*(w*u[1]+v[1]),
    p[2]+2*(w*u[2]+v[2])];
}
function euler(q:Quaternion):Vec3{
  const [x,y,z,w]=q;
  // Stable for common CAD rotations. At gimbal lock, the two equivalent
  // Euler solutions both represent the same orientation.
  const pitch=Math.asin(Math.max(-1,Math.min(1,2*(w*y-z*x))));
  const roll=Math.atan2(2*(w*x+y*z),1-2*(x*x+y*y));
  const yaw=Math.atan2(2*(w*z+x*y),1-2*(y*y+z*z));
  return [roll*degrees,pitch*degrees,yaw*degrees];
}

export function validateGroupTransforms(doc:ModelDocument){
  const ids=new Set((doc.groups??[]).map(group=>group.id));
  for(const [id,transform] of Object.entries(doc.groupTransforms??{})){
    if(!ids.has(id))throw new Error('分组变换引用了不存在的分组');
    if(!Array.isArray(transform.position)||transform.position.length!==3||
      !Array.isArray(transform.rotation)||transform.rotation.length!==3||
      [...transform.position,...transform.rotation].some(n=>
        typeof n!=='number'||!Number.isFinite(n))||
      !Number.isFinite(transform.scale)||transform.scale<=0||transform.scale>1000)
      throw new Error('分组仿射变换参数无效');
  }
}

/** The logical group owns a local transform, not a separate geometry mesh.
 * Boolean cutters inherit their target's group because they are child scene
 * nodes in the feature graph, even when not explicitly listed as members.
 */
export function groupOwners(doc:ModelDocument):Map<string,string>{
  const owners=new Map<string,string>();
  for(const group of doc.groups??[]){
    for(const id of group.objectIds){
      if(owners.has(id))throw new Error('场景对象不能同时属于多个分组');
      owners.set(id,group.id);
    }
  }
  const booleanOwners=new Map(doc.features.booleans.map(step=>
    [step.toolId,step.targetId]));
  const resolve=(id:string,visited=new Set<string>()):string|undefined=>{
    if(visited.has(id))throw new Error('布尔工具父子关系存在循环引用');
    visited.add(id);
    const own=owners.get(id);
    if(own)return own;
    const parent=booleanOwners.get(id);
    return parent?resolve(parent,visited):undefined;
  };
  for(const node of doc.scene){
    const group=resolve(node.id);
    if(group)owners.set(node.id,group);
  }
  return owners;
}

export function worldScene(doc:ModelDocument):Map<string,SceneNode>{
  validateGroupTransforms(doc);
  const owners=groupOwners(doc);
  return new Map(doc.scene.map(node=>{
    const groupId=owners.get(node.id);
    const parent=groupId?doc.groupTransforms?.[groupId]:undefined;
    if(!parent)return [node.id,structuredClone(node)];
    const q=quaternion(parent.rotation);
    const offset=rotate(q,node.position.map(v=>v*parent.scale) as Vec3);
    return [node.id,{
      ...structuredClone(node),
      position:offset.map((v,i)=>v+parent.position[i]) as Vec3,
      rotation:euler(multiply(q,quaternion(node.rotation))),
      scale:node.scale.map(v=>v*parent.scale) as Vec3
    }];
  }));
}

/** All public scene_update commands use world coordinates. Convert to
 * canonical group-local values before mutation, including cutter offsets.
 */
export function localScenePatch(
  doc:ModelDocument,id:string,patch:Partial<SceneNode>
):Partial<SceneNode>{
  const groupId=groupOwners(doc).get(id);
  const parent=groupId?doc.groupTransforms?.[groupId]:undefined;
  if(!parent)return patch;
  const inverse=conjugate(quaternion(parent.rotation));
  return {
    ...patch,
    ...(patch.position?{
      position:rotate(inverse,patch.position.map((v,i)=>
        (v-parent.position[i])/parent.scale) as Vec3)
    }:{}),
    ...(patch.rotation?{
      rotation:euler(multiply(inverse,quaternion(patch.rotation)))
    }:{}),
    ...(patch.scale?{
      scale:patch.scale.map(value=>value/parent.scale) as Vec3
    }:{})
  };
}

/** Migrate an existing flat group to local coordinates without altering any
 * world-space point; pivot starts at the centroid of direct members. */
export function initializeGroup(doc:ModelDocument,id:string):GroupTransform{
  const group=doc.groups?.find(item=>item.id===id);
  if(!group)throw new Error('分组不存在');
  doc.groupTransforms??={};
  const existing=doc.groupTransforms[id];
  if(existing)return existing;
  if(!group.objectIds.length)throw new Error('分组没有成员');
  const nodes=new Map(doc.scene.map(node=>[node.id,node]));
  const members=group.objectIds.map(member=>{
    const node=nodes.get(member);
    if(!node)throw new Error('分组成员不存在：'+member);
    return node;
  });
  const center=[0,1,2].map(axis=>members.reduce((sum,node)=>
    sum+node.position[axis],0)/members.length) as Vec3;
  // Cutter positions must be made local along with their owner. Subsequent
  // parent motion uses the same derived group ownership for both.
  const owned=groupOwners(doc);
  for(const node of doc.scene.filter(node=>owned.get(node.id)===id))
    node.position=node.position.map((value,axis)=>value-center[axis]) as Vec3;
  const transform={...structuredClone(identity),position:center};
  doc.groupTransforms[id]=transform;
  return transform;
}

export function removeGroupPreservingWorld(doc:ModelDocument,id:string){
  if(!doc.groups?.some(group=>group.id===id))throw new Error('分组不存在');
  const group=groupOwners(doc),world=worldScene(doc);
  doc.groups=doc.groups.filter(item=>item.id!==id);
  delete doc.groupTransforms?.[id];
  for(const node of doc.scene.filter(item=>group.get(item.id)===id)){
    const resolved=world.get(node.id)!;
    node.position=resolved.position;
    node.rotation=resolved.rotation;
    node.scale=resolved.scale;
  }
}
