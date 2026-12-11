import {lazy,Suspense,useCallback,useEffect,useRef,useState,type ReactNode} from 'react';
import {Box,ChevronDown,ChevronUp,Copy,Download,Link2,Plus,RefreshCcw,RotateCcw,RotateCw,Trash2,Unlink,X} from 'lucide-react';
import {asNativeStructuralCommand,createObject,placeNewObject,versionExportPath,
  type BooleanOperation,type GroupTransform,type InstanceBranch,type InstanceCommand,type MeshResult,
  type ModelObject,type NativeGeometryImpact,type NativeRenderPlan,type PrimitiveKind,type PrimitiveParams,type SceneHierarchy,type Vec3
} from '@modra/shared';
import {VersionReviewButton} from './VersionReview';
import {api,RevisionChangedError} from './api';
import {NativeSceneTree} from './NativeSceneTree';
import {NativeParametricEditors} from './NativeParametricEditors';
import {BrepShellDialog} from './BrepShellDialog';
import {planNativeV2Preview,type NativeV2PreviewPlan} from './nativeV2PreviewPlan';
import {nativeV2Preview,warmNativeV2Preview} from './nativeV2Preview';

const Viewport=lazy(async()=>({default:(await import('./Viewport')).Viewport}));
type HistoryItem={sha256:string;revision:number;sceneCount:number;geometryCount:number;updatedAt:string};
const nativeKinds: {kind:PrimitiveKind;label:string}[]=[
  {kind:'box',label:'立方体'},{kind:'cylinder',label:'圆柱体'},
  {kind:'sphere',label:'球体'},{kind:'cone',label:'圆锥体'},
  {kind:'tube',label:'空心圆管'},{kind:'torus',label:'圆环'},
  {kind:'extrusion',label:'草图拉伸'},{kind:'profile',label:'封闭截面'},
  {kind:'polyline',label:'折线'},{kind:'spline',label:'样条曲线'},
  {kind:'revolve',label:'旋转成形'},{kind:'loft',label:'放样'},
  {kind:'sweep',label:'扫掠'},
  {kind:'nurbsCurve',label:'NURBS 曲线'},
  {kind:'nurbsSurface',label:'NURBS 曲面'}
];
const geometryParameters:Partial<Record<PrimitiveKind,(keyof PrimitiveParams)[]>>={
  box:['width','height','depth','bevel'],
  cylinder:['radius','height','segments'],
  sphere:['radius','segments'],
  cone:['radius','topRadius','height','segments'],
  tube:['radius','innerRadius','height','segments'],
  torus:['radius','innerRadius','segments'],
  extrusion:['height']
};
const parameterNames:Partial<Record<keyof PrimitiveParams,string>>={
  width:'宽度',height:'高度',depth:'深度',radius:'半径',
  topRadius:'顶部半径',innerRadius:'内半径',segments:'分段数',bevel:'倒角'
};
const axes=['X','Y','Z'] as const;
function VectorFields({title,prefix,value,revision,disabled,step,min,max,onChange}:{
  title:string;prefix:string;value:Vec3;revision:number;disabled:boolean;
  step:number;min?:number;max?:number;onChange:(value:Vec3)=>void
}){
  return <>
    <div className="native-section-title">{title}</div>
    {axes.map((axis,index)=>
      <label key={prefix+'-'+axis}>{axis}
        <input aria-label={prefix+' '+axis}
          key={prefix+'-'+axis+'-'+revision} type="number"
          step={step} min={min} max={max}
          defaultValue={Math.round(value[index]*1e6)/1e6} disabled={disabled}
          onKeyDown={event=>{if(event.key==='Enter')event.currentTarget.blur();}}
          onBlur={event=>{
            if(!event.currentTarget.value.trim())return;
            const next=Number(event.currentTarget.value);
            if(!Number.isFinite(next)||min!==undefined&&next<min||
              max!==undefined&&next>max||next===value[index])return;
            const updated=[...value] as Vec3;updated[index]=next;
            onChange(updated);
          }}/>
      </label>)}
  </>;
}

/** The v2 document can be an independent draft or the activated canonical
 * model. Both states use the same persistent branch and history.
 */
