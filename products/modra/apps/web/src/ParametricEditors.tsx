import {Plus,Trash2} from 'lucide-react';
import type {LoftSection,Vec2,Vec3} from '@modra/shared';
import {SketchEditor,appendSketchVertex} from './SketchEditor';

function Coordinate({value,label,disabled,onChange}:{
  value:number;label:string;disabled:boolean;onChange:(value:number)=>void;
}){
  return <input aria-label={label} key={value} type="number" step="1" defaultValue={value}
    disabled={disabled} onKeyDown={event=>{if(event.key==='Enter')event.currentTarget.blur();}}
    onBlur={event=>{
      const parsed=Number(event.currentTarget.value);
      if(event.currentTarget.value.trim()&&Number.isFinite(parsed)&&parsed!==value)onChange(parsed);
      event.currentTarget.value=String(value);
    }}/>;
}

export function PathEditor({points,disabled,minPoints,onChange}:{
  points:Vec3[];disabled:boolean;minPoints:number;onChange:(points:Vec3[])=>void;
}){
  return <div className="path-editor">
    <div className="path-column-head"><span>点</span><span>X</span><span>Y</span><span>Z</span><span/></div>
    {points.map((p,index)=><div className="path-point-row" key={index}>
      <span>{index+1}</span>
      {([0,1,2] as const).map(axis=><Coordinate key={axis} value={p[axis]} disabled={disabled}
        label={`路径点 ${index+1} ${['X','Y','Z'][axis]}`}
        onChange={value=>onChange(points.map((point,i)=>
          i===index?point.map((v,j)=>j===axis?value:v) as Vec3:point))}/>)}
      <button type="button" aria-label={`删除路径点 ${index+1}`} disabled={disabled||points.length<=minPoints}
        onClick={()=>onChange(points.filter((_,i)=>i!==index))}><Trash2 size={13}/></button>
    </div>)}
    <button type="button" className="property-add" disabled={disabled||points.length>=32}
      onClick={()=>{
        const last=points[points.length-1],previous=points[points.length-2];
        onChange([...points,last.map((v,i)=>v+(v-previous[i])) as Vec3]);
      }}><Plus size={15}/>添加路径点</button>
  </div>;
}

export function LoftEditor({sections,disabled,onChange}:{
  sections:LoftSection[];disabled:boolean;onChange:(sections:LoftSection[])=>void;
}){
  const update=(index:number,patch:Partial<LoftSection>)=>
    onChange(sections.map((section,i)=>i===index?{...section,...patch}:section));
  return <div className="loft-editor">
    {sections.map((section,index)=><div key={index} className="loft-section">
      <div className="loft-section-heading">
        <strong>截面 {index+1}</strong>
        <button type="button" aria-label={`删除截面 ${index+1}`}
          disabled={disabled||sections.length<=2} onClick={()=>onChange(sections.filter((_,i)=>i!==index))}>
          <Trash2 size={14}/>
        </button>
      </div>
      <label className="number-field"><span>标高 mm</span>
        <Coordinate label={`截面 ${index+1} 标高`} value={section.height} disabled={disabled}
          onChange={height=>update(index,{height})}/>
      </label>
      <SketchEditor points={section.points} holes={[]} constraints={[]}
        allowHoles={false} allowConstraints={false} allowTopologyChanges={false} disabled={disabled}
        onChange={(points:Vec2[])=>update(index,{points})}
        onHolesChange={()=>{}} onConstraintsChange={()=>{}}/>
    </div>)}
    <button type="button" className="property-add" disabled={disabled||sections[0].points.length>=32}
      onClick={()=>onChange(sections.map(section=>({...section,points:appendSketchVertex(section.points)})))}>
      <Plus size={15}/>所有截面增加对应顶点
    </button>
    <button type="button" className="property-add" disabled={disabled||sections[0].points.length<=3}
      onClick={()=>onChange(sections.map(section=>({...section,points:section.points.slice(0,-1)})))}>
      <Trash2 size={15}/>所有截面删除末尾顶点
    </button>
    <button type="button" className="property-add" disabled={disabled||sections.length>=8}
      onClick={()=>{
        const last=sections[sections.length-1],previous=sections[sections.length-2];
        onChange([...sections,{height:last.height+Math.max(5,last.height-previous.height),
          points:last.points.map(p=>[...p] as Vec2)}]);
      }}><Plus size={15}/>添加放样截面</button>
  </div>;
}
