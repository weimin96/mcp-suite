import {useState} from 'react';
import {Plus,Trash2} from 'lucide-react';
import type {SketchConstraint,Vec2} from '@modra/shared';

const pointInside=(p:Vec2,ring:Vec2[]):boolean=>{
  let inside=false;
  for(let i=0,j=ring.length-1;i<ring.length;j=i++){
    const a=ring[i],b=ring[j];
    if((a[1]>p[1])!==(b[1]>p[1]) &&
      p[0]<(b[0]-a[0])*(p[1]-a[1])/(b[1]-a[1])+a[0])inside=!inside;
  }
  return inside;
};
const cross=(a:Vec2,b:Vec2,c:Vec2)=>(b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0]);
const intersect=(a:Vec2,b:Vec2,c:Vec2,d:Vec2)=>{
  const o1=cross(a,b,c),o2=cross(a,b,d),o3=cross(c,d,a),o4=cross(c,d,b);
  const on=(p:Vec2,q:Vec2,r:Vec2)=>Math.abs(cross(p,q,r))<1e-6&&
    r[0]>=Math.min(p[0],q[0])-1e-6&&r[0]<=Math.max(p[0],q[0])+1e-6&&
    r[1]>=Math.min(p[1],q[1])-1e-6&&r[1]<=Math.max(p[1],q[1])+1e-6;
  return o1*o2<0&&o3*o4<0||on(a,b,c)||on(a,b,d)||on(c,d,a)||on(c,d,b);
};
const crossing=(a:Vec2[],b:Vec2[])=>a.some((p,i)=>b.some((q,j)=>
  intersect(p,a[(i+1)%a.length],q,b[(j+1)%b.length])));

/** Find a rectangle fully enclosed by the outer contour and disjoint from existing holes. */
function proposeHole(outer:Vec2[],holes:Vec2[][]):Vec2[]|null{
  const minX=Math.min(...outer.map(p=>p[0])),maxX=Math.max(...outer.map(p=>p[0]));
  const minY=Math.min(...outer.map(p=>p[1])),maxY=Math.max(...outer.map(p=>p[1]));
  const width=maxX-minX,height=maxY-minY;
  const half=Math.min(width,height)/10;
  if(half<0.1)return null;
  for(const j of [3,2,4,1,5,0,6]){
    for(const i of [3,2,4,1,5,0,6]){
      const x=minX+width*(i+0.5)/7,y=minY+height*(j+0.5)/7;
      const square:Vec2[]=[
        [x-half,y-half],[x+half,y-half],[x+half,y+half],[x-half,y+half]
      ];
      if(!square.every(p=>pointInside(p,outer))||crossing(square,outer))continue;
      if(holes.some(h=>crossing(square,h)||square.some(p=>pointInside(p,h))||
        h.some(p=>pointInside(p,square))))continue;
      return square.map(p=>p.map(v=>Math.round(v*100)/100) as Vec2);
    }
  }
  return null;
}

export function appendSketchVertex(points:Vec2[]):Vec2[]{
  const a=points[points.length-1],b=points[0];
  const dx=b[0]-a[0],dy=b[1]-a[1],len=Math.hypot(dx,dy);
  if(len<1e-6)return points;
  const area=points.reduce((sum,p,i)=>sum+p[0]*points[(i+1)%points.length][1]-
    points[(i+1)%points.length][0]*p[1],0);
  const sign=Math.sign(area)||1;
  const off=Math.max(len*0.25,1);
  return [...points,[(a[0]+b[0])/2+sign*dy/len*off,(a[1]+b[1])/2-sign*dx/len*off]];
}

function RingEditor({points,label,ringIndex,constraints,disabled,allowConstraints=true,allowTopologyChanges=true,onChange,onConstraintsChange}:{
  points:Vec2[];label:string;ringIndex:number;constraints:SketchConstraint[];
  disabled:boolean;allowConstraints?:boolean;allowTopologyChanges?:boolean;onChange:(points:Vec2[])=>void;
  onConstraintsChange:(constraints:SketchConstraint[])=>void;
}){
  const lockedStructure=constraints.some(c=>c.ring===ringIndex);
  const update=(index:number,axis:0|1,value:number)=>{
    const copy=points.map(p=>[...p] as Vec2);
    copy[index][axis]=value;
    onChange(copy);
  };
  return <div className="sketch-ring">
    <div className="sketch-column-head"><span>点</span><span>X (mm)</span><span>Z (mm)</span><span/></div>
    {points.map((point,i)=><div className="sketch-point-row" key={i}>
      <span>{i+1}</span>
      {([0,1] as const).map(axis=><input key={axis+':'+point[axis]}
        aria-label={`${label}顶点 ${i+1} ${axis===0?'X':'Z'}`}
        type="number" step="1" defaultValue={point[axis]} disabled={disabled}
        onKeyDown={event=>{if(event.key==='Enter')event.currentTarget.blur();}}
        onBlur={event=>{
          const value=Number(event.currentTarget.value);
          if(event.currentTarget.value.trim()&&Number.isFinite(value)&&value!==point[axis]){
            update(i,axis,value);
            event.currentTarget.value=String(point[axis]);
          }
        }}/>)}
      {allowTopologyChanges&&<button type="button" aria-label={`${label}删除顶点 ${i+1}`}
        title={lockedStructure?'请先移除本轮廓的线段约束':'删除顶点'}
        disabled={disabled||points.length<=3||lockedStructure}
        onClick={()=>onChange(points.filter((_,index)=>index!==i))}><Trash2 size={13}/></button>}
    </div>)}
    {allowTopologyChanges&&<button type="button" className="property-add" onClick={()=>onChange(appendSketchVertex(points))}
      disabled={disabled||points.length>=32||lockedStructure}>
      <Plus size={15}/>添加顶点
    </button>}
    {allowConstraints&&<div className="sketch-constraints">
      <span className="sketch-constraint-title">线段约束</span>
      {points.map((_,edge)=>{
        const existing=constraints.find(c=>c.ring===ringIndex&&c.edge===edge);
        return <label key={edge} className="sketch-constraint-row">
          <span>{edge+1} → {(edge+1)%points.length+1}</span>
          <select aria-label={`${label||'外轮廓 '}线段 ${edge+1} 约束`}
            disabled={disabled} value={existing?.type??''}
            onChange={event=>{
              const type=event.currentTarget.value as SketchConstraint['type']|'';
              const remaining=constraints.filter(c=>!(c.ring===ringIndex&&c.edge===edge));
              onConstraintsChange(type?[...remaining,{
                id:existing?.id??crypto.randomUUID(),ring:ringIndex,edge,type
              }]:remaining);
            }}>
            <option value="">无</option>
            <option value="horizontal">水平</option>
            <option value="vertical">垂直</option>
          </select>
        </label>;
      })}
    </div>}
  </div>;
}

