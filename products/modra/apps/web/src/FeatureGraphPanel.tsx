import {useMemo} from 'react';
import {Box,ChevronRight,GitBranch,Link2,Layers3,Scissors,Workflow} from 'lucide-react';
import type {FeatureGraph} from '@modra/shared';

const outputLabel:Record<FeatureGraph['nodes'][number]['output'],string>={
  solid:'实体',curve:'曲线',surface:'曲面',profile:'截面',
  assembly:'装配',shell:'壳体'
};
const relationLabel:Record<FeatureGraph['edges'][number]['role'],string>={
  profile:'截面',path:'路径',loft:'放样截面',boolean:'布尔工具',surface:'壳体曲面'
};
const operationLabel={subtract:'差集',union:'并集',intersect:'交集'};

/** Read-only projection of the exact server-derived feature DAG. Actions
 * navigate existing objects or open the B-rep shell dialog; they never mutate
 * the project or invent a second frontend feature state.
 */
export function FeatureGraphPanel({graph,selectedId,onSelect,onOpenShell,previewing}:{
  graph:FeatureGraph|null;selectedId:string|null;onSelect:(id:string)=>void;
  onOpenShell:()=>void;previewing:boolean;
}){
  const indexed=useMemo(()=>new Map(graph?.nodes.map(node=>[node.id,node])??[]),[graph]);
  const inputs=useMemo(()=>{
    const map=new Map<string,FeatureGraph['edges']>();
    for(const edge of graph?.edges??[]){
      const list=map.get(edge.to)??[];list.push(edge);map.set(edge.to,list);
    }
    return map;
  },[graph]);
  const influence=useMemo(()=>{
    const visited=new Set<string>();
    if(!selectedId||!graph||!indexed.has(selectedId))return visited;
    const queue=[selectedId];
    while(queue.length){
      const id=queue.shift()!;
      for(const edge of graph.edges){
        if(edge.role==='boolean'&&edge.enabled===false)continue;
        if(edge.from===id&&!visited.has(edge.to)){
          visited.add(edge.to);queue.push(edge.to);
        }
      }
    }
    return visited;
  },[graph,selectedId,indexed]);
  if(!graph)return <div className="feature-tree-content"><div className="sidebar-empty">正在读取特征图</div></div>;
  const selected=selectedId?indexed.get(selectedId):undefined;
  return <div className="feature-tree-content">
    <div className="feature-tree-summary">
      <Workflow size={16}/>
      <span>{graph.nodes.filter(node=>node.entity==='object').length} 个对象</span>
      <span>{graph.steps.length} 个布尔特征</span>
    </div>
    {previewing&&<div className="feature-tree-hint">当前展示已提交版本，预览提交后更新特征依赖。</div>}
    <div className="feature-tree-label">依赖重建顺序 · v{graph.revision}</div>
    {graph.order.map((id,index)=>{
      const node=indexed.get(id)!;
      const edges=inputs.get(id)??[];
      const highlighted=influence.has(id);
      return <div key={id} className={'feature-tree-node'+
        (node.id===selectedId?' active':'')+(highlighted?' influenced':'')}>
        <button type="button" className="feature-tree-node-main"
          title={node.name} onClick={()=>node.entity==='shell'?onOpenShell():onSelect(node.id)}>
          <span className="feature-tree-order">{index+1}</span>
          {node.role==='boolean_tool'?<Scissors size={14}/>:
            node.entity==='shell'?<Layers3 size={14}/>:<Box size={14}/>}
          <span className="feature-tree-node-title">{node.name}</span>
          <span className="feature-tree-node-kind">{outputLabel[node.output]}</span>
        </button>
        {edges.length>0&&<div className="feature-tree-inputs">
          {edges.map((edge,i)=>{
            const source=indexed.get(edge.from);
            return <button type="button" key={i}
              title={'查看'+relationLabel[edge.role]+'：'+(source?.name??edge.from)}
              onClick={()=>onSelect(edge.from)}>
              <Link2 size={12}/>
              <span>{edge.role==='boolean'&&edge.enabled===false?'停用工具':relationLabel[edge.role]}</span>
              <span>{source?.name??'引用丢失'}</span>
            </button>;
          })}
        </div>}
        {graph.steps.filter(step=>step.targetId===id).map(step=>{
          const cutter=indexed.get(step.toolId);
          return <button type="button" key={step.id} className={'feature-tree-step'+(step.enabled?'':' is-disabled')}
            title={'布尔特征 '+step.id} onClick={()=>onSelect(step.toolId)}>
            <Scissors size={12}/>
            <span>{step.enabled?operationLabel[step.operation]:'停用 · '+operationLabel[step.operation]}</span>
            <span>{cutter?.name??step.toolId}</span>
            <ChevronRight size={12}/>
          </button>;
        })}
      </div>;
    })}
    {selected&&<div className="feature-tree-impact">
      <div><GitBranch size={14}/>「{selected.name}」的影响范围</div>
      <p>直接或间接依赖此对象的其他对象与壳体共 {influence.size} 个。</p>
      {[...influence].map(id=>{
        const child=indexed.get(id);
        if(!child)return null;
        return <button key={id} onClick={()=>child.entity==='shell'?onOpenShell():onSelect(id)}
          type="button">{child.name}<ChevronRight size={12}/></button>;
      })}
    </div>}
  </div>;
}
