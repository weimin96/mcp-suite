import {Link2,Plus,Trash2} from 'lucide-react';
import type {ModelCommand,ModelObject,Project} from '@modra/shared';

type ModelPatch=Extract<ModelCommand,{op:'update'}>['patch'];
type ReferenceProps={
  object:ModelObject;project:Project;disabled:boolean;
  onUpdate:(patch:ModelPatch)=>void;onSelectObject:(id:string)=>void;
};
const canUseProfile=(kind:ModelObject['kind'])=>
  kind==='extrusion'||kind==='revolve'||kind==='sweep';

function ReferenceSelect({label,value,objects,disabled,onChange,onSelectObject}:{
  label:string;value:string;objects:ModelObject[];disabled:boolean;
  onChange:(id:string)=>void;onSelectObject:(id:string)=>void;
}){
  return <div className="geometry-ref-row">
    <label className="geometry-ref-select"><span>{label}</span>
      <select value={value} disabled={disabled||(!objects.length&&!value)}
        aria-label={label} onChange={event=>onChange(event.currentTarget.value)}>
        <option value="">独立参数</option>
        {objects.map(entry=><option key={entry.id} value={entry.id}>{entry.name}</option>)}
      </select>
    </label>
    {value&&<button className="geometry-ref-open" type="button" title="编辑源对象"
      onClick={()=>onSelectObject(value)}><Link2 size={14}/>编辑源</button>}
  </div>;
}

function LoftLinks({object,profiles,disabled,onUpdate,onSelectObject}:{
  object:ModelObject;profiles:ModelObject[];disabled:boolean;
  onUpdate:(patch:ModelPatch)=>void;onSelectObject:(id:string)=>void;
}){
  const links=object.loftRefs;
  const compatible=profiles.flatMap((first,index)=>profiles.slice(index+1)
    .filter(second=>second.sketch?.length===first.sketch?.length&&
      Math.sign(signedArea(second.sketch??[]))===Math.sign(signedArea(first.sketch??[])))
    .map(second=>[first,second] as const))[0];
  const enable=()=>{
    if(!compatible)return;
    const [pair,other]=compatible;
    const defaultHeights=object.sections?.map(section=>section.height)??[-20,20];
    onUpdate({loftRefs:[{profileId:pair.id,height:defaultHeights[0]},
      {profileId:other.id,height:defaultHeights[1]}]});
  };
  if(!links)return <button type="button" className="property-add"
    title={!compatible?'至少需要两个顶点数和绕向一致的 Profile 截面':undefined}
    disabled={disabled||!compatible} onClick={enable}>
    <Link2 size={15}/>{compatible?'关联两个 Profile 截面':'缺少兼容的 Profile 截面'}
  </button>;
  return <div className="geometry-loft-links">
    {links.map((entry,index)=><div className="geometry-loft-row" key={index}>
      <span className="geometry-loft-label">截面 {index+1}</span>
      <select aria-label={`放样源截面 ${index+1}`} value={entry.profileId}
        disabled={disabled} onChange={event=>onUpdate({loftRefs:links.map((link,i)=>
          i===index?{...link,profileId:event.currentTarget.value}:link)})}>
        {profiles.map(profile=><option key={profile.id} value={profile.id}>{profile.name}</option>)}
      </select>
      <label className="geometry-loft-height"><span>Y mm</span>
        <input type="number" aria-label={`放样关联标高 ${index+1}`} step="1"
          defaultValue={entry.height} key={entry.height} disabled={disabled}
          onKeyDown={event=>{if(event.key==='Enter')event.currentTarget.blur();}}
          onBlur={event=>{
            const value=Number(event.currentTarget.value);
            if(event.currentTarget.value.trim()&&Number.isFinite(value)&&value!==entry.height)
              onUpdate({loftRefs:links.map((link,i)=>i===index?{...link,height:value}:link)});
            event.currentTarget.value=String(entry.height);
          }}/>
      </label>
      <button type="button" className="geometry-ref-open" aria-label={`编辑源截面 ${index+1}`}
        onClick={()=>onSelectObject(entry.profileId)}><Link2 size={14}/></button>
      <button type="button" className="geometry-ref-open" aria-label={`移除关联截面 ${index+1}`}
        disabled={disabled||links.length<=2}
        onClick={()=>onUpdate({loftRefs:links.filter((_,i)=>i!==index)})}>
        <Trash2 size={14}/>
      </button>
    </div>)}
    {links.length<8&&<button type="button" className="property-add"
      disabled={disabled||!profiles.length}
      onClick={()=>onUpdate({loftRefs:[...links,{
        profileId:links.at(-1)!.profileId,height:links.at(-1)!.height+20
      }]})}><Plus size={15}/>增加关联截面</button>}
    <button type="button" className="property-add" disabled={disabled}
      onClick={()=>onUpdate({loftRefs:null})}>取消关联，恢复独立截面</button>
  </div>;
}
function signedArea(points:NonNullable<ModelObject['sketch']>):number{
  return points.reduce((sum,p,i)=>{
    const next=points[(i+1)%points.length];
    return sum+p[0]*next[1]-next[0]*p[1];
  },0);
}

export function GeometryReferences({object,project,disabled,onUpdate,onSelectObject}:ReferenceProps){
  const profiles=project.objects.filter(item=>item.kind==='profile'&&item.id!==object.id);
  const paths=project.objects.filter(item=>(item.kind==='polyline'||item.kind==='spline')&&item.id!==object.id);
  const dependents=project.objects.filter(candidate=>candidate.id!==object.id&&(
    candidate.profileRef===object.id||candidate.pathRef===object.id||
    candidate.loftRefs?.some(ref=>ref.profileId===object.id)
  ));
  if(!canUseProfile(object.kind)&&object.kind!=='loft'&&
     object.kind!=='profile'&&object.kind!=='polyline'&&object.kind!=='spline')return null;
  return <div className="property-section">
    <div className="section-title">参数化关联<span>{dependents.length?dependents.length+' 个下游对象':'引用源 ID'}</span></div>
    {canUseProfile(object.kind)&&<ReferenceSelect label="截面源 Profile"
      value={object.profileRef??''} objects={profiles} disabled={disabled}
      onChange={profileRef=>onUpdate({profileRef:profileRef||null})}
      onSelectObject={onSelectObject}/>}
    {object.kind==='sweep'&&<ReferenceSelect label="路径源 Curve"
      value={object.pathRef??''} objects={paths} disabled={disabled}
      onChange={pathRef=>onUpdate({pathRef:pathRef||null})}
      onSelectObject={onSelectObject}/>}
    {object.kind==='loft'&&<LoftLinks object={object} profiles={profiles} disabled={disabled}
      onUpdate={onUpdate} onSelectObject={onSelectObject}/>}
    {dependents.length>0&&<div className="geometry-dependents">
      <span>引用此对象的特征</span>
      {dependents.map(item=><button key={item.id} type="button"
        onClick={()=>onSelectObject(item.id)}><Link2 size={13}/>{item.name}</button>)}
    </div>}
  </div>;
}
