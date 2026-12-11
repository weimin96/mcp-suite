import {useEffect,useState} from 'react';
import {Download,FileBox,FolderOpen,Trash2} from 'lucide-react';
import type {
  IfcEditOperation,IfcEditResponse,IfcReferenceDetail,IfcReferenceElement,IfcReferenceProperty,
  IfcReferencePropertySet,IfcReferenceQuantitySet,IfcReferenceSummary,IfcReferenceTypeObject
} from '@modra/shared';
import {api} from './api';

const pageSize=50;
const fieldInputStyle={width:'100%',boxSizing:'border-box' as const,background:'#172431',
  border:'1px solid #3d5063',borderRadius:4,color:'#dce8f4',fontSize:12,padding:'4px 6px'};
function formatValue(value:unknown):string{
  if(value===null||value===undefined)return '—';
  if(typeof value==='string')return value;
  if(typeof value==='number'||typeof value==='boolean')return String(value);
  try{return JSON.stringify(value);}catch{return '—';}
}
function AttributeRow({name,value}:{name:string;value:string}){
  return <div style={{display:'flex',gap:10,justifyContent:'space-between',alignItems:'baseline',
    padding:'4px 0',fontSize:12,color:'#9db1c5'}}>
    <span style={{overflowWrap:'anywhere'}}>{name}</span>
    <span style={{color:'#dce8f4',textAlign:'right',overflowWrap:'anywhere'}}>{value}</span>
  </div>;
}
function propertyKey(setGlobalId:string,name:string,index:number){
  return `${setGlobalId}\u0000${name}\u0000${index}`;
}
function editableProperty(property:IfcReferenceProperty){
  return property.ifcClass==='IfcPropertySingleValue'&&Boolean(property.valueType)&&
    !property.unit&&property.valueStatus!=='unsupported'&&
    (typeof property.value==='string'||typeof property.value==='number'||
      typeof property.value==='boolean');
}
type EditableProperty={key:string;set:IfcReferencePropertySet;property:IfcReferenceProperty};
type PropertyEditor={
  disabled:boolean;values:Record<string,string>;
  onChange:(key:string,value:string)=>void;
};
function EditablePropertyRow({property,value,disabled,onChange}:{
  property:IfcReferenceProperty;value:string;disabled:boolean;
  onChange:(value:string)=>void;
}){
  const numeric=typeof property.value==='number';
  const common={disabled,'aria-label':property.name,style:fieldInputStyle};
  return <label style={{display:'grid',gridTemplateColumns:'minmax(0,1fr) 130px',gap:8,
    alignItems:'center',padding:'4px 0',fontSize:12,color:'#9db1c5'}}>
    <span style={{overflowWrap:'anywhere'}}>{property.name}
      <span style={{color:'#72879d'}}> · {property.valueType}</span></span>
    {typeof property.value==='boolean'
      ?<select {...common} value={value}
        onChange={event=>onChange(event.currentTarget.value)}>
        <option value="true">true</option><option value="false">false</option>
      </select>
      :<input {...common} type={numeric?'number':'text'} step={numeric?'any':undefined}
        value={value} onChange={event=>onChange(event.currentTarget.value)}/>}
  </label>;
}
function PropertySets({sets,quantities,typeObject,editor}:{
  sets:IfcReferencePropertySet[];quantities:IfcReferenceQuantitySet[];
  typeObject:IfcReferenceTypeObject|null;editor?:PropertyEditor;
}){
  const empty=!sets.length&&!quantities.length&&!typeObject;
  if(empty)return <div style={{fontSize:12,color:'#71869b',padding:'6px 0'}}>无属性集</div>;
  return <>
    {sets.map((set,index)=><details key={set.globalId+index} style={{padding:'4px 0'}}>
      <summary style={{cursor:'pointer',fontSize:12,color:'#c5d6e7'}}>
        {set.name??set.ifcClass} <span style={{color:'#72879d'}}>({set.properties.length})</span>
      </summary>
      {set.properties.map((property,propertyIndex)=>{
        const key=propertyKey(set.globalId,property.name,propertyIndex);
        if(editor&&editableProperty(property))
          return <EditablePropertyRow key={key} property={property}
            value={editor.values[key]??''} disabled={editor.disabled}
            onChange={value=>editor.onChange(key,value)}/>;
        return <AttributeRow key={property.name+propertyIndex}
          name={`${property.name}${property.valueType?` · ${property.valueType}`:''}`}
          value={`${formatValue(property.value)}${property.valueStatus==='unsupported'?' · 不支持':''}`}/>;
      })}
    </details>)}
    {quantities.map((set,index)=><details key={set.globalId+index} style={{padding:'4px 0'}}>
      <summary style={{cursor:'pointer',fontSize:12,color:'#c5d6e7'}}>
        {set.name??set.ifcClass} <span style={{color:'#72879d'}}>({set.quantities.length})</span>
      </summary>
      {set.quantities.map((quantity,quantityIndex)=><AttributeRow key={quantity.name+quantityIndex}
        name={`${quantity.name}${quantity.ifcClass?` · ${quantity.ifcClass}`:''}`}
        value={formatValue(quantity.value)}/>)}
    </details>)}
    {typeObject&&<details style={{padding:'4px 0'}}>
      <summary style={{cursor:'pointer',fontSize:12,color:'#c5d6e7'}}>
        类型对象 {typeObject.name??typeObject.ifcClass}
      </summary>
      <PropertySets sets={typeObject.propertySets} quantities={typeObject.quantities} typeObject={null}/>
    </details>}
  </>;
}
function ElementRow({element,disabled,onEdit}:{
  element:IfcReferenceElement;disabled:boolean;
  onEdit:(operations:IfcEditOperation[])=>Promise<IfcEditResponse>;
}){
  const [editing,setEditing]=useState(false);
  const [attributes,setAttributes]=useState({Name:'',Description:'',Tag:''});
  const [values,setValues]=useState<Record<string,string>>({});
  const [saving,setSaving]=useState(false);
  const [editError,setEditError]=useState('');
  const fields:EditableProperty[]=element.propertySets.flatMap(set=>
    set.properties.flatMap((property,index)=>editableProperty(property)
      ?[{key:propertyKey(set.globalId,property.name,index),set,property}]:[]));
  const beginEdit=()=>{
    setAttributes({
      Name:element.name??'',Description:element.description??'',Tag:element.tag??''
    });
    setValues(Object.fromEntries(fields.map(field=>[field.key,String(field.property.value)])));
    setEditError('');setEditing(true);
  };
  const buildOperations=():{operations:IfcEditOperation[];error?:string}=>{
    const operations:IfcEditOperation[]=[];
    const attribute=(name:'Name'|'Description'|'Tag',value:string)=>{
      const next=value===''?null:value;
      const previous=name==='Name'?element.name??null:name==='Description'?
        element.description??null:element.tag??null;
      if(next!==previous)
        operations.push({kind:'setElementAttribute',globalId:element.globalId,
          attribute:name,value:next});
    };
    attribute('Name',attributes.Name);
    attribute('Description',attributes.Description);
    attribute('Tag',attributes.Tag);
    for(const field of fields){
      const draft=values[field.key]??String(field.property.value);
      const previous=field.property.value;
      let next:string|number|boolean;
      if(typeof previous==='number'){
        next=Number(draft);
        if(!draft.trim()||!Number.isFinite(next)||(field.property.valueType==='IfcInteger'&&!Number.isInteger(next)))
          return {operations:[],error:`${field.property.name} 需要有效数值`};
      }else if(typeof previous==='boolean'){
        if(draft!=='true'&&draft!=='false')
          return {operations:[],error:`${field.property.name} 需要 true 或 false`};
        next=draft==='true';
      }else next=draft;
      if(next!==previous)
        operations.push({kind:'setElementProperty',globalId:element.globalId,
          propertySetGlobalId:field.set.globalId,property:field.property.name,
          valueType:field.property.valueType!,value:next});
    }
    return {operations};
  };
  const {operations,error}=buildOperations();
  const save=async()=>{
    if(disabled||saving)return;
    if(error){setEditError(error);return;}
    if(!operations.length){setEditing(false);return;}
    setSaving(true);setEditError('');
    try{
      await onEdit(operations);
      setEditing(false);
    }catch(reason){
      setEditError((reason as Error).message);
    }finally{
      setSaving(false);
    }
  };
  return <details style={{borderBottom:'1px solid #2d3948',padding:'7px 0'}}>
    <summary style={{cursor:'pointer',fontSize:12,color:'#d7e4f1',overflowWrap:'anywhere'}}>
      {element.name??'未命名构件'} <span style={{color:'#7b91a7'}}>· {element.ifcClass}</span>
    </summary>
    <div style={{padding:'7px 0 3px',fontSize:11,color:'#8298ad'}}>
      <div>GlobalId：{element.globalId}</div>
      <div>网格：{element.triangles.toLocaleString()} 个三角面 · {element.vertices.toLocaleString()} 个顶点</div>
      {element.containerGlobalId&&<div>空间容器：{element.containerGlobalId}</div>}
      {element.spatialPath.length>0&&<div>空间路径：{element.spatialPath.join(' / ')}</div>}
    </div>
    {editing&&<div style={{padding:'2px 0 6px'}}>
      {(['Name','Description','Tag'] as const).map(attribute=>
        <label key={attribute} style={{display:'grid',gridTemplateColumns:'90px minmax(0,1fr)',
          gap:8,alignItems:'center',padding:'4px 0',fontSize:12,color:'#9db1c5'}}>
          <span>{attribute}</span>
          <input aria-label={attribute} value={attributes[attribute]} disabled={disabled||saving}
            style={fieldInputStyle} onChange={event=>{const value=event.currentTarget.value;
              setAttributes(previous=>({...previous,[attribute]:value}));}}/>
        </label>)}
    </div>}
    <PropertySets sets={element.propertySets} quantities={element.quantities}
      typeObject={element.typeObject}
      editor={editing?{disabled:disabled||saving,values,
        onChange:(key,value)=>setValues(previous=>({...previous,[key]:value}))}:undefined}/>
    {editing?<div style={{display:'flex',alignItems:'center',gap:8,paddingTop:6}}>
      {(editError||error)&&<span role="alert" style={{fontSize:12,color:'#e3a5ad',flex:1}}>
        {editError||error}</span>}
      <button type="button" className="property-add"
        style={{width:'auto',marginTop:0,padding:'0 12px'}} disabled={disabled||saving||!operations.length}
        onClick={()=>void save()}>{saving?'保存中…':'保存'}</button>
      <button type="button" className="property-add"
        style={{width:'auto',marginTop:0,padding:'0 12px'}} disabled={saving}
        onClick={()=>{setEditing(false);setEditError('');}}>取消</button>
    </div>:<button type="button" className="property-add"
      style={{width:'auto',marginTop:6,padding:'0 12px'}} disabled={disabled}
      onClick={beginEdit}>编辑</button>}
  </details>;
}

