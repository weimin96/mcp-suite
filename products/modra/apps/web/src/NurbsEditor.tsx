import {Plus,Trash2} from 'lucide-react';
import type {NurbsControlPoint,NurbsCurve,NurbsSurface,TrimLoop,Vec2,Vec3} from '@modra/shared';

export function clampedKnots(count:number,degree:number):number[]{
  const internal=count-degree-1;
  return [...Array(degree+1).fill(0),
    ...Array.from({length:internal},(_,i)=>(i+1)/(internal+1)),
    ...Array(degree+1).fill(1)];
}
function Numeric({value,label,disabled,step=1,onChange}:{
  value:number;label:string;disabled:boolean;step?:number;onChange:(next:number)=>void;
}){
  return <input type="number" aria-label={label} key={value} defaultValue={value}
    disabled={disabled} step={step}
    onKeyDown={event=>{if(event.key==='Enter')event.currentTarget.blur();}}
    onBlur={event=>{
      const next=Number(event.currentTarget.value);
      if(event.currentTarget.value.trim()&&Number.isFinite(next)&&next!==value)onChange(next);
      event.currentTarget.value=String(value);
    }}/>;
}
function KnotVector({values,disabled,onChange,title}:{
  values:number[];disabled:boolean;title:string;onChange:(knots:number[])=>void;
}){
  return <label className="nurbs-knots"><span>{title} · {values.length} 个节点</span>
    <input aria-label={title} key={values.join(',')}
      defaultValue={values.join(', ')} disabled={disabled}
      onKeyDown={event=>{if(event.key==='Enter')event.currentTarget.blur();}}
      onBlur={event=>{
        const raw=event.currentTarget.value.trim().split(/[\s,]+/).map(Number);
        if(raw.length===values.length&&raw.every(Number.isFinite)&&
          raw.some((n,i)=>n!==values[i]))onChange(raw);
        event.currentTarget.value=values.join(', ');
      }}/>
  </label>;
}
function ControlRow({value,label,disabled,onChange}:{
  value:NurbsControlPoint;label:string;disabled:boolean;
  onChange:(point:NurbsControlPoint)=>void;
}){
  return <div className="nurbs-point-row">
    {([0,1,2] as const).map(axis=><Numeric key={axis} value={value.point[axis]}
      label={label+' '+['X','Y','Z'][axis]} disabled={disabled}
      onChange={coord=>onChange({...value,
        point:value.point.map((previous,i)=>i===axis?coord:previous) as Vec3})}/>)}
    <Numeric value={value.weight} label={label+' 权重'} step={0.05}
      disabled={disabled} onChange={weight=>onChange({...value,weight})}/>
  </div>;
}
function Degree({title,value,count,disabled,onChange}:{
  title:string;value:number;count:number;disabled:boolean;onChange:(degree:number)=>void;
}){
  return <label className="nurbs-degree"><span>{title}</span>
    <select aria-label={title} value={value} disabled={disabled}
      onChange={event=>onChange(Number(event.currentTarget.value))}>
      {Array.from({length:Math.min(5,count-1)},(_,i)=><option key={i} value={i+1}>{i+1}</option>)}
    </select>
  </label>;
}
function nextControl(points:NurbsControlPoint[]):NurbsControlPoint{
  const last=points.at(-1)!,before=points.at(-2)!;
  return {point:last.point.map((v,i)=>v+(v-before.point[i])) as Vec3,weight:last.weight};
}
export function NurbsCurveEditor({curve,disabled,onChange}:{
  curve:NurbsCurve;disabled:boolean;onChange:(curve:NurbsCurve)=>void;
}){
  const update=(i:number,control:NurbsControlPoint)=>
    onChange({...curve,controls:curve.controls.map((old,j)=>i===j?control:old)});
  return <div className="nurbs-editor">
    <Degree title="曲线次数" count={curve.controls.length} value={curve.degree}
      disabled={disabled} onChange={degree=>onChange({...curve,degree,
        knots:clampedKnots(curve.controls.length,degree)})}/>
    <KnotVector title="曲线节点向量" values={curve.knots} disabled={disabled}
      onChange={knots=>onChange({...curve,knots})}/>
    <div className="nurbs-point-head"><span>X</span><span>Y</span><span>Z</span><span>权重</span></div>
    {curve.controls.map((control,index)=><div key={index}>
      <div className="nurbs-control-label"><span>P{index}</span>
        <button type="button" aria-label={'删除曲线控制点 '+index}
          disabled={disabled||curve.controls.length<=curve.degree+1}
          onClick={()=>onChange({...curve,
            controls:curve.controls.filter((_,i)=>i!==index),
            knots:clampedKnots(curve.controls.length-1,curve.degree)
          })}><Trash2 size={13}/></button>
      </div>
      <ControlRow value={control} label={'曲线控制点 '+index} disabled={disabled}
        onChange={value=>update(index,value)}/>
    </div>)}
    <button type="button" className="property-add" disabled={disabled||curve.controls.length>=24}
      onClick={()=>onChange({...curve,controls:[...curve.controls,nextControl(curve.controls)],
        knots:clampedKnots(curve.controls.length+1,curve.degree)})}>
      <Plus size={14}/>新增控制点
    </button>
  </div>;
}

