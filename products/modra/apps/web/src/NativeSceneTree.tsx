import {useState,type ReactNode} from 'react';
import {Box,ChevronDown,ChevronRight,Eye,EyeOff,Layers3,Scissors} from 'lucide-react';
import type {ModelObject,SceneHierarchy,SceneHierarchyNode} from '@modra/shared';

/** Consume the authoritative server-side scene hierarchy instead of
 * reconstructing grouping and Boolean cutter ownership in the browser.
 * A scene object appears at exactly one tree position. */
export function NativeSceneTree({
  hierarchy,objects,selectedId,selectedGroupId,busy,onSelectObject,
  onSelectGroup,onVisibility
}:{
  hierarchy:SceneHierarchy;
  objects:ModelObject[];
  selectedId:string|null;selectedGroupId:string|null;busy:boolean;
  onSelectObject:(id:string)=>void;
  onSelectGroup:(id:string)=>void;
  onVisibility:(id:string,visible:boolean)=>void;
}){
  const [collapsed,setCollapsed]=useState<Set<string>>(()=>new Set());
  const byKey=new Map(hierarchy.nodes.map(node=>[node.key,node]));
  const byId=new Map(objects.map(object=>[object.id,object]));
  const geometryCounts=new Map<string,number>();
  for(const node of hierarchy.nodes.filter(node=>node.type==='object')){
    if(node.geometryId)
      geometryCounts.set(node.geometryId,(geometryCounts.get(node.geometryId)??0)+1);
  }
  const cutters=new Set(hierarchy.links.filter(link=>link.role==='boolean-tool')
    .map(link=>link.to));
  const toggle=(key:string)=>setCollapsed(current=>{
    const next=new Set(current);
    if(next.has(key))next.delete(key);else next.add(key);
    return next;
  });
  const renderNode=(key:string,depth:number):ReactNode=>{
    const node=byKey.get(key);
    if(!node)return null;
    const group=node.type==='group';
    const shell=node.type==='shell';
    const object=node.type==='object'?byId.get(node.id):undefined;
    const selected=group?selectedGroupId===node.id:
      node.type==='object'&&selectedId===node.id&&!selectedGroupId;
    const isExpanded=!collapsed.has(node.key);
    const isCutter=cutters.has(node.key);
    const canExpand=node.children.length>0;
    return <div className="native-tree-branch" key={node.key}>
      <div className={`native-tree-entry ${selected?'active':''}`}
        role="treeitem" aria-level={depth+1}
        aria-expanded={canExpand?isExpanded:undefined}
        aria-selected={selected} style={{paddingLeft:Math.min(3,depth)*13+4}}>
        <button type="button" className="native-tree-disclosure"
          aria-label={canExpand?(isExpanded?'折叠 '+node.name:'展开 '+node.name):undefined}
          disabled={!canExpand} onClick={()=>toggle(node.key)}>
          {canExpand?(isExpanded?<ChevronDown size={14}/>:<ChevronRight size={14}/>):null}
        </button>
        <button type="button" className="native-tree-target"
          disabled={shell} aria-current={selected?'true':undefined}
          onClick={()=>group?onSelectGroup(node.id):onSelectObject(node.id)}
          title={node.name}>
          {group?<Layers3 size={15}/>:isCutter?<Scissors size={15}/>:<Box size={15}/>}
          <span>{node.name}</span>
          {group&&<small>{node.children.length}</small>}
          {object&&(geometryCounts.get(node.geometryId??'')??0)>1&&
            <small className="native-tree-link" title="共享几何定义">联</small>}
        </button>
        {object&&<button type="button" className="native-tree-visibility"
          disabled={busy} title={object.visible?'隐藏对象':'显示对象'}
          aria-label={(object.visible?'隐藏 ':'显示 ')+object.name}
          onClick={()=>onVisibility(object.id,!object.visible)}>
          {object.visible?<Eye size={14}/>:<EyeOff size={14}/>}
        </button>}
      </div>
      {canExpand&&isExpanded&&node.children.map(child=>renderNode(child,depth+1))}
    </div>;
  };
  const root=byKey.get(hierarchy.rootKey);
  return <div className="native-scene-tree" role="tree" aria-label="场景树">
    {root?.children.map(key=>renderNode(key,0))}
    {!root?.children.length&&<div className="native-tree-empty">当前没有对象</div>}
  </div>;
}