export function NativeInstancesWorkbench({projectId,onClose,onPrimaryChanged,
  onBusyChange,onCommitted,referenceMeshes,referenceControls,referencePanel,externalBusy=false,presentation='modal'}:{
  projectId:string;onClose?:()=>void;onPrimaryChanged:(head:{format:'v1'|'v2';revision:number})=>void;
  onBusyChange?:(value:boolean)=>void;
  onCommitted?:(revision:number,name:string)=>void;
  /** A primary v2 project owns the workspace; legacy v1 projects can open
   * the exact same editor as a temporary branch dialog. */
  presentation?:'modal'|'workspace';
  externalBusy?:boolean;
  referenceMeshes?:Array<{id:string;name:string;mesh:MeshResult}>;
  referenceControls?:ReactNode;
  referencePanel?:ReactNode;
}){
  const [branch,setBranch]=useState<InstanceBranch|null>(null);
  const [checked,setChecked]=useState(false);
  const [primaryFormat,setPrimaryFormat]=useState<'v1'|'v2'>(presentation==='workspace'?'v2':'v1');
  const [objects,setObjects]=useState<ModelObject[]>([]);
  const [hierarchy,setHierarchy]=useState<SceneHierarchy|null>(null);
  const [mesh,setMesh]=useState<MeshResult|null>(null);
  const [renderPlan,setRenderPlan]=useState<NativeRenderPlan|null>(null);
  const [geometryImpact,setGeometryImpact]=useState<NativeGeometryImpact|null>(null);
  const [selectedId,setSelectedId]=useState<string|null>(null);
  const [selectedGroupId,setSelectedGroupId]=useState<string|null>(null);
  const [groupName,setGroupName]=useState('');
  const [groupMembers,setGroupMembers]=useState<string[]>([]);
  const [history,setHistory]=useState<HistoryItem[]>([]);
  const [saving,setSaving]=useState(false);
  const [reading,setReading]=useState(true);
  const [readError,setReadError]=useState('');
  const [savedRevision,setSavedRevision]=useState<number|null>(null);
  const busy=externalBusy||saving||reading||Boolean(readError);
  const [error,setError]=useState('');
  const [mode,setMode]=useState<'translate'|'rotate'|'scale'|null>(null);
  const [fitToken,setFitToken]=useState(0);
  const [newKind,setNewKind]=useState<PrimitiveKind>('box');
  const [booleanToolId,setBooleanToolId]=useState('');
  const [booleanOperation,setBooleanOperation]=useState<BooleanOperation>('subtract');
  const [arrayCount,setArrayCount]=useState(3);
  const [arrayOffset,setArrayOffset]=useState<Vec3>([60,0,0]);
  const [arrayIndependent,setArrayIndependent]=useState(false);
  const [shellOpen,setShellOpen]=useState(false);
  const [preview,setPreview]=useState<{mesh:MeshResult;objects:ModelObject[];baseRevision:number}|null>(null);
  const generation=useRef(0);
  const revisionRef=useRef(0);
  const busyRef=useRef(false);
  const projectionPending=useRef(true);
  const mounted=useRef(false);
  const previewSequence=useRef(0);
  const previewRequest=useRef<AbortController|null>(null);
  const clearPreview=useCallback(()=>{
    previewSequence.current++;
    previewRequest.current?.abort();
    previewRequest.current=null;
    setPreview(null);
  },[]);
  const startPreview=useCallback((plan:NativeV2PreviewPlan|undefined)=>{
    if(!plan||plan.projectId!==projectId||plan.baseRevision!==revisionRef.current){
      clearPreview();return;
    }
    const sequence=++previewSequence.current;
    previewRequest.current?.abort();
    const request=new AbortController();
    previewRequest.current=request;
    void nativeV2Preview(plan,request.signal).then(module=>{
      if(!module||request.signal.aborted||!mounted.current||
        sequence!==previewSequence.current||plan.projectId!==projectId||
        plan.baseRevision!==revisionRef.current)return;
      setPreview({mesh:module,objects:plan.objects,baseRevision:plan.baseRevision});
    }).catch(()=>{/* The server commit remains the only result. */});
  }, [projectId,clearPreview]);
  useEffect(()=>()=>{
    previewSequence.current++;
    previewRequest.current?.abort();
    previewRequest.current=null;
  },[]);
  useEffect(()=>{if(branch)warmNativeV2Preview();},[branch]);
  useEffect(()=>{onBusyChange?.(saving);},[saving,onBusyChange]);
  useEffect(()=>()=>onBusyChange?.(false),[onBusyChange]);

  const refresh=useCallback(async()=>{
    const token=++generation.current;
    const isCurrent=()=>mounted.current&&token===generation.current;
    clearPreview();
    projectionPending.current=true;
    setReading(true);setReadError('');
    try{
      for(let attempt=0;attempt<3;attempt++){
        let current:InstanceBranch;
        try{current=await api.native.get(projectId);}
        catch(cause){
          if(!isCurrent())return;
          if(!(cause as Error).message.includes('原生实例分支不存在')||revisionRef.current!==0)
            throw cause;
          setBranch(null);setMesh(null);setRenderPlan(null);setHierarchy(null);
          setObjects([]);setHistory([]);setChecked(true);
          setSavedRevision(null);
          projectionPending.current=false;
          return;
        }
        if(!isCurrent())return;
        const revision=current.document.metadata.revision;
        if(revision<revisionRef.current)continue;
        revisionRef.current=revision;
        try{
          const [scene,geometry,versions,primary,tree]=await Promise.all([
            api.native.objects(projectId,revision),
            api.native.renderPlan(projectId,revision),
            api.native.history(projectId,0,12),api.primary.status(projectId),
            api.native.hierarchy(projectId,revision)
          ]);
          if(!isCurrent())return;
          if(versions.items[0]?.revision!==revision||scene.revision!==revision||geometry.revision!==revision||
            tree.revision!==revision||(primary.format==='v2'&&primary.revision!==revision))continue;
          setBranch(current);setObjects(scene.objects);setHierarchy(tree);
          setPrimaryFormat(primary.format);
          setRenderPlan(geometry);setMesh(geometry.mode==='legacy'?geometry.mesh:null);
          setHistory(versions.items);setChecked(true);
          setSavedRevision(null);
          projectionPending.current=false;
          setSelectedId(previous=>scene.objects.some(o=>o.id===previous)?previous:(scene.objects[0]?.id??null));
          setSelectedGroupId(previous=>current.document.groups?.some(g=>g.id===previous)?previous:null);
          setGroupMembers(previous=>previous.filter(id=>current.document.scene.some(node=>node.id===id)));
          return;
        }catch(cause){
          if(!isCurrent())return;
          if(!(cause instanceof RevisionChangedError))throw cause;
        }
      }
      throw new Error('实例分支连续变化，无法获得一致的快照');
    }catch(cause){
      if(isCurrent())setReadError((cause as Error).message);
    }finally{
      if(isCurrent())setReading(false);
    }
  },[projectId,clearPreview]);
  useEffect(()=>{
    mounted.current=true;
    void refresh();
    return()=>{mounted.current=false;generation.current++;};
  },[refresh]);
  useEffect(()=>{
    const events=new EventSource('/api/projects/'+projectId+'/native-instances/events');
    const listener=(message:MessageEvent)=>{
      try{
        const change=JSON.parse(message.data) as {revision:number;removed?:boolean;source?:string};
        // The mount effect is already loading the latest snapshot. Ignoring
        // only the first SSE connection avoids a duplicate Rust render plan;
        // a later reconnect still refreshes if its revision is newer.
        if(change.source==='connect'&&revisionRef.current===0)return;
        const removed=change.removed||change.source==='connect'&&change.revision===0;
        if(removed)revisionRef.current=0;
        if(removed||change.source?.startsWith('primary-')||
          (Number.isSafeInteger(change.revision)&&
          change.revision>revisionRef.current))
          void refresh();
      }catch{/* Ignore unrelated or malformed event data; refresh remains available. */}
    };
    events.addEventListener('revision',listener);
    return()=>{
      events.removeEventListener('revision',listener);
      events.close();
    };
  },[projectId,refresh]);
  const submit=async(action:()=>Promise<InstanceBranch|{format:'v1'|'v2';revision:number}>,
    plan?:NativeV2PreviewPlan)=>{
    if(externalBusy||projectionPending.current)return false;
    // A second action can arrive before React commits the disabled controls.
    if(busyRef.current){
      setError('上一项编辑仍在保存，请完成后重试');
      return false;
    }
    if(plan)startPreview(plan);else clearPreview();
    busyRef.current=true;
    setSaving(true);setError('');
    try{
      const next=await action();
      if(!mounted.current)return true;
      if('document' in next){
        const revision=next.document.metadata.revision;
        revisionRef.current=Math.max(revision,revisionRef.current);
        setSavedRevision(revision);
        onCommitted?.(revision,next.document.metadata.name);
        void refresh();
      }else{
        onPrimaryChanged(next);
      }
      return true;
    }catch(cause){
      if(mounted.current){
        setError((cause as Error).message);
        if(cause instanceof RevisionChangedError)void refresh();
      }
      return false;
    }finally{
      busyRef.current=false;
      clearPreview();
      if(mounted.current)setSaving(false);
    }
  };
  const commit=(commands:InstanceCommand[],
    previewCommand?:()=>NativeV2PreviewPlan|undefined)=>{
    if(!branch)return Promise.resolve(false);
    return submit(()=>api.native.commit(projectId,revisionRef.current,commands),
      previewCommand?.());
  };
  const switchPrimary=()=>{
    if(!branch)return;
    if(primaryFormat==='v2'){
      if(!window.confirm('切回 v1 会显示激活前的旧模型，v2 中的所有修改和历史仍会保留。确定切回吗？'))return;
      void submit(()=>api.primary.rollback(projectId,revisionRef.current));
    }else{
      if(!window.confirm('切换后将以 v2 为主模型，旧版编辑命令将禁用；原 v1 项目及历史保持不变。确定设为主模型吗？'))return;
      void submit(()=>api.primary.activate(projectId,branch.sourceRevision,revisionRef.current));
    }
  };
  const selected=objects.find(obj=>obj.id===selectedId)??null;
  const selectedGroup=branch?.document.groups?.find(group=>group.id===selectedGroupId);
  const selectedGroupTransform=selectedGroupId?
    branch?.document.groupTransforms?.[selectedGroupId]:undefined;
  const groupedIds=new Set(branch?.document.groups?.flatMap(group=>group.objectIds)??[]);
  const toolIds=new Set(branch?.document.features.booleans.map(step=>step.toolId)??[]);
  const groupCandidates=objects.filter(obj=>!groupedIds.has(obj.id)&&!toolIds.has(obj.id));
  const shapeParameters=selected?geometryParameters[selected.kind]??[]:[];
  const geometryId=branch?.document.scene.find(node=>node.id===selectedId)?.geometryId;
  const sharedCount=branch?.document.scene.filter(node=>node.geometryId===geometryId).length??0;
  const booleanSteps=branch?.document.features.booleans.filter(step=>step.targetId===selectedId)??[];
  const isBooleanTool=branch?.document.features.booleans.some(step=>step.toolId===selectedId)??false;
  const sourceLinks=branch?.document.features.sources.filter(link=>link.targetId===selectedId)??[];
  useEffect(()=>{
    if(!branch||!geometryId){setGeometryImpact(null);return;}
    let disposed=false;
    setGeometryImpact(null);
    void api.native.geometryImpact(projectId,branch.document.metadata.revision,geometryId)
      .then(result=>{if(!disposed)setGeometryImpact(result);})
      .catch(()=>{if(!disposed)setGeometryImpact(null);});
    return()=>{disposed=true;};
  },[projectId,branch?.document.metadata.revision,geometryId]);
  const createInstance=()=>{
    if(!selected)return;
    void commit([{
      op:'instantiate',id:crypto.randomUUID(),sourceId:selected.id,
      name:selected.name+' 实例',
      position:[selected.position[0]+60,...selected.position.slice(1)] as Vec3
    }]);
  };
  const duplicateIndependent=()=>{
    if(!selected)return;
    const id=crypto.randomUUID();
    void commit([{op:'duplicate_independent',sourceId:selected.id,id,
      position:[selected.position[0]+60,selected.position[1],selected.position[2]]}])
      .then(ok=>{if(ok)setSelectedId(id);});
  };
  const arrayInstances=()=>{
    if(!selected||!branch||!Number.isInteger(arrayCount)||arrayCount<1||
      arrayCount>20||arrayOffset.every(value=>value===0))return;
    const commands:InstanceCommand[]=Array.from({length:arrayCount},(_,index)=>{
      const id=crypto.randomUUID();
      const position=selected.position.map((value,axis)=>
        value+arrayOffset[axis]*(index+1)) as Vec3;
      return arrayIndependent?
        {op:'duplicate_independent' as const,sourceId:selected.id,id,position}:
        {op:'instantiate' as const,sourceId:selected.id,id,position};
    });
    void commit(commands);
  };
  const addGeometry=()=>{
    if(!branch)return;
    const object=placeNewObject(createObject(newKind),branch.document.scene.length);
    void commit([{op:'add',object}]).then(ok=>{if(ok)setSelectedId(object.id);});
  };
  const planPreview=(commands:InstanceCommand[])=>branch?
    planNativeV2Preview({projectId,revision:branch.document.metadata.revision,
      document:branch.document,objects,commands}):undefined;
  const addBoolean=()=>{
    if(!selected||!booleanToolId||selected.id===booleanToolId)return;
    const command={op:'add_boolean' as const,targetId:selected.id,toolId:booleanToolId,
      operation:booleanOperation,featureId:crypto.randomUUID()};
    void commit([command],()=>planPreview([command]));
  };
  const createGroup=()=>{
    if(!branch||groupMembers.length<2||!groupName.trim())return;
    const id=crypto.randomUUID();
    void commit([{op:'group_create',id,name:groupName.trim(),objectIds:groupMembers}]).then(ok=>{
      if(ok){setSelectedGroupId(id);setGroupMembers([]);setGroupName('');}
    });
  };
  const updateGroup=(patch:Partial<GroupTransform>)=>{
    if(!selectedGroupId)return;
    void commit([{op:'group_transform',id:selectedGroupId,patch}]);
  };
  const detach=()=>{
    if(!selected||sharedCount<2)return;
    void commit([{op:'detach',id:selected.id,geometryId:crypto.randomUUID()}]);
  };
  const scenePatch=(id:string,patch:Extract<InstanceCommand,{op:'scene_update'}>['patch'])=>{
    const command={op:'scene_update' as const,id,patch};
    void commit([command],()=>planPreview([command]));
  };
  const geometryPatch=(patch:Extract<InstanceCommand,{op:'geometry_update'}>['patch'])=>{
    if(!geometryId)return;
    const command={op:'geometry_update' as const,geometryId,patch};
    void commit([command],()=>planPreview([command]));
  };
  const sourcePatch=(patch:Extract<InstanceCommand,{op:'source_update'}>['patch'])=>{
    if(selected)void commit([{op:'source_update',id:selected.id,patch}]);
  };

  useEffect(()=>{
    const keydown=(event:KeyboardEvent)=>{
      if(event.defaultPrevented||event.altKey||
        (event.target as HTMLElement|null)?.closest(
          'input,textarea,select,[contenteditable="true"]'))return;
      const key=event.key.toLowerCase();
      if((event.metaKey||event.ctrlKey)&&key==='z'){
        if(!branch||busyRef.current||projectionPending.current)return;
        const direction=event.shiftKey?'redo':'undo';
        const enabled=direction==='undo'?
          (branch.history?.undoStack?.length??(
            branch.document.metadata.revision>1?1:0))>0:
          (branch.history?.redoStack?.length??0)>0;
        if(!enabled)return;
        event.preventDefault();
        void submit(()=>direction==='undo'?
          api.native.undo(projectId,branch.document.metadata.revision):
          api.native.redo(projectId,branch.document.metadata.revision));
        return;
      }
      if(event.ctrlKey||event.metaKey||!branch)return;
      if(key==='f'){event.preventDefault();setFitToken(value=>value+1);return;}
      if(key==='escape'){setMode(null);return;}
      if(!selectedId)return;
      const next=({g:'translate',r:'rotate',s:'scale'} as const)[
        key as 'g'|'r'|'s'];
      if(!next||busyRef.current)return;
      if(next!=='translate'&&booleanSteps.length)return;
      event.preventDefault();setMode(next);
    };
    window.addEventListener('keydown',keydown);
    return()=>window.removeEventListener('keydown',keydown);
  },[branch,projectId,selectedId,booleanSteps.length,refresh,onPrimaryChanged,onCommitted]);

  const displayMesh=preview?.mesh??mesh;
  const displayObjects=preview?.objects??objects;
  const displayPlan=preview?null:renderPlan?.mode==='instanced'?renderPlan:null;

  return <div className={`native-overlay ${presentation==='workspace'?'native-integrated':''}`}
    role={presentation==='workspace'?'region':'dialog'}
    aria-modal={presentation==='modal'?true:undefined}
    aria-label={presentation==='workspace'?'原生 v2 建模工作区':'共享几何实例工作台'}>
    <div className="native-top">
      <div><strong><Link2 size={18}/>{presentation==='workspace'?'原生建模':'共享几何实例'}</strong>
        <small>{saving?'正在保存…':savedRevision!==null?`已保存 · v${savedRevision}`:
          primaryFormat==='v2'?'当前权威模型 · v2':'独立 v2 实例分支'}</small>
      </div>
      <div className="native-actions">
        {branch&&<button type="button" disabled={busy} onClick={()=>setShellOpen(true)}>
          B-rep 壳体</button>}
        {branch&&<button type="button" onClick={switchPrimary} disabled={busy}>
          {primaryFormat==='v2'?'切回 v1':'设为主模型'}</button>}
        <button type="button" onClick={()=>void refresh()}
          disabled={saving||reading}><RefreshCcw size={15}/>刷新</button>
        {presentation==='modal'&&branch&&<a href={api.native.exportUrl(projectId,branch.document.metadata.revision,'glb')}
          download><Download size={15}/>导出 GLB</a>}
        {presentation==='modal'&&<button type="button" aria-label="关闭实例工作台"
          onClick={onClose}><X size={18}/></button>}
      </div>
    </div>
    {error&&<div className="native-error" role="alert">{error}
      <button type="button" onClick={()=>setError('')} aria-label="关闭错误"><X size={14}/></button>
    </div>}
    {readError&&<div className="projection-status native-error" role="alert">
      <span>{savedRevision!==null?`v${savedRevision} 已保存，`:''}实例工作台刷新失败：{readError}
        {branch?`（当前显示 v${branch.document.metadata.revision}）`:''}</span>
      <button type="button" onClick={()=>void refresh()}>重试实例刷新</button>
    </div>}
    {reading&&savedRevision!==null&&<div className="projection-status" role="status">正在更新实例工作台…</div>}
    {(!checked||!branch&&(reading||readError))?<div className="native-prompt">{reading?'正在读取原生实例分支…':'实例工作台暂不可用'}</div>:
    !branch?<div className="native-prompt">
      <Box size={32}/>
      <strong>尚未创建原生实例分支</strong>
      <p>从当前项目创建独立的 v2 分支。其后共享几何、场景变换和版本历史独立保存，不影响原编辑器。</p>
      <button type="button" disabled={busy} onClick={()=>void submit(()=>
        api.native.create(projectId))}><Plus size={16}/>从当前项目创建分支</button>
    </div>:
    <div className="native-body">
      <aside className="native-list">
        {referenceControls}
        <div className="native-section-title">项目名称</div>
        <input className="native-project-name" aria-label="项目名称"
          key={branch.document.metadata.revision+'-'+branch.document.metadata.name}
          defaultValue={branch.document.metadata.name} disabled={busy} maxLength={120}
          onKeyDown={event=>{if(event.key==='Enter')event.currentTarget.blur();}}
          onBlur={event=>{
            const name=event.currentTarget.value.trim();
            if(name&&name!==branch.document.metadata.name)
              void commit([{op:'rename_project',name}]);
          }}/>
        <div className="native-section-title">添加几何体</div>
        <div className="native-create-row">
          <select aria-label="几何类型" disabled={busy} value={newKind}
            onChange={event=>setNewKind(event.target.value as PrimitiveKind)}>
            {nativeKinds.map(item=><option value={item.kind} key={item.kind}>{item.label}</option>)}
          </select>
          <button type="button" disabled={busy} onClick={addGeometry}
            aria-label="添加新几何体"><Plus size={16}/></button>
        </div>
        <div className="native-section-title">场景树 <span>{objects.length}</span></div>
        <div className="native-stats">
          {branch.document.geometry.length} 个几何定义 · v{branch.document.metadata.revision}
          {renderPlan?.mode==='instanced'&&<div className="native-render-stats">
            GPU 实例化 · {renderPlan.templates.length} 份网格模板 /
            {renderPlan.instances.length} 个可见实例
          </div>}
          {renderPlan?.mode==='legacy'&&<div className="native-render-stats">
            复杂特征 · Rust 兼容计算
          </div>}
        </div>
        {hierarchy&&<NativeSceneTree hierarchy={hierarchy} objects={objects}
          selectedId={selectedId} selectedGroupId={selectedGroupId} busy={busy}
          onSelectObject={id=>{setSelectedGroupId(null);setSelectedId(id);}}
          onSelectGroup={id=>{setSelectedGroupId(id);setSelectedId(null);}}
          onVisibility={(id,visible)=>scenePatch(id,{visible})}/>}
        <div className="native-section-title">新建分组</div>
        {groupCandidates.length>=2&&<div className="native-group-create">
          <input aria-label="新分组名称" placeholder="分组名称" maxLength={80}
            value={groupName} disabled={busy}
            onChange={event=>setGroupName(event.target.value)}/>
          <div className="native-group-members">
            {groupCandidates.map(object=>
              <label key={object.id}><input type="checkbox" disabled={busy}
                checked={groupMembers.includes(object.id)}
                onChange={event=>setGroupMembers(current=>event.target.checked?
                  [...current,object.id]:current.filter(id=>id!==object.id))}/>
                <span>{object.name}</span>
              </label>)}
          </div>
          <button type="button" disabled={busy||groupMembers.length<2||!groupName.trim()}
            onClick={createGroup}><Plus size={14}/>创建分组</button>
        </div>}
        <div className="native-section-title">历史版本</div>
        <div className="native-history-actions">
          <button type="button" disabled={busy||!(branch.history?.undoStack?.length||
            branch.document.metadata.revision>1&&!branch.history)}
            onClick={()=>void submit(()=>api.native.undo(projectId,
              branch.document.metadata.revision))}><RotateCcw size={14}/>撤销</button>
          <button type="button" disabled={busy||!branch.history?.redoStack?.length}
            onClick={()=>void submit(()=>api.native.redo(projectId,
              branch.document.metadata.revision))}><RotateCw size={14}/>重做</button>
        </div>
        <div className="native-history">
          {history.map(item=><div key={item.revision}>
            <span>v{item.revision} · {item.sceneCount} 实例</span>
            <a className="icon-button" download title={`导出 v${item.revision} GLB`} aria-label={`导出 v${item.revision} GLB`}
              href={versionExportPath(projectId,item.revision,'glb',{source:'v2',digest:item.sha256})}><Download size={14}/></a>
            <VersionReviewButton projectId={projectId} store={{source:'v2',digest:item.sha256}}
              revision={item.revision} head={branch.document.metadata.revision} headDigest={history[0]?.sha256}/>
            {item.revision!==branch.document.metadata.revision&&
              <button type="button" disabled={busy} onClick={()=>
                void submit(()=>api.native.restore(projectId,
                  branch.document.metadata.revision,item.revision))}>恢复</button>}
          </div>)}
        </div>
      </aside>
      <section className="native-view">
        <Suspense fallback={<div className="native-prompt">加载三维视口…</div>}>
          <Viewport mesh={displayMesh} ghostMesh={null} objects={displayObjects}
            nativePlan={displayPlan} referenceMeshes={referenceMeshes}
            selectedId={selectedId} selectedComponent={null} selectedFloor={null}
            mode={busy||(booleanSteps.length>0&&mode!=='translate')?null:mode}
            projectId={projectId+':native'} fitToken={fitToken}
            onSelect={id=>{setSelectedGroupId(null);setSelectedId(id);}}
            onTransform={(id,patch)=>scenePatch(id,patch)}/>
        </Suspense>
        <div className="native-view-toolbar">
          {(['translate','rotate','scale'] as const).map(value=>
            <button type="button" key={value} className={mode===value?'active':''}
              disabled={!selected||busy||(booleanSteps.length>0&&value!=='translate')}
              onClick={()=>setMode(mode===value?null:value)}>
              {value==='translate'?'移动':value==='rotate'?'旋转':'缩放'}
            </button>)}
          <button type="button" onClick={()=>setFitToken(n=>n+1)}>聚焦全部</button>
        </div>
        {preview&&<div className="preview-actions" role="status">
          <div className="preview-label">本地 WASM 预览 · 等待服务端确认</div>
        </div>}
      </section>
      {referencePanel&&<aside className="native-properties">{referencePanel}</aside>}
      <aside className="native-properties" style={referencePanel?{display:'none'}:undefined}>
        <div className="native-section-title">{selectedGroup?'分组变换':'实例属性'}</div>
        {selectedGroup?<div className="native-edit">
          <strong className="native-group-heading">{selectedGroup.name}</strong>
          {!selectedGroupTransform?<button type="button" disabled={busy}
            onClick={()=>updateGroup({scale:1})}>启用局部坐标</button>:<>
            <VectorFields title="位置 · mm" prefix="分组位置"
              value={selectedGroupTransform.position}
              revision={branch.document.metadata.revision} disabled={busy}
              step={1} onChange={position=>updateGroup({position})}/>
            <VectorFields title="旋转 · °" prefix="分组旋转"
              value={selectedGroupTransform.rotation}
              revision={branch.document.metadata.revision} disabled={busy}
              step={5} onChange={rotation=>updateGroup({rotation})}/>
            <div className="native-section-title">等比缩放</div>
            <label>比例
              <input key={branch.document.metadata.revision+'-gscale'}
                aria-label="分组等比缩放" type="number" step="0.1" min="0.001" max="1000"
                defaultValue={selectedGroupTransform.scale} disabled={busy}
                onKeyDown={event=>{if(event.key==='Enter')event.currentTarget.blur();}}
                onBlur={event=>{
                  const value=Number(event.currentTarget.value);
                  if(Number.isFinite(value)&&value>0&&value<=1000&&
                    value!==selectedGroupTransform.scale)updateGroup({scale:value});
                }}/>
            </label>
          </>}
          <button type="button" onClick={()=>void commit([{
            op:'group_remove',id:selectedGroup.id
          }])} disabled={busy}>
            <Unlink size={14}/>解散分组
          </button>
        </div>:selected?<div className="native-edit">
          <label>名称
            <input key={'name-'+selected.id+'-'+branch.document.metadata.revision}
              defaultValue={selected.name} disabled={busy}
              onKeyDown={event=>{if(event.key==='Enter')event.currentTarget.blur();}}
              onBlur={event=>{
                const name=event.currentTarget.value.trim();
                if(name&&name!==selected.name)scenePatch(selected.id,{name});
              }}/>
          </label>
          <label>独立颜色
            <input aria-label="实例颜色" type="color" value={selected.color} disabled={busy}
              onChange={event=>scenePatch(selected.id,{color:event.target.value})}/>
          </label>
          <VectorFields title="位置 · mm" prefix="对象位置" value={selected.position}
            revision={branch.document.metadata.revision} disabled={busy}
            step={1} onChange={position=>scenePatch(selected.id,{position})}/>
          <VectorFields title="旋转 · °" prefix="对象旋转" value={selected.rotation}
            revision={branch.document.metadata.revision}
            disabled={busy||booleanSteps.length>0} step={5}
            onChange={rotation=>scenePatch(selected.id,{rotation})}/>
          <VectorFields title="缩放" prefix="对象缩放" value={selected.scale}
            revision={branch.document.metadata.revision}
            disabled={busy||booleanSteps.length>0} step={0.1} min={0.001} max={1000}
            onChange={scale=>scenePatch(selected.id,{scale})}/>
          <div className="native-section-title">共享几何</div>
          <div className="native-geometry-id" title={geometryId}>{geometryId}</div>
          <p>{sharedCount} 个场景实例使用此定义。修改几何参数会同步影响所有关联实例。</p>
          {geometryImpact&&<p className="native-feature-impact">
            定义变更影响 {geometryImpact.directInstances.length} 个直接实例、
            {geometryImpact.affected.length} 个下游对象
            {geometryImpact.affectedShells.length?
              '及 '+geometryImpact.affectedShells.length+' 个 B-rep 壳体':''}。
          </p>}
          {sourceLinks.length>0&&<p>
            保留 {sourceLinks.length} 条实时源引用（{sourceLinks.map(link=>link.type).join(' / ')}）；
            原始截面或路径更新会传播到此实例。
          </p>}
          {booleanSteps.length>0&&<p>
            包含 {booleanSteps.length} 个独立布尔步骤；复制时自动创建独立工具节点。
            当前布尔实例只支持平移，工具会同步跟随。
          </p>}
          {booleanSteps.length>0&&<div className="native-boolean-list">
            {[...booleanSteps].sort((a,b)=>a.index-b.index).map(step=>
              <div key={step.id} className="native-boolean-step">
                <span>{step.operation==='subtract'?'差集':step.operation==='union'?'并集':'交集'} ·
                  {objects.find(item=>item.id===step.toolId)?.name??step.toolId}</span>
                <button type="button" aria-label="布尔步骤上移" title="上移"
                  disabled={busy||step.index===0}
                  onClick={()=>void commit([{
                    op:'move_boolean_feature',targetId:selected.id,featureId:step.id,direction:'up'
                  }])}><ChevronUp size={14}/></button>
                <button type="button" aria-label="布尔步骤下移" title="下移"
                  disabled={busy||step.index===booleanSteps.length-1}
                  onClick={()=>void commit([{
                    op:'move_boolean_feature',targetId:selected.id,featureId:step.id,direction:'down'
                  }])}><ChevronDown size={14}/></button>
                <button type="button" disabled={busy} onClick={()=>void commit([{
                  op:'set_boolean_enabled',
                    targetId:selected.id,featureId:step.id,enabled:step.enabled===false
                }])}>{step.enabled===false?'启用':'停用'}</button>
                <button type="button" disabled={busy} aria-label="删除布尔步骤"
                  onClick={()=>void commit([{
                    op:'remove_boolean',targetId:selected.id,featureId:step.id
                  }])}><Trash2 size={13}/></button>
              </div>)}
          </div>}
          {!isBooleanTool&&objects.length>1&&<div className="native-boolean-create">
            <span>添加布尔特征</span>
            <select aria-label="布尔运算" value={booleanOperation} disabled={busy}
              onChange={event=>setBooleanOperation(event.target.value as BooleanOperation)}>
              <option value="subtract">差集</option><option value="union">并集</option>
              <option value="intersect">交集</option>
            </select>
            <select aria-label="布尔工具对象" disabled={busy}
              value={booleanToolId&&booleanToolId!==selected.id?booleanToolId:''}
              onChange={event=>setBooleanToolId(event.target.value)}>
              <option value="">选择工具对象</option>
              {objects.filter(item=>item.id!==selected.id).map(item=>
                <option value={item.id} key={item.id}>{item.name}</option>)}
            </select>
            <button type="button" disabled={busy||!booleanToolId||booleanToolId===selected.id}
              onClick={addBoolean}>添加布尔步骤</button>
          </div>}
          {isBooleanTool&&<p>当前对象是布尔工具。请复制其所属目标实例，而不是单独复制工具。</p>}
          {shapeParameters.map(key=><label key={key}>{parameterNames[key]??key}
            <input key={key+'-'+geometryId+'-'+branch.document.metadata.revision}
              aria-label={'几何'+(parameterNames[key]??key)}
              type="number" min={key==='topRadius'||key==='bevel'?0:0.001}
              max={key==='segments'?128:undefined}
              step={key==='segments'?1:0.1} disabled={busy}
              defaultValue={selected.params[key]??0}
              onKeyDown={event=>{if(event.key==='Enter')event.currentTarget.blur();}}
              onBlur={event=>{
                if(!event.currentTarget.value.trim())return;
                const value=Number(event.currentTarget.value);
                if(Number.isFinite(value)&&value>=(key==='topRadius'||key==='bevel'?0:0.001)&&
                  (key!=='segments'||Number.isInteger(value)&&value>=6&&value<=128)&&
                  value!==selected.params[key]&&geometryId)
                  geometryPatch({params:{...selected.params,[key]:value}});              }}/>
          </label>)}
          <NativeParametricEditors key={selected.id} object={selected}
            objects={objects} project={{...branch.document.metadata,objects,
              ...(branch.document.shells?{brepShells:branch.document.shells}:{})}}
            busy={busy} onGeometry={geometryPatch} onSources={sourcePatch}
            onSelectObject={id=>{setSelectedGroupId(null);setSelectedId(id);}}/>
          <button type="button" onClick={createInstance} disabled={busy||isBooleanTool}>
            <Copy size={14}/>创建关联实例
          </button>
          <button type="button" onClick={duplicateIndependent} disabled={busy||isBooleanTool}>
            <Copy size={14}/>独立复制
          </button>
          {!isBooleanTool&&<div className="native-array-controls">
            <div className="native-section-title">阵列</div>
            <label>数量
              <input aria-label="阵列数量" type="number" min={1} max={20} step={1}
                disabled={busy} value={arrayCount}
                onChange={event=>setArrayCount(Number(event.target.value))}/>
            </label>
            {axes.map((axis,index)=><label key={'array-'+axis}>间距 {axis}
              <input aria-label={'阵列间距 '+axis} type="number" step={10}
                disabled={busy} value={arrayOffset[index]}
                onChange={event=>{
                  const offset=[...arrayOffset] as Vec3;
                  offset[index]=Number(event.target.value);setArrayOffset(offset);
                }}/>
            </label>)}
            <label className="native-array-option">
              <input type="checkbox" checked={arrayIndependent} disabled={busy}
                onChange={event=>setArrayIndependent(event.target.checked)}/>
              <span>独立几何</span>
            </label>
            <button type="button" disabled={busy||!Number.isInteger(arrayCount)||
              arrayCount<1||arrayCount>20||arrayOffset.some(v=>!Number.isFinite(v))||
              arrayOffset.every(v=>v===0)}
              onClick={arrayInstances}>创建阵列</button>
          </div>}
          <button type="button" onClick={detach} disabled={busy||sharedCount<2}>
            <Unlink size={14}/>解除几何共享
          </button>
          <button type="button" className="danger" disabled={busy}
            onClick={()=>void commit([{op:'remove_instance',id:selected.id}])}>
            <Trash2 size={14}/>删除此实例
          </button>
        </div>:<p className="native-none">选择场景实例以编辑</p>}
      </aside>
    </div>}
    {shellOpen&&branch&&<BrepShellDialog
      project={{...branch.document.metadata,objects,
        ...(branch.document.shells?{brepShells:branch.document.shells}:{})}}
      busy={busy} native onClose={()=>setShellOpen(false)}
      onCommands={commands=>commit(commands.map(asNativeStructuralCommand))}
      onSelectObject={id=>{
        setShellOpen(false);setSelectedGroupId(null);setSelectedId(id);
      }}/>}
  </div>;
}