export function NurbsSurfaceEditor({surface,disabled,onChange}:{
  surface:NurbsSurface;disabled:boolean;onChange:(surface:NurbsSurface)=>void;
}){
  const rows=surface.controls.length,cols=surface.controls[0].length;
  const update=(u:number,v:number,point:NurbsControlPoint)=>
    onChange({...surface,controls:surface.controls.map((row,i)=>
      i===u?row.map((p,j)=>j===v?point:p):row)});
  const appendU=()=>onChange({...surface,
    controls:[...surface.controls,surface.controls.at(-1)!.map((p,j)=>
      nextControl(surface.controls.map(row=>row[j])))],
    knotsU:clampedKnots(rows+1,surface.degreeU)});
  const appendV=()=>onChange({...surface,
    controls:surface.controls.map(row=>[...row,nextControl(row)]),
    knotsV:clampedKnots(cols+1,surface.degreeV)});
  return <div className="nurbs-editor">
    <div className="nurbs-degrees">
      <Degree title="U 向次数" count={rows} value={surface.degreeU} disabled={disabled}
        onChange={degreeU=>onChange({...surface,degreeU,
          knotsU:clampedKnots(rows,degreeU)})}/>
      <Degree title="V 向次数" count={cols} value={surface.degreeV} disabled={disabled}
        onChange={degreeV=>onChange({...surface,degreeV,
          knotsV:clampedKnots(cols,degreeV)})}/>
    </div>
    <KnotVector title="U 向节点向量" values={surface.knotsU} disabled={disabled}
      onChange={knotsU=>onChange({...surface,knotsU})}/>
    <KnotVector title="V 向节点向量" values={surface.knotsV} disabled={disabled}
      onChange={knotsV=>onChange({...surface,knotsV})}/>
    <div className="nurbs-point-head"><span>X</span><span>Y</span><span>Z</span><span>权重</span></div>
    {surface.controls.map((row,u)=><details key={u} className="nurbs-control-group" open={u===0}>
      <summary>U{u} · {cols} 个控制点</summary>
      {row.map((point,v)=><div key={v}>
        <span className="nurbs-cell-label">U{u} / V{v}</span>
        <ControlRow value={point} label={'曲面 U'+u+' V'+v} disabled={disabled}
          onChange={control=>update(u,v,control)}/>
      </div>)}
    </details>)}
    <div className="nurbs-grid-buttons">
      <button type="button" className="property-add" disabled={disabled||rows>=16}
        onClick={appendU}><Plus size={14}/>添加 U 行</button>
      <button type="button" className="property-add" disabled={disabled||cols>=16}
        onClick={appendV}><Plus size={14}/>添加 V 列</button>
      <button type="button" className="property-add" disabled={disabled||rows<=surface.degreeU+1}
        onClick={()=>onChange({...surface,controls:surface.controls.slice(0,-1),
          knotsU:clampedKnots(rows-1,surface.degreeU)})}><Trash2 size={14}/>删除 U 行</button>
      <button type="button" className="property-add" disabled={disabled||cols<=surface.degreeV+1}
        onClick={()=>onChange({...surface,controls:surface.controls.map(row=>row.slice(0,-1)),
          knotsV:clampedKnots(cols-1,surface.degreeV)})}><Trash2 size={14}/>删除 V 列</button>
    </div>
    <NurbsTrimEditor surface={surface} disabled={disabled} onChange={onChange}/>
  </div>;
}