export function SketchEditor({points,holes,constraints,disabled,allowHoles=true,allowConstraints=true,allowTopologyChanges=true,onChange,onHolesChange,onConstraintsChange}:{
  points:Vec2[];holes:Vec2[][];constraints:SketchConstraint[];disabled:boolean;
  allowHoles?:boolean;allowConstraints?:boolean;allowTopologyChanges?:boolean;
  onChange:(points:Vec2[])=>void;onHolesChange:(holes:Vec2[][],removedIndex?:number)=>void;
  onConstraintsChange:(constraints:SketchConstraint[])=>void;
}){
  const [message,setMessage]=useState('');
  const all=[points,...holes];
  const minX=Math.min(...all.flat().map(p=>p[0])),maxX=Math.max(...all.flat().map(p=>p[0]));
  const minZ=Math.min(...all.flat().map(p=>p[1])),maxZ=Math.max(...all.flat().map(p=>p[1]));
  const size=Math.max(maxX-minX,maxZ-minZ,10);
  const viewBox=`${minX-size*0.15} ${-maxZ-size*0.15} ${size*1.3} ${size*1.3}`;
  const path=all.map(ring=>ring.map((p,i)=>`${i?'L':'M'} ${p[0]} ${-p[1]}`).join(' ')+' Z').join(' ');
  return <div className="sketch-editor">
    <svg className="sketch-preview" viewBox={viewBox} role="img" aria-label={`草图轮廓预览，${holes.length} 个内孔`}>
      <path d={path} fill="#5399c744" fillRule="evenodd" stroke="#7fc0f4"
        strokeWidth={size/130} strokeLinejoin="round"/>
      {points.map((p,i)=><circle key={`outer-${i}`} cx={p[0]} cy={-p[1]} r={size/95} fill="#bedfff"/>)}
      {holes.flatMap((hole,index)=>hole.map((p,i)=><circle key={`hole-${index}-${i}`}
        cx={p[0]} cy={-p[1]} r={size/95} fill="#e6b76c"/>))}
    </svg>
    <RingEditor points={points} label="" ringIndex={0} constraints={constraints}
      disabled={disabled} allowConstraints={allowConstraints} allowTopologyChanges={allowTopologyChanges}
      onChange={onChange} onConstraintsChange={onConstraintsChange}/>
    {allowHoles&&<>
    <div className="sketch-holes-title"><strong>内孔</strong><span>{holes.length}</span></div>
    {holes.map((hole,index)=><div key={index} className="sketch-hole-block">
      <div className="sketch-hole-header">
        <strong>内孔 {index+1}</strong>
        <button type="button" aria-label={`删除内孔 ${index+1}`} disabled={disabled}
          onClick={()=>onHolesChange(holes.filter((_,i)=>i!==index),index)}><Trash2 size={14}/></button>
      </div>
      <RingEditor points={hole} label={`内孔 ${index+1} `} ringIndex={index+1} constraints={constraints}
        disabled={disabled} allowConstraints={allowConstraints} onConstraintsChange={onConstraintsChange}
        onChange={next=>onHolesChange(holes.map((old,i)=>i===index?next:old))}/>
    </div>)}
    <button type="button" className="property-add" disabled={disabled||holes.length>=8}
      onClick={()=>{
        const next=proposeHole(points,holes);
        if(!next){setMessage('没有足够空间放置新内孔，请先调整轮廓');return;}
        setMessage('');
        onHolesChange([...holes,next]);
      }}><Plus size={15}/>添加内孔</button>
    {message&&<div className="sketch-hint" role="alert">{message}</div>}
    </>}
  </div>;
}
