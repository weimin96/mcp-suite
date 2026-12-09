import type {ModelDocument,SceneHierarchy,SceneHierarchyLink,SceneHierarchyNode} from '@modra/shared';
import {groupOwners,worldScene} from './native-group-transform.js';

/** A read-only, deterministic scene hierarchy. Unlike geometry dependencies,
 * scene grouping is about selection and visibility organization. Boolean tools
 * live under their owner. Shell memberships are REFERENCES, not a second
 * parent relationship. Native v2 derives world coordinates from the stored
 * group-local TRS; this projection never mutates either representation.
 */
export function buildSceneHierarchy(document:ModelDocument):SceneHierarchy{
  const world=document.groupTransforms?worldScene(document):undefined;
  const owners=document.groupTransforms?groupOwners(document):undefined;
  const rootKey='project:'+document.metadata.id;
  const nodes:SceneHierarchyNode[]=[{
    key:rootKey,id:document.metadata.id,type:'project',
    name:document.metadata.name,parentKey:null,children:[]
  }];
  const byKey=new Map(nodes.map(node=>[node.key,node]));
  const links:SceneHierarchyLink[]=[];
  const add=(node:SceneHierarchyNode)=>{
    if(byKey.has(node.key))throw new Error('场景层级存在重复节点');
    byKey.set(node.key,node);
    nodes.push(node);
  };
  for(const group of document.groups??[]){
    const transform=document.groupTransforms?.[group.id];
    add({key:'group:'+group.id,id:group.id,type:'group',
      name:group.name,parentKey:rootKey,children:[],
      ...(transform?{position:[...transform.position],rotation:[...transform.rotation],
        scale:[transform.scale,transform.scale,transform.scale]}:{})});
  }
  for(const scene of document.scene){
    const resolved=world?.get(scene.id)??scene;
    const hasParent=Boolean(document.groupTransforms?.[owners?.get(scene.id)??'']);
    add({key:'object:'+scene.id,id:scene.id,type:'object',name:scene.name,
      parentKey:rootKey,children:[],geometryId:scene.geometryId,
      position:[...resolved.position],rotation:[...resolved.rotation],
      scale:[...resolved.scale],visible:scene.visible,
      ...(hasParent?{
        localPosition:[...scene.position],localRotation:[...scene.rotation],
        localScale:[...scene.scale]
      }:{})});
  }
  for(const shell of document.shells??[]){
    add({key:'shell:'+shell.id,id:shell.id,type:'shell',
      name:shell.name,parentKey:rootKey,children:[]});
  }
  const setParent=(childKey:string,parentKey:string,role:SceneHierarchyLink['role'])=>{
    const child=byKey.get(childKey),parent=byKey.get(parentKey);
    if(!child||!parent)throw new Error('场景层级引用的对象不存在');
    if(child.parentKey!==rootKey)
      throw new Error('场景对象不能同时属于多个父节点');
    if(childKey===parentKey)throw new Error('场景对象不能以自身作为父节点');
    child.parentKey=parentKey;
    links.push({from:parentKey,to:childKey,role});
  };
  for(const group of document.groups??[]){
    for(const id of group.objectIds)
      setParent('object:'+id,'group:'+group.id,'group-member');
  }
  for(const step of document.features.booleans){
    const cutter='object:'+step.toolId,owner='object:'+step.targetId;
    // Each Boolean cutter has one owner. Disabled steps still retain it.
    if(links.some(link=>link.role==='boolean-tool'&&link.to===cutter))
      throw new Error('同一个布尔工具不能属于多个目标');
    setParent(cutter,owner,'boolean-tool');
  }
  for(const shell of document.shells??[]){
    for(const id of shell.objectIds){
      const target='object:'+id;
      if(!byKey.has(target))throw new Error('B-rep 壳体引用的场景对象不存在');
      links.push({from:'shell:'+shell.id,to:target,role:'shell-reference'});
    }
  }
  // A broken parent graph (including future nested-group support) must fail
  // closed rather than causing an unbounded traversal in the client UI.
  for(const node of nodes){
    const visited=new Set<string>();
    let current:SceneHierarchyNode|undefined=node;
    while(current?.parentKey){
      if(visited.has(current.key))throw new Error('场景父子关系存在循环引用');
      visited.add(current.key);
      current=byKey.get(current.parentKey);
      if(!current)throw new Error('场景父节点不存在');
    }
  }
  for(const node of nodes){
    if(node.parentKey)byKey.get(node.parentKey)!.children.push(node.key);
  }
  return {
    projectId:document.metadata.id,revision:document.metadata.revision,
    rootKey,transformSpace:document.groupTransforms&&
      Object.keys(document.groupTransforms).length?'hierarchical':'absolute',
    instanceMode:document.scene.some(node=>node.geometryId!==node.id)||
      new Set(document.scene.map(node=>node.geometryId)).size<
      document.scene.length?'shared-geometry':'unique-geometry',
    nodes,links
  };
}
