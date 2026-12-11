import {useCallback,useEffect,useRef,useState} from 'react';
import {
  Box,Check,Download,DraftingCompass,FileJson,Info,RefreshCcw,Trash2,X
} from 'lucide-react';
import {api,downloadExactCadStep,RevisionChangedError} from './api';
import {ExactCadMesh} from './ExactCadMesh';
import {
  buildExactCadFeaturePatch,exactCadFeatureLabel,exactCadParameterFields,
  formatExactCadDocument,formatMeasurement,formatMeasurementVector,
  normalizeExactCadOutputs,parseExactCadDocumentText,readExactCadFeatureDraft,
  type ExactCadDocument,type ExactCadFeature,type ExactCadFeaturePatch,
  type ExactCadInspection,
  type ExactCadOutput,type ExactCadParameterField,type ExactCadResponse,
  type ExactCadVec3
} from './exactCad';

type ExactCadSnapshot={
  projectId:string;revision:number;
  document:ExactCadDocument|null;
  outputs:ExactCadOutput[];
};
type LoadOptions={initial?:boolean;preserveDraft?:boolean;preserveJson?:boolean};
type LoadResult={ok:boolean;error?:string};
type Tab='params'|'json';

const axes=['X','Y','Z'] as const;

function NumericInput({label,value,step,min,max,unit,disabled,onCommit}:{
  label:string;value:number;step:number;min?:number;max?:number;unit?:string;
  disabled:boolean;onCommit:(value:number)=>void;
}){
  return <label className="exact-cad-field exact-cad-number-field">
    <span>{label}{unit&&<small>{unit}</small>}</span>
    <input aria-label={label} type="number" defaultValue={value} step={step}
      min={min} max={max} disabled={disabled}
      onKeyDown={event=>{if(event.key==='Enter')event.currentTarget.blur();}}
      onBlur={event=>{
        const raw=event.currentTarget.value.trim();
        if(!raw){event.currentTarget.value=String(value);return;}
        const next=Number(raw);
        if(!Number.isFinite(next)){event.currentTarget.value=String(value);return;}
        onCommit(next);
      }}/>
  </label>;
}

function VectorInput({field,value,disabled,onChange}:{
  field:ExactCadParameterField & {type:'vec3'};
  value:unknown;disabled:boolean;onChange:(key:string,value:ExactCadVec3)=>void;
}){
  const current=Array.isArray(value)&&value.length===3
    ?[Number(value[0]),Number(value[1]),Number(value[2])]
    :[0,0,0];
  return <div className="exact-cad-field exact-cad-vector-field">
    <span>{field.label}{field.unit&&<small>{field.unit}</small>}</span>
    <div className="exact-cad-vector-inputs">
      {axes.map((axis,index)=><label key={axis}>
        <span>{axis}</span>
        <input aria-label={`${field.label} ${axis}`} type="number" step={field.step}
          min={field.min} max={field.max} defaultValue={current[index]} disabled={disabled}
          onKeyDown={event=>{if(event.key==='Enter')event.currentTarget.blur();}}
          onBlur={event=>{
            const raw=event.currentTarget.value.trim();
            if(!raw){event.currentTarget.value=String(current[index]);return;}
            const next=Number(raw);
            if(!Number.isFinite(next)){event.currentTarget.value=String(current[index]);return;}
            const values=[...current] as [number,number,number];
            values[index]=next;
            onChange(field.key,values);
          }}/>
      </label>)}
    </div>
  </div>;
}

function EdgeReferences({label,edges}:{label:string;edges:unknown}){
  const entries=Array.isArray(edges)?edges:[];
  return <div className="exact-cad-field exact-cad-edge-field">
    <span>{label}</span>
    <div className="exact-cad-edge-list">
      {entries.length===0
        ?<span className="exact-cad-edge-empty">无</span>
        :entries.map((entry,index)=>{
          const edge=typeof entry==='object'&&entry!==null
            ?entry as Record<string,unknown>:{};
          const signature=typeof edge.signature==='object'&&edge.signature!==null
            ?edge.signature as Record<string,unknown>:{};
          const edgeId=typeof edge.edgeId==='string'?edge.edgeId:`edge ${index+1}`;
          const curveKind=typeof signature.curveKind==='string'?signature.curveKind:'';
          const length=typeof signature.length==='number'?formatMeasurement(signature.length):'';
          return <code key={edgeId+index} title={edgeId}>
            {edgeId}
            <small>{curveKind}{length?` · ${length} mm`:''}</small>
          </code>;
        })}
    </div>
  </div>;
}