const trimVertices=(vertices:Vec2[])=>vertices.map(uv=>({id:crypto.randomUUID(),uv}));
function rectangle(u0:number,u1:number,v0:number,v1:number,role:'outer'|'hole'):TrimLoop{
  const uv:Vec2[]=role==='outer'?
    [[u0,v0],[u1,v0],[u1,v1],[u0,v1]]:
    [[u0,v0],[u0,v1],[u1,v1],[u1,v0]];
  return {id:crypto.randomUUID(),role,vertices:trimVertices(uv)};
}
function NurbsTrimEditor({surface,disabled,onChange}:{
  surface:NurbsSurface;disabled:boolean;onChange:(surface:NurbsSurface)=>void;
}){
  const loops=surface.trimLoops??[];
  const knots=surface.knotsU,knotsV=surface.knotsV;
  const [u0,u1]=[knots[surface.degreeU],knots[surface.controls.length]];
  const [v0,v1]=[knotsV[surface.degreeV],knotsV[surface.controls[0].length]];
  const change=(trimLoops:TrimLoop[])=>onChange({...surface,trimLoops});
  const updateLoop=(index:number,next:TrimLoop)=>
    change(loops.map((old,i)=>i===index?next:old));
  return <div className="nurbs-trim-editor">
    <div className="nurbs-control-label">
      <strong>参数域修剪</strong>
      <span>{loops.length?'开放壳 · 1 个面 / '+loops.length+' 个环':'整个参数域'}</span>
    </div>
    {loops.length===0?
      <button type="button" className="property-add" disabled={disabled}
        onClick={()=>change([rectangle(
          u0+(u1-u0)*0.1,u1-(u1-u0)*0.1,
          v0+(v1-v0)*0.1,v1-(v1-v0)*0.1,'outer'
        )])}><Plus size={14}/>添加外修剪边界</button>:
      <>
        {loops.map((loop,index)=><details key={loop.id} className="nurbs-control-group" open={index===0}>
          <summary>{loop.role==='outer'?'外边界':'内孔 '+index} · {loop.vertices.length} 顶点</summary>
          <div className="nurbs-trim-id">{loop.id}</div>
          <div className="nurbs-point-head trim"><span>顶点</span><span>U</span><span>V</span><span/></div>
          {loop.vertices.map((vertex,j)=><div key={vertex.id} className="nurbs-trim-row">
            <span>P{j}</span>
            {([0,1] as const).map(axis=><Numeric key={axis} value={vertex.uv[axis]}
              label={(loop.role==='outer'?'外边界':'内孔'+index)+' 顶点'+j+' '+['U','V'][axis]}
              disabled={disabled} step={0.01} onChange={value=>updateLoop(index,{
                ...loop,vertices:loop.vertices.map((item,k)=>k===j?{
                  ...item,uv:item.uv.map((old,a)=>a===axis?value:old) as Vec2
                }:item)
              })}/>)}
            <button type="button" aria-label={'删除修剪顶点 '+index+'-'+j}
              disabled={disabled||loop.vertices.length<=3}
              onClick={()=>updateLoop(index,{...loop,
                vertices:loop.vertices.filter((_,k)=>k!==j)})}>
              <Trash2 size={13}/>
            </button>
          </div>)}
          <div className="nurbs-grid-buttons">
            <button type="button" className="property-add"
              disabled={disabled||loop.vertices.length>=32}
              onClick={()=>{
                const last=loop.vertices.at(-1)!,first=loop.vertices[0];
                updateLoop(index,{...loop,vertices:[...loop.vertices,{
                  id:crypto.randomUUID(),
                  uv:last.uv.map((n,a)=>(n+first.uv[a])/2) as Vec2
                }]});
              }}><Plus size={13}/>增加顶点</button>
            {index>0&&<button type="button" className="property-add"
              disabled={disabled} onClick={()=>change(loops.filter((_,i)=>i!==index))}>
              <Trash2 size={13}/>删除内孔
            </button>}
          </div>
        </details>)}
        <div className="nurbs-grid-buttons">
          <button type="button" className="property-add"
            disabled={disabled||loops.length>=9}
            onClick={()=>{
              const ring=loops[0].vertices.map(vertex=>vertex.uv);
              const minU=Math.min(...ring.map(p=>p[0])),maxU=Math.max(...ring.map(p=>p[0]));
              const minV=Math.min(...ring.map(p=>p[1])),maxV=Math.max(...ring.map(p=>p[1]));
              const width=maxU-minU,height=maxV-minV;
              change([...loops,rectangle(
                minU+width*0.42,minU+width*0.58,
                minV+height*0.42,minV+height*0.58,'hole'
              )]);
            }}><Plus size={14}/>添加内孔</button>
          <button type="button" className="property-add" disabled={disabled}
            onClick={()=>change([])}><Trash2 size={14}/>清除修剪</button>
        </div>
      </>}
  </div>;
}