export function IfcReferencePanel({projectId,revision,reference,disabled,onRemove,onEdit}:{
  projectId:string;revision:number;reference:IfcReferenceSummary;disabled:boolean;
  onRemove:(referenceId:string)=>void;
  onEdit:(operations:IfcEditOperation[])=>Promise<IfcEditResponse>;
}){
  const [detail,setDetail]=useState<IfcReferenceDetail|null>(null);
  const [offset,setOffset]=useState(0);
  const [loading,setLoading]=useState(true);
  const [error,setError]=useState('');
  useEffect(()=>{setOffset(0);},[reference.id]);
  useEffect(()=>{
    let cancelled=false;
    setLoading(true);setError('');
    void api.ifcReference(projectId,reference.id,revision,offset,pageSize).then(result=>{
      if(!cancelled)setDetail(result);
    }).catch(reason=>{
      if(!cancelled)setError((reason as Error).message);
    }).finally(()=>{if(!cancelled)setLoading(false);});
    return()=>{cancelled=true;};
  },[projectId,reference.id,revision,offset]);
  const total=detail?.elements.total??reference.counts.elements;
  const next=offset+pageSize<total;
  return <aside className="inspector">
    <div className="panel-title"><FolderOpen size={16}/>IFC 参考模型</div>
    <div className="inspector-scroll">
      <div className="selected-heading">
        <div className="object-icon large"><FileBox size={20}/></div>
        <div className="selected-text">
          <strong title={reference.fileName}>{reference.fileName}</strong>
          <span>{reference.schema} · 只读参考</span>
        </div>
      </div>
      <div className="property-section">
        <div className="section-title">源文件<span>{(reference.byteLength/1024).toFixed(1)} KiB</span></div>
        <AttributeRow name="SHA-256" value={reference.digest}/>
        <AttributeRow name="导入时间" value={new Date(reference.importedAt).toLocaleString('zh-CN')}/>
        {reference.source.originatingSystem&&<AttributeRow name="来源系统" value={reference.source.originatingSystem}/>}
        {reference.source.preprocessorVersion&&<AttributeRow name="预处理器" value={reference.source.preprocessorVersion}/>}
        <a className="property-add" href={api.ifcReferenceSourceUrl(projectId,reference.id,revision)}
          download><Download size={15}/>下载原始 IFC</a>
        <button type="button" className="danger-action" disabled={disabled}
          onClick={()=>onRemove(reference.id)}><Trash2 size={15}/>移除参考模型</button>
      </div>
      <div className="property-section">
        <div className="section-title">模型内容<span>{reference.counts.elements} 个构件</span></div>
        <AttributeRow name="三角面" value={reference.counts.triangles.toLocaleString()}/>
        <AttributeRow name="顶点" value={reference.counts.vertices.toLocaleString()}/>
        <AttributeRow name="空间节点" value={reference.counts.spatialNodes.toLocaleString()}/>
        <AttributeRow name="属性集" value={reference.counts.propertySets.toLocaleString()}/>
        {reference.bounds&&<AttributeRow name="包围盒 mm"
          value={`${reference.bounds.max.map(value=>Math.round(value)).join(' × ')}`}/>}
      </div>
      {detail&&detail.spatial.nodes.length>0&&<div className="property-section">
        <div className="section-title">空间结构<span>{detail.spatial.nodes.length}</span></div>
        {detail.spatial.nodes.slice(0,40).map(node=><div key={node.globalId}
          style={{fontSize:12,color:'#a8bccf',padding:'3px 0',overflowWrap:'anywhere'}}>
          <span style={{color:'#72879d'}}>{node.ifcClass}</span> {node.name??node.globalId}
          {node.elements.length>0&&<span style={{color:'#72879d'}}> · {node.elements.length} 个构件</span>}
        </div>)}
        {detail.spatial.nodes.length>40&&<div style={{fontSize:11,color:'#71869b',paddingTop:6}}>
          仅显示前 40 个空间节点
        </div>}
      </div>}
      <div className="property-section">
        <div className="section-title">构件与属性<span>{total}</span></div>
        {error&&<div role="alert" style={{fontSize:12,color:'#e3a5ad',paddingBottom:8}}>{error}</div>}
        {loading&&!detail&&<div style={{fontSize:12,color:'#72879d'}}>正在读取构件…</div>}
        {detail?.elements.items.map(element=><ElementRow key={detail.revision+':'+element.globalId} element={element}
          disabled={disabled||loading||detail.revision!==revision} onEdit={onEdit}/>)}
        {!loading&&detail&&detail.elements.items.length===0&&
          <div className="sidebar-empty">没有可显示的构件</div>}
        <div style={{display:'flex',alignItems:'center',justifyContent:'space-between',gap:8,
          paddingTop:10,fontSize:12,color:'#8ba0b5'}}>
          <button type="button" className="property-add" style={{width:'auto',marginTop:0,padding:'0 12px'}}
            disabled={loading||offset===0} onClick={()=>setOffset(Math.max(0,offset-pageSize))}>上一页</button>
          <span>{total===0?0:offset+1}–{Math.min(offset+pageSize,total)} / {total}</span>
          <button type="button" className="property-add" style={{width:'auto',marginTop:0,padding:'0 12px'}}
            disabled={loading||!next} onClick={()=>setOffset(offset+pageSize)}>下一页</button>
        </div>
      </div>
    </div>
  </aside>;
}
