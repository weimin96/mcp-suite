import {useState} from 'react';
import {Layers3,Plus,Trash2,X} from 'lucide-react';
import type {ModelObject,Project,Vec3} from '@modra/shared';

function OffsetFields({offset,onChange}:{
  offset:Vec3;onChange:(offset:Vec3)=>void;
}){
  return <div className="vector-fields">
    {(['X','Y','Z'] as const).map((axis,index)=><label className="number-field" key={axis}>
      <span>{axis} (mm)</span>
      <input type="number" step="1" aria-label={`偏移 ${axis}`} value={offset[index]}
        onChange={event=>{
          const parsed=Number(event.currentTarget.value);
          if(Number.isFinite(parsed))onChange(offset.map((v,i)=>i===index?parsed:v) as Vec3);
        }}/>
    </label>)}
  </div>;
}

export function ArrayDialog({object,loading,onClose,onApply}:{
  object:ModelObject;loading:boolean;onClose:()=>void;
  onApply:(count:number,offset:Vec3)=>void;
}){
  const [count,setCount]=useState(3);
  const [offset,setOffset]=useState<Vec3>([50,0,0]);
  return <div className="modal-backdrop" onMouseDown={e=>{if(e.target===e.currentTarget)onClose();}}>
    <form className="modal" role="dialog" aria-modal="true" aria-label="阵列复制"
      onSubmit={e=>{e.preventDefault();onApply(count,offset);}}>
      <div className="modal-header"><h2>阵列复制 · {object.name}</h2>
        <button className="icon-button" type="button" aria-label="关闭" onClick={onClose}><X size={18}/></button>
      </div>
      <div className="modal-body scene-operation-form">
        <label className="number-field"><span>新增副本数量</span>
          <input aria-label="阵列副本数量" type="number" min={1} max={20} step={1} required
            value={count} onChange={e=>setCount(Number(e.target.value))}/>
        </label>
        <span className="field-label">每个副本的递增偏移</span>
        <OffsetFields offset={offset} onChange={setOffset}/>
        <button type="submit" className="primary-button" disabled={loading||!Number.isInteger(count)||
          count<1||count>20||offset.every(value=>value===0)}>创建阵列</button>
      </div>
    </form>
  </div>;
}

export function GroupDialog({project,loading,onClose,onCreate,onMove,onRemove}:{
  project:Project;loading:boolean;onClose:()=>void;
  onCreate:(name:string,objectIds:string[])=>void;
  onMove:(id:string,offset:Vec3)=>void;onRemove:(id:string)=>void;
}){
  const [name,setName]=useState('新分组');
  const [selected,setSelected]=useState<string[]>([]);
  const [activeGroup,setActiveGroup]=useState<string|null>(null);
  const [offset,setOffset]=useState<Vec3>([10,0,0]);
  const memberIds=new Set((project.groups??[]).flatMap(g=>g.objectIds));
  const tools=new Set(project.objects.flatMap(o=>o.modifiers?.map(m=>m.toolId)??[]));
  const available=project.objects.filter(o=>!tools.has(o.id)&&!memberIds.has(o.id));
  return <div className="modal-backdrop" onMouseDown={e=>{if(e.target===e.currentTarget)onClose();}}>
    <div className="modal" role="dialog" aria-modal="true" aria-label="对象分组">
      <div className="modal-header"><h2>对象分组</h2>
        <button className="icon-button" type="button" aria-label="关闭" onClick={onClose}><X size={18}/></button>
      </div>
      <div className="modal-body scene-operation-form">
        {(project.groups??[]).map(group=><div className="scene-group-row" key={group.id}>
          <div className="scene-group-name"><Layers3 size={15}/>
            <strong>{group.name}</strong><span>{group.objectIds.length} 个对象</span>
          </div>
          <div className="scene-group-actions">
            <button type="button" disabled={loading} onClick={()=>
              setActiveGroup(activeGroup===group.id?null:group.id)}>整体平移</button>
            <button type="button" aria-label={`解除分组 ${group.name}`} disabled={loading}
              onClick={()=>onRemove(group.id)}><Trash2 size={15}/></button>
          </div>
          {activeGroup===group.id&&<div className="scene-group-move">
            <OffsetFields offset={offset} onChange={setOffset}/>
            <button type="button" className="primary-button" disabled={loading||offset.every(v=>v===0)}
              onClick={()=>onMove(group.id,offset)}>应用平移</button>
          </div>}
        </div>)}
        <div className="field-label">创建分组</div>
        <label className="text-field"><span>名称</span>
          <input aria-label="分组名称" maxLength={80} value={name}
            onChange={e=>setName(e.currentTarget.value)}/>
        </label>
        <div className="scene-group-members">
          {available.map(object=><label key={object.id}>
            <input type="checkbox" checked={selected.includes(object.id)} disabled={loading}
              onChange={event=>setSelected(prev=>event.target.checked?[...prev,object.id]:
                prev.filter(id=>id!==object.id))}/>
            <span>{object.name}</span>
          </label>)}
          {available.length<2&&<span className="scene-group-empty">至少需要两个未分组对象</span>}
        </div>
        <button type="button" className="primary-button" disabled={loading||selected.length<2||!name.trim()}
          onClick={()=>onCreate(name.trim(),selected)}><Plus size={15}/>创建分组</button>
      </div>
    </div>
  </div>;
}
