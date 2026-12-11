import {useState} from 'react';
import {Box,Check,Scissors,X} from 'lucide-react';
import {createObject,type BooleanOperation,type ModelCommand,type ModelObject,type Project} from '@modra/shared';

const operations:{value:BooleanOperation;label:string}[]=[
  {value:'subtract',label:'差集'},
  {value:'union',label:'并集'},
  {value:'intersect',label:'交集'}
];

export function BooleanDialog({project,target,onClose,onPreview,loading,hidden,error}:{
  project:Project;target:ModelObject;loading:boolean;hidden:boolean;error:string;
  onClose:()=>void;onPreview:(commands:ModelCommand[])=>Promise<void>;
}){
  const [operation,setOperation]=useState<BooleanOperation>('subtract');
  const [toolChoice,setToolChoice]=useState('new:cylinder');
  const toolsUsed=new Set(project.objects.flatMap(o=>o.modifiers?.map(m=>m.toolId)??[]));
  const otherObjects=project.objects.filter(o=>
    o.id!==target.id && !toolsUsed.has(o.id) && !o.modifiers?.length
  );

  const prepare=():ModelCommand[]=>{
    let toolId=toolChoice;
    const commands:ModelCommand[]=[];
    if(toolChoice.startsWith('new:')){
      const kind=toolChoice.slice(4) as 'box'|'cylinder'|'sphere';
      const tool=createObject(kind,`布尔工具 · ${kind==='cylinder'?'圆柱':kind==='box'?'方体':'球体'}`);
      const sizes=target.params;
      tool.position=[...target.position];
      const diameter=Math.max(2,Math.min(sizes.width,sizes.depth)/3);
      tool.params.radius=diameter/2;
      tool.params.height=Math.max(sizes.height*1.5,diameter*2);
      tool.params.width=Math.max(2,sizes.width*0.6);
      tool.params.depth=Math.max(2,sizes.depth*0.6);
      toolId=tool.id;
      commands.push({op:'add',object:tool});
    }
    commands.push({op:'add_boolean',targetId:target.id,toolId,operation,featureId:crypto.randomUUID()});
    return commands;
  };

  return <div className="modal-backdrop" style={hidden?{display:'none'}:undefined} onMouseDown={e=>{
    if(e.target===e.currentTarget&&!loading)onClose();
  }} onKeyDown={e=>{
    if(e.key==='Escape'&&!loading)onClose();
  }}>
    <div className="modal boolean-dialog" role="dialog" aria-modal="true" aria-label="布尔运算">
      <div className="modal-header">
        <div className="boolean-heading"><Scissors size={18}/><h2>布尔运算</h2></div>
        <button type="button" className="icon-button" title="关闭" aria-label="关闭" onClick={onClose} disabled={loading}><X size={18}/></button>
      </div>
      <div className="modal-body">
        <span className="field-label">目标对象</span>
        <div className="boolean-target"><Box size={17}/>{target.name}</div>
        <span className="field-label">运算类型</span>
        <div className="boolean-operations" role="group" aria-label="布尔运算类型">
          {operations.map(option=><button type="button" key={option.value}
            className={operation===option.value?'selected':''}
            aria-pressed={operation===option.value}
            onClick={()=>setOperation(option.value)}>{option.label}</button>)}
        </div>
        <label className="field-label" htmlFor="boolean-tool-choice">工具对象</label>
        <select id="boolean-tool-choice" className="boolean-select" value={toolChoice}
          onChange={e=>setToolChoice(e.currentTarget.value)}>
          <optgroup label="新建几何体">
            <option value="new:cylinder">新建圆柱体</option>
            <option value="new:box">新建立方体</option>
            <option value="new:sphere">新建球体</option>
          </optgroup>
          {otherObjects.length>0&&<optgroup label="场景对象">
            {otherObjects.map(object=><option key={object.id} value={object.id}>{object.name}</option>)}
          </optgroup>}
        </select>
        {error&&<p role="alert" className="auth-error">{error}</p>}
        <div className="boolean-actions">
          <button className="secondary-action" type="button" onClick={onClose} disabled={loading}>取消</button>
          <button className="primary-button" type="button" onClick={()=>void onPreview(prepare())} disabled={loading}>
            <Check size={16}/>{loading?'计算中…':'预览结果'}
          </button>
        </div>
      </div>
    </div>
  </div>;
}