function ParameterField({field,feature,value,options,disabled,onChange}:{
  field:ExactCadParameterField;feature:ExactCadFeature;value:unknown;
  options:ExactCadFeature[];disabled:boolean;
  onChange:(key:string,value:unknown)=>void;
}){
  if(field.type==='number'){
    const current=typeof value==='number'&&Number.isFinite(value)?value:0;
    return <NumericInput label={field.label} value={current} step={field.step}
      min={field.min} max={field.max} unit={field.unit} disabled={disabled}
      onCommit={next=>onChange(field.key,next)}/>;
  }
  if(field.type==='vec3')
    return <VectorInput field={field} value={value} disabled={disabled} onChange={onChange}/>;
  if(field.type==='edges')
    return <EdgeReferences label={field.label} edges={feature.edges}/>;
  if(field.type==='select'){
    return <label className="exact-cad-field">
      <span>{field.label}</span>
      <select aria-label={field.label} value={typeof value==='string'?value:''} disabled={disabled}
        onChange={event=>onChange(field.key,event.currentTarget.value)}>
        {field.options.map(option=><option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
    </label>;
  }
  if(field.type==='feature'){
    const current=typeof value==='string'?value:'';
    const hasCurrent=options.some(option=>option.id===current);
    return <label className="exact-cad-field">
      <span>{field.label}</span>
      <select aria-label={field.label} value={current} disabled={disabled}
        onChange={event=>onChange(field.key,event.currentTarget.value)}>
        <option value="" disabled>选择特征</option>
        {!hasCurrent&&current&&<option value={current}>{current}</option>}
        {options.map(option=><option key={option.id} value={option.id}>
          {option.id} · {exactCadFeatureLabel(option.kind)}
        </option>)}
      </select>
    </label>;
  }
  const selected=Array.isArray(value)
    ?value.filter((entry):entry is string=>typeof entry==='string'):[];
  return <fieldset className="exact-cad-field exact-cad-features-field">
    <legend>{field.label}</legend>
    <div className="exact-cad-feature-checks">
      {options.length===0
        ?<span className="exact-cad-edge-empty">没有可选特征</span>
        :options.map(option=><label key={option.id}>
          <input type="checkbox" checked={selected.includes(option.id)} disabled={disabled}
            onChange={event=>{
              onChange(field.key,event.currentTarget.checked
                ?[...selected,option.id]
                :selected.filter(id=>id!==option.id));
            }}/>
          <span>{option.id} · {exactCadFeatureLabel(option.kind)}</span>
        </label>)}
    </div>
  </fieldset>;
}

function OutputCard({output,revision,downloading,disabled,viewing,onDownload,onToggleMesh}:{
  output:ExactCadOutput;revision:number;downloading:boolean;disabled:boolean;viewing:boolean;
  onDownload:()=>void;onToggleMesh:()=>void;
}){
  const inspection:ExactCadInspection=output.inspection;
  return <article className="exact-cad-output">
    <div className="exact-cad-output-heading">
      <strong title={output.outputId}>{output.outputId}</strong>
      <span title={output.featureId}>{output.featureId}</span>
      <span className="exact-cad-output-actions">
        <button type="button" className="icon-button" disabled={disabled}
          title={viewing?'关闭精确三角化':'查看精确三角化'}
          aria-label={viewing?'关闭精确三角化':'查看精确三角化'}
          aria-pressed={viewing} onClick={onToggleMesh}><Box size={15}/></button>
        <button type="button" className="icon-button" disabled={disabled||downloading}
          title={`下载 ${output.outputId} STEP`} aria-label={`下载 ${output.outputId} STEP`}
          onClick={onDownload}><Download size={15}/></button>
      </span>
    </div>
    {!inspection.valid&&<span className="exact-cad-output-invalid">无效几何</span>}
    <dl className="exact-cad-metrics">
      <div><dt>体积</dt><dd>{formatMeasurement(inspection.volume)}<small>mm³</small></dd></div>
      <div><dt>面积</dt><dd>{formatMeasurement(inspection.area)}<small>mm²</small></dd></div>
      <div className="wide"><dt>质心</dt><dd>{formatMeasurementVector(inspection.center_of_mass)}<small>mm</small></dd></div>
      <div className="wide"><dt>包围盒</dt><dd>
        {formatMeasurementVector(inspection.bounds.min)}
        <span className="exact-cad-arrow">→</span>
        {formatMeasurementVector(inspection.bounds.max)}
      </dd></div>
      <div className="wide"><dt>拓扑</dt><dd>
        面 {inspection.topology.faces} · 边 {inspection.topology.edges} · 顶点 {inspection.topology.vertices}
      </dd></div>
    </dl>
    <span className="exact-cad-output-kind">{inspection.kind} · r{revision}</span>
  </article>;
}

export function ExactCadWorkbench({projectId,projectRevision,onClose,onRevisionChanged}:{
  projectId:string;projectRevision:number;onClose:()=>void;
  onRevisionChanged?:(revision:number)=>void;
}){
  const [snapshot,setSnapshot]=useState<ExactCadSnapshot|null>(null);
  const [selectedId,setSelectedId]=useState<string|null>(null);
  const [draft,setDraft]=useState<Record<string,unknown>>({});
  const [tab,setTab]=useState<Tab>('params');
  const [jsonText,setJsonText]=useState('');
  const [jsonDirty,setJsonDirty]=useState(false);
  const [jsonError,setJsonError]=useState('');
  const [outputError,setOutputError]=useState('');
  const [loading,setLoading]=useState(true);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [stepOutput,setStepOutput]=useState<string|null>(null);
  const [viewedOutput,setViewedOutput]=useState<string|null>(null);
  const dialogRef=useRef<HTMLDivElement|null>(null);
  const mounted=useRef(false);
  const generation=useRef(0);
  const busyRef=useRef(false);
  const snapshotRef=useRef<ExactCadSnapshot|null>(null);
  const selectedIdRef=useRef<string|null>(null);
  const projectRevisionRef=useRef(projectRevision);
  const onRevisionChangedRef=useRef(onRevisionChanged);

  useEffect(()=>{
    onRevisionChangedRef.current=onRevisionChanged;
  },[onRevisionChanged]);
  useEffect(()=>{
    projectRevisionRef.current=projectRevision;
  },[projectRevision]);
  useEffect(()=>{
    dialogRef.current?.focus();
  },[snapshot?.document]);

  const applyResponse=useCallback((response:ExactCadResponse,options:LoadOptions={})=>{
    const document=response.document??null;
    let outputs:ExactCadOutput[]=[];
    let nextOutputError='';
    try{
      outputs=normalizeExactCadOutputs(response.outputs,document);
    }catch(cause){
      nextOutputError=(cause as Error).message||'精确输出格式不正确';
    }
    const nextSnapshot={projectId:response.projectId,revision:response.revision,document,outputs};
    snapshotRef.current=nextSnapshot;setSnapshot(nextSnapshot);
    setViewedOutput(null);
    setOutputError(nextOutputError);
    const features=document?.features??[];
    const previous=options.preserveDraft
      ?features.find(feature=>feature.id===selectedIdRef.current):undefined;
    const selected=previous??features[0]??null;
    selectedIdRef.current=selected?.id??null;
    setSelectedId(selected?.id??null);
    if(!previous)setDraft(selected?readExactCadFeatureDraft(selected):{});
    if(!options.preserveJson){
      setJsonText(formatExactCadDocument(document));
      setJsonDirty(false);setJsonError('');
    }
    if(options.initial)setTab(document?'params':'json');
  },[]);

  const load=useCallback(async(revision:number,options:LoadOptions={}):Promise<LoadResult>=>{
    const request=++generation.current;
    setLoading(true);setError('');
    try{
      let target=revision;
      let response:ExactCadResponse|undefined;
      for(let attempt=0;attempt<2;attempt++){
        try{
          response=await api.exactCad.get(projectId,target);
          break;
        }catch(cause){
          if(!(cause instanceof RevisionChangedError)||attempt>0)throw cause;
          const head=await api.get(projectId);
          if(head.revision===target)throw cause;
          target=head.revision;
          onRevisionChangedRef.current?.(head.revision);
        }
      }
      if(!mounted.current||request!==generation.current||!response)return {ok:false};
      applyResponse(response,options);
      return {ok:true};
    }catch(cause){
      if(!mounted.current||request!==generation.current)return {ok:false};
      const message=(cause as Error).message||'精确 CAD 读取失败';
      setError(message);
      return {ok:false,error:message};
    }finally{
      if(mounted.current&&request===generation.current)setLoading(false);
    }
  },[applyResponse,projectId]);

  useEffect(()=>{
    mounted.current=true;
    void load(projectRevisionRef.current,{initial:true});
    return()=>{mounted.current=false;generation.current++;};
  },[load]);

  useEffect(()=>{
    const current=snapshotRef.current;
    if(!mounted.current||!current||projectRevision<=current.revision)return;
    void load(projectRevision);
  },[projectRevision,load]);

  useEffect(()=>{
    const keydown=(event:KeyboardEvent)=>{
      if(event.key==='Escape'&&!busyRef.current){
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown',keydown);
    return()=>window.removeEventListener('keydown',keydown);
  },[onClose]);

  const selectFeature=(feature:ExactCadFeature|null)=>{
    selectedIdRef.current=feature?.id??null;
    setSelectedId(feature?.id??null);
    setDraft(feature?readExactCadFeatureDraft(feature):{});
  };

  const mutate=useCallback(async(
    action:()=>Promise<ExactCadResponse|undefined>,
    successTab?:Tab,
  ):Promise<boolean>=>{
    if(busyRef.current)return false;
    busyRef.current=true;setBusy(true);setError('');
    try{
      const response=await action();
      if(!response){
        const head=await api.get(projectId);
        onRevisionChangedRef.current?.(head.revision);
        const result=await load(head.revision);
        if(successTab)setTab(successTab);
        return result.ok;
      }
      applyResponse(response);
      if(response.revision!==projectRevisionRef.current)
        onRevisionChangedRef.current?.(response.revision);
      if(successTab)setTab(successTab);
      return true;
    }catch(cause){
      if(cause instanceof RevisionChangedError){
        const result=await load(projectRevisionRef.current,{
          preserveDraft:true,preserveJson:true
        });
        setError(result.ok
          ?'项目版本已变化，已读取最新版本；修改尚未保存'
          :`项目版本已变化，刷新最新版本失败：${result.error??''}`);
      }else{
        setError((cause as Error).message||'精确 CAD 保存失败');
      }
      return false;
    }finally{
      busyRef.current=false;setBusy(false);
    }
  },[applyResponse,load,projectId]);

  const selectedFeature=snapshot?.document?.features.find(feature=>feature.id===selectedId)??null;
  let featurePatch:ExactCadFeaturePatch|null=null;
  let patchError='';
  if(selectedFeature){
    try{
      featurePatch=buildExactCadFeaturePatch(selectedFeature,draft);
    }catch(cause){
      patchError=(cause as Error).message;
    }
  }
  const featureOptions=(snapshot?.document?.features??[])
    .filter(feature=>feature.id!==selectedId);

  const saveJson=async()=>{
    if(!snapshot||busyRef.current)return;
    let parsed:Record<string,unknown>;
    try{
      parsed=parseExactCadDocumentText(jsonText);
      setJsonError('');
    }catch(cause){
      setJsonError((cause as Error).message);
      return;
    }
    if(snapshot.document&&JSON.stringify(parsed)===JSON.stringify(snapshot.document)){
      setJsonDirty(false);
      setJsonText(formatExactCadDocument(snapshot.document));
      return;
    }
    if(snapshot.document&&!window.confirm(
      '保存 JSON 将替换当前精确 CAD 文档，未在 JSON 中保留的特征和输出会被移除。是否继续？'
    ))return;
    await mutate(()=>api.exactCad.save(projectId,snapshot.revision,parsed),'params');
  };

  const clearDocument=async()=>{
    if(!snapshot?.document||busyRef.current)return;
    if(!window.confirm(
      '清除当前精确 CAD 文档？精确输出和 STEP 下载将不可用，项目版本历史仍会保留。'
    ))return;
    await mutate(()=>api.exactCad.remove(projectId,snapshot.revision),'json');
  };

  const downloadStep=async(output:ExactCadOutput)=>{
    if(!snapshot||busyRef.current)return;
    setStepOutput(output.outputId);setError('');
    try{
      await downloadExactCadStep(projectId,snapshot.revision,output.outputId);
    }catch(cause){
      if(cause instanceof RevisionChangedError){
        const result=await load(projectRevisionRef.current,{
          preserveDraft:true,preserveJson:true
        });
        setError(result.ok
          ?'项目版本已变化，已读取最新版本；请重新下载 STEP'
          :`项目版本已变化，刷新最新版本失败：${result.error??''}`);
      }else{
        setError((cause as Error).message||'STEP 下载失败');
      }
    }finally{setStepOutput(null);}
  };

  const document=snapshot?.document??null;
  const features=document?.features??[];
  return <div className="modal-backdrop exact-cad-backdrop">
    <div className="modal exact-cad-dialog" role="dialog" aria-modal="true"
      aria-label="精确 CAD" tabIndex={-1} ref={dialogRef}>
      <div className="modal-header exact-cad-header">
        <div className="exact-cad-heading">
          <DraftingCompass size={18}/>
          <h2>精确 CAD</h2>
          {snapshot&&<span className="exact-cad-revision">v{snapshot.revision}</span>}
          <span className="exact-cad-tag">B-rep · mm</span>
        </div>
        <div className="exact-cad-header-actions">
          {(loading||busy)&&<span className="exact-cad-status" role="status">
            {busy?'保存中…':'读取中…'}
          </span>}
          <button type="button" className="icon-button" title="重新读取精确 CAD"
            aria-label="重新读取精确 CAD" disabled={busy||loading}
            onClick={()=>void load(projectRevisionRef.current)}><RefreshCcw size={16}/></button>
          <button type="button" className="icon-button" title="关闭" aria-label="关闭"
            disabled={busy} onClick={onClose}><X size={18}/></button>
        </div>
      </div>
      {error&&<div className="exact-cad-alert" role="alert">
        <Info size={15}/><span>{error}</span>
        <button type="button" className="icon-button" title="关闭错误" aria-label="关闭错误"
          onClick={()=>setError('')}><X size={14}/></button>
      </div>}
      {!snapshot?loading
        ?<div className="exact-cad-placeholder" role="status">正在读取精确 CAD…</div>
        :<div className="exact-cad-placeholder">
          <Info size={24}/>
          <span>精确 CAD 数据不可用</span>
          <button type="button" className="secondary-action"
            onClick={()=>void load(projectRevisionRef.current)}>重试</button>
        </div>
        :<div className="exact-cad-body">
          <aside className="exact-cad-pane exact-cad-features">
            <div className="exact-cad-pane-header"><strong>特征</strong><span>{features.length}</span></div>
            <div className="exact-cad-feature-list">
              {features.length===0
                ?<span className="exact-cad-empty-small">尚无特征</span>
                :features.map(feature=>{
                  const outputCount=snapshot.outputs.filter(output=>
                    output.featureId===feature.id).length;
                  return <button type="button" key={feature.id}
                    className={'exact-cad-feature'+(feature.id===selectedId?' active':'')}
                    aria-pressed={feature.id===selectedId}
                    onClick={()=>selectFeature(feature)}>
                    <span className="exact-cad-feature-kind">{exactCadFeatureLabel(feature.kind)}</span>
                    <span className="exact-cad-feature-id" title={feature.id}>{feature.id}</span>
                    {outputCount>0&&<span className="exact-cad-feature-output">{outputCount} 输出</span>}
                  </button>;
                })}
            </div>
          </aside>
          <section className="exact-cad-main">
            <div className="exact-cad-tabs" role="tablist" aria-label="精确 CAD 文档视图">
              <button type="button" role="tab" aria-selected={tab==='params'}
                className={tab==='params'?'active':''} onClick={()=>setTab('params')}>参数</button>
              <button type="button" role="tab" aria-selected={tab==='json'}
                className={tab==='json'?'active':''} onClick={()=>setTab('json')}>JSON 文档</button>
            </div>
            {tab==='params'
              ?<div className="exact-cad-tabpanel" role="tabpanel" aria-label="参数">
                {!document
                  ?<div className="exact-cad-empty">
                    <FileJson size={26}/><strong>尚无精确 CAD 文档</strong>
                    <button type="button" className="primary-button" onClick={()=>setTab('json')}>
                      编辑 JSON
                    </button>
                  </div>
                  :!selectedFeature
                    ?<div className="exact-cad-empty"><span>文档没有特征</span></div>
                    :<>
                      <div className="exact-cad-param-heading">
                        <strong title={selectedFeature.id}>{selectedFeature.id}</strong>
                        <span>{exactCadFeatureLabel(selectedFeature.kind)}</span>
                      </div>
                      <div className="exact-cad-fields">
                        {exactCadParameterFields(selectedFeature).map(field=>{
                          const fieldOptions=field.type==='features'&&
                            selectedFeature.kind==='boolean'&&typeof draft.target==='string'
                            ?featureOptions.filter(option=>option.id!==draft.target)
                            :featureOptions;
                          return <ParameterField key={selectedFeature.id+':'+snapshot.revision+':'+field.key}
                            field={field} feature={selectedFeature} value={draft[field.key]}
                            options={fieldOptions} disabled={busy}
                            onChange={(key,value)=>setDraft(previous=>({...previous,[key]:value}))}/>;
                        })}
                      </div>
                      {patchError&&<p className="exact-cad-field-error" role="alert">{patchError}</p>}
                      <div className="exact-cad-param-actions">
                        <button type="button" className="primary-button"
                          disabled={busy||!featurePatch}
                          onClick={()=>{
                            if(!snapshot||!featurePatch)return;
                            void mutate(()=>api.exactCad.patch(
                              projectId,snapshot.revision,featurePatch));
                          }}><Check size={15}/>应用参数</button>
                      </div>
                    </>}
              </div>
              :<div className="exact-cad-tabpanel exact-cad-json-panel" role="tabpanel" aria-label="JSON 文档">
                <div className="exact-cad-json-toolbar">
                  <span>{document?'文档 JSON':'新文档 JSON'}</span>
                  <button type="button" className="secondary-action" disabled={busy||!jsonDirty}
                    onClick={()=>{
                      setJsonText(formatExactCadDocument(document));
                      setJsonDirty(false);setJsonError('');
                    }}>重置</button>
                  <button type="button" className="primary-button" disabled={busy||!jsonDirty}
                    onClick={()=>void saveJson()}><Check size={15}/>保存文档</button>
                </div>
                <textarea className="exact-cad-json-editor" aria-label="精确 CAD JSON 文档"
                  spellCheck={false} value={jsonText} disabled={busy}
                  onChange={event=>{
                    setJsonText(event.currentTarget.value);
                    setJsonDirty(true);setJsonError('');
                  }}/>
                {jsonError&&<p className="exact-cad-field-error" role="alert">{jsonError}</p>}
                <div className="exact-cad-json-footer">
                  <button type="button" className="danger-action exact-cad-clear"
                    disabled={busy||!document} onClick={()=>void clearDocument()}>
                    <Trash2 size={15}/>清除文档
                  </button>
                </div>
              </div>}
          </section>
          <aside className="exact-cad-pane exact-cad-outputs">
            <div className="exact-cad-pane-header"><strong>精确输出</strong><span>{snapshot.outputs.length}</span></div>
            {viewedOutput&&<ExactCadMesh projectId={projectId} revision={snapshot.revision}
              outputId={viewedOutput} onClose={()=>setViewedOutput(null)}/>}
            <div className="exact-cad-output-list">
              {outputError
                ?<p className="exact-cad-field-error" role="alert">{outputError}</p>
                :snapshot.outputs.length===0
                  ?<span className="exact-cad-empty-small">尚无精确输出</span>
                  :snapshot.outputs.map(output=><OutputCard key={output.outputId}
                    output={output} revision={snapshot.revision}
                    downloading={stepOutput===output.outputId} disabled={busy||loading}
                    viewing={viewedOutput===output.outputId}
                    onToggleMesh={()=>setViewedOutput(current=>
                      current===output.outputId?null:output.outputId)}
                    onDownload={()=>void downloadStep(output)}/>)}
            </div>
          </aside>
        </div>}
    </div>
  </div>;
}
