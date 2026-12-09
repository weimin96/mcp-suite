import {useEffect,useRef,useState} from 'react';
import {Check,ChevronRight,Download,Info,Layers3,Plus,Trash2,X} from 'lucide-react';
import type {BrepSewReport,BrepShellMeshSummary,ModelCommand,Project} from '@modra/shared';
import {api} from './api';

export function BrepShellDialog({project,busy,onClose,onCommands,onSelectObject,native=false}:{
  project:Project;busy:boolean;onClose:()=>void;native?:boolean;
  onCommands:(commands:ModelCommand[])=>Promise<boolean>;
  onSelectObject:(id:string)=>void;
}){
  const [name,setName]=useState('NURBS 曲面壳体');
  const [members,setMembers]=useState<string[]>([]);
  const [tolerance,setTolerance]=useState(0.001);
  const [selectedShell,setSelectedShell]=useState<string|null>(null);
  const [editName,setEditName]=useState('');
  const [editMembers,setEditMembers]=useState<string[]>([]);
  const [editTolerance,setEditTolerance]=useState(0.001);
  const [report,setReport]=useState<BrepSewReport|null>(null);
  const [loading,setLoading]=useState(false);
  const [error,setError]=useState('');
  const [prepared,setPrepared]=useState<{key:string;result:BrepShellMeshSummary}|null>(null);
  const [preparing,setPreparing]=useState<string|null>(null);
  const prepareRequest=useRef(0);
  const shells=project.brepShells??[];
  const occupied=new Set(shells.flatMap(s=>s.objectIds));
  const available=project.objects.filter(o=>o.kind==='nurbsSurface'&&!occupied.has(o.id));
  const active=shells.find(s=>s.id===selectedShell);
  const activeKey=project.id+':'+project.revision+':'+selectedShell;
  const preparedResult=prepared?.key===activeKey?prepared.result:null;
  useEffect(()=>{
    const target=project.brepShells?.find(shell=>shell.id===selectedShell);
    setEditName(target?.name??'');
    setEditMembers(target?.objectIds??[]);
    setEditTolerance(target?.tolerance??0.001);
  },[project.id,project.revision,selectedShell]);
  useEffect(()=>{
    if(selectedShell&&!shells.some(s=>s.id===selectedShell))setSelectedShell(null);
  },[selectedShell,shells]);
  useEffect(()=>{
    if(!selectedShell){setReport(null);setLoading(false);return;}
    let alive=true;
    setLoading(true);setReport(null);setError('');
    void (native?
      api.native.shellSewing(project.id,selectedShell,project.revision):
      api.brepSewing(project.id,selectedShell)).then(result=>{
      if(alive)setReport(result);
    }).catch(cause=>{
      if(alive)setError((cause as Error).message);
    }).finally(()=>{if(alive)setLoading(false);});
    return()=>{alive=false;};
  },[project.id,project.revision,selectedShell,native]);
  const create=async()=>{
    const shellId=crypto.randomUUID();
    const success=await onCommands([{
      op:'shell_create',shell:{id:shellId,name:name.trim(),objectIds:members,tolerance}
    }]);
    if(success){setMembers([]);setSelectedShell(shellId);}
  };
  const prepareMesh=async()=>{
    if(!selectedShell)return;
    const serial=++prepareRequest.current;
    const key=activeKey;
    setPreparing(key);setPrepared(null);setError('');
    try{
      const result=await (native?
        api.native.shellMeshStatus(project.id,selectedShell,project.revision):
        api.brepShellMeshStatus(project.id,selectedShell));
      if(result.revision!==project.revision)throw new Error('项目版本已更新，请刷新后重新验证');
      if(serial===prepareRequest.current)setPrepared({key,result});
    }catch(cause){
      if(serial===prepareRequest.current)setError((cause as Error).message);
    }finally{
      if(serial===prepareRequest.current)setPreparing(null);
    }
  };
  return <div className="modal-backdrop" onMouseDown={event=>{
    if(event.target===event.currentTarget)onClose();
  }}>
    <div className="modal brep-shell-dialog" role="dialog" aria-modal="true" aria-label="B-rep 壳体">
      <div className="modal-header"><div><h2>B-rep 曲面缝合</h2><p>根据最新 NURBS 边界检查共享边与拓扑状态</p></div>
        <button className="icon-button" type="button" aria-label="关闭" onClick={onClose}><X size={17}/></button>
      </div>
      <div className="modal-body scene-operation-form">
        {shells.map(shell=><div className="brep-shell-row" key={shell.id}>
          <button type="button" className="brep-shell-title"
            aria-expanded={selectedShell===shell.id}
            onClick={()=>setSelectedShell(selectedShell===shell.id?null:shell.id)}>
            <Layers3 size={15}/><strong>{shell.name}</strong>
            <small>{shell.objectIds.length} 个面</small>
            <ChevronRight size={14}/>
          </button>
          <button type="button" className="brep-shell-remove" title="移除壳体"
            aria-label={'移除壳体 '+shell.name} disabled={busy}
            onClick={()=>void onCommands([{op:'shell_remove',id:shell.id}])}>
            <Trash2 size={15}/>
          </button>
        </div>)}
        {active&&<div className="brep-shell-report">
          <div className="brep-shell-member-list">
            {active.objectIds.map(id=>{
              const object=project.objects.find(o=>o.id===id);
              return <button type="button" key={id} onClick={()=>onSelectObject(id)}>
                <span>{object?.name??id}</span><ChevronRight size={12}/>
              </button>;
            })}
          </div>
          {loading?<div className="brep-shell-caption">正在检查曲面边界…</div>:
            report?<div className="brep-shell-report-body">
              <strong className="brep-shell-state">
                {report.validation.classification==='solid_candidate'?'实体几何候选':
                  report.validation.classification==='closed_shell_candidate'?
                    report.validation.meshBoundaryEdges?'拓扑封闭 · 网格待对齐':'封闭壳（检查未完成）':
                    report.validation.classification==='invalid_shell'?'无效壳体':'开放壳'}
              </strong>
              <div className="brep-shell-metrics">
                <div><strong>{report.g0Pairs}</strong><span>G0 共享边</span></div>
                <div><strong>{report.g1Pairs}</strong><span>近似 G1</span></div>
                <div><strong>{report.boundaryEdges.length}</strong><span>开放边</span></div>
                <div><strong>{report.nonManifoldEdges.length}</strong><span>非流形边</span></div>
                <div><strong>{report.orientationIssues.length}</strong><span>方向异常边</span></div>
                <div><strong>{report.connectedComponents}</strong><span>独立片区</span></div>
              </div>
              <div className="brep-shell-metrics">
                <div><strong>{report.sourceEdgeCount}</strong><span>原始边</span></div>
                <div><strong>{report.virtualCuts}</strong><span>虚拟拆分点</span></div>
                <div><strong>{report.edgeCount}</strong><span>拆分后半边</span></div>
              </div>
              <div className="brep-shell-metrics">
                <div><strong>{report.topology.vertices}</strong><span>拓扑顶点</span></div>
                <div><strong>{report.topology.edges}</strong><span>拓扑边</span></div>
                <div><strong>{report.topology.eulerCharacteristic}</strong><span>Euler χ</span></div>
                <div><strong>{report.topology.nonManifoldVertexIds.length}</strong><span>非流形顶点</span></div>
                <div><strong>{report.validation.absoluteVolumeMm3===null?'—':
                  report.validation.absoluteVolumeMm3.toPrecision(5)}</strong><span>近似体积 mm³</span></div>
                <div><strong>{report.validation.intersections===null?'—':
                  report.validation.intersections}</strong><span>网格交叉</span></div>
                <div><strong>{report.validation.meshBoundaryEdges===null?'—':
                  report.validation.meshBoundaryEdges}</strong><span>网格未配对边</span></div>
              </div>
              <div className="brep-shell-caption">匹配容差 {active.tolerance} mm · 最大缝隙 {report.maxGap.toPrecision(3)} mm</div>
              {report.virtualCuts>0&&<div className="brep-shell-caption">
                <Info size={13}/>已在原始 NURBS 参数域数值定位 T 接头；子边和法线由 Rust 内核重新求值，源曲面未修改。
              </div>}
              {report.validation.issues.length>0&&<div className="brep-shell-issues">
                {report.validation.issues.map(issue=><div key={issue}>{issue}</div>)}
              </div>}
              {report.topology.closed&&<div className="brep-shell-export">
                <button type="button" className="primary-button"
                  disabled={busy||preparing===activeKey}
                  onClick={()=>void prepareMesh()}>
                  <Download size={14}/>{preparing===activeKey?'正在校验导出网格…':
                    '校验并生成封闭导出网格'}
                </button>
                {preparedResult&&<>
                  <div className="brep-shell-caption">
                      Rust 参数化网格：统一共享边 {preparedResult.stats.sharedBoundarySegments} 段，
                      最大边界弦高偏差 {preparedResult.stats.maxBoundaryChordErrorMm.toPrecision(3)} mm，
                      内部最大样本偏差 {preparedResult.stats.maxInteriorErrorMm.toPrecision(3)} mm
                      （{preparedResult.stats.interiorRefinementRounds} 轮细分），
                      无需事后拆边；未配对边 {preparedResult.validation.meshBoundaryEdges} 条。
                  </div>
                  <div className="brep-shell-export-links">
                    {(['glb','obj','stl'] as const).map(format=><a key={format}
                      href={native?
                        api.native.shellExportUrl(project.id,selectedShell!,format,project.revision):
                        api.brepShellExportUrl(project.id,selectedShell!,format,project.revision)}
                      download={`shell-v${project.revision}.${format}`}>
                      <Download size={13}/>{format.toUpperCase()}
                    </a>)}
                  </div>
                </>}
              </div>}
              {report.pairs.length>0&&<div className="brep-shell-pairs">
                {report.pairs.map(pair=><div key={pair.edgeA+pair.edgeB}>
                  <Check size={12}/><span>共享边 {pair.direction==='opposite'?'方向一致':'方向冲突'}
                    {pair.angleDeg!==null?' · 切平面 '+pair.angleDeg.toFixed(2)+'°':''}
                  </span></div>)}
              </div>}
              <div className="brep-shell-caption"><Info size={13}/>基于采样与网格的实体候选，不等于精确 B-rep 或 STEP 实体。</div>
            </div>:null}
          {error&&<div className="brep-shell-error" role="alert">{error}</div>}
          <details className="brep-shell-editor">
            <summary>修改成员及缝合容差</summary>
            <label className="text-field"><span>壳体名称</span>
              <input aria-label="编辑壳体名称" value={editName} maxLength={80}
                disabled={busy} onChange={event=>setEditName(event.currentTarget.value)}/>
            </label>
            <label className="number-field"><span>几何容差 (mm)</span>
              <input type="number" aria-label="编辑缝合容差" min="0.000001" max="1" step="0.001"
                disabled={busy} value={editTolerance}
                onChange={event=>setEditTolerance(Number(event.currentTarget.value))}/>
            </label>
            <div className="scene-group-members">
              {project.objects.filter(o=>o.kind==='nurbsSurface'&&
                (!occupied.has(o.id)||active.objectIds.includes(o.id)))
                .map(object=><label key={object.id}>
                  <input type="checkbox" disabled={busy}
                    checked={editMembers.includes(object.id)}
                    onChange={event=>{
                      const checked=event.currentTarget.checked;
                      setEditMembers(previous=>checked?
                        [...previous,object.id]:previous.filter(id=>id!==object.id));
                    }}/>
                  <span>{object.name}</span>
                </label>)}
            </div>
            <button type="button" className="primary-button" disabled={busy||
              !editName.trim()||editMembers.length<2||editMembers.length>16||
              !Number.isFinite(editTolerance)||editTolerance<0.000001||editTolerance>1}
              onClick={()=>void onCommands([{op:'shell_update',id:active.id,patch:{
                name:editName.trim(),objectIds:editMembers,tolerance:editTolerance
              }}])}>
              保存壳体设置
            </button>
          </details>
        </div>}
        <div className="field-label">创建曲面壳体</div>
        <label className="text-field"><span>名称</span>
          <input aria-label="壳体名称" maxLength={80} value={name}
            onChange={event=>setName(event.currentTarget.value)}/>
        </label>
        <label className="number-field"><span>几何容差 (mm)</span>
          <input aria-label="缝合容差" type="number" min="0.000001" max="1"
            step="0.001" value={tolerance} onChange={event=>
              setTolerance(Number(event.currentTarget.value))}/>
        </label>
        <div className="scene-group-members">
          {available.map(object=><label key={object.id}>
            <input type="checkbox" disabled={busy}
              checked={members.includes(object.id)}
              onChange={event=>{
                const checked=event.currentTarget.checked;
                setMembers(previous=>checked?
                  [...previous,object.id]:previous.filter(id=>id!==object.id));
              }}/>
            <span>{object.name}</span>
          </label>)}
          {available.length<2&&<span className="scene-group-empty">至少需要两个尚未加入壳体的 NURBS 曲面</span>}
        </div>
        <button type="button" className="primary-button"
          disabled={busy||!name.trim()||members.length<2||members.length>16||
            !Number.isFinite(tolerance)||tolerance<0.000001||tolerance>1}
          onClick={()=>void create()}><Plus size={14}/>创建 B-rep 壳体</button>
      </div>
    </div>
  </div>;
}
