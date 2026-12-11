import {useEffect,useState} from 'react';
import {Download,FileBox,FolderOpen,Trash2} from 'lucide-react';
import type {
  IfcReferenceDetail,IfcReferenceElement,IfcReferencePropertySet,IfcReferenceQuantitySet,
  IfcReferenceSummary,IfcReferenceTypeObject
} from '@modra/shared';
import {api} from './api';

const pageSize=50;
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
function PropertySets({sets,quantities,typeObject}:{
  sets:IfcReferencePropertySet[];quantities:IfcReferenceQuantitySet[];
  typeObject:IfcReferenceTypeObject|null;
}){
  const empty=!sets.length&&!quantities.length&&!typeObject;
  if(empty)return <div style={{fontSize:12,color:'#71869b',padding:'6px 0'}}>无属性集</div>;
  return <>
    {sets.map((set,index)=><details key={set.globalId+index} style={{padding:'4px 0'}}>
      <summary style={{cursor:'pointer',fontSize:12,color:'#c5d6e7'}}>
        {set.name??set.ifcClass} <span style={{color:'#72879d'}}>({set.properties.length})</span>
      </summary>
      {set.properties.map((property,propertyIndex)=><AttributeRow key={property.name+propertyIndex}
        name={`${property.name}${property.valueType?` · ${property.valueType}`:''}`}
        value={`${formatValue(property.value)}${property.valueStatus==='unsupported'?' · 不支持':''}`}/>)}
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
function ElementRow({element}:{element:IfcReferenceElement}){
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
    <PropertySets sets={element.propertySets} quantities={element.quantities}
      typeObject={element.typeObject}/>
  </details>;
}

export function IfcReferencePanel({projectId,revision,reference,disabled,onRemove}:{
  projectId:string;revision:number;reference:IfcReferenceSummary;disabled:boolean;
  onRemove:(referenceId:string)=>void;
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
        {detail?.elements.items.map(element=><ElementRow key={element.globalId} element={element}/>)}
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
