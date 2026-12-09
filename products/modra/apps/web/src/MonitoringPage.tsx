import {useCallback,useEffect,useMemo,useState,type FormEvent} from 'react';
import {Activity,Box,Clock3,Eye,KeyRound,RefreshCw,Shapes,Wrench,X} from 'lucide-react';
import type {MeshResult} from '@modra/shared';
import {api,type MonitorCustomer,type MonitorOverview,type MonitorProject} from './api';
import type {RuntimeSummary} from '@mcp-suite/control-contracts';
import './control-plane.css';
import {ModelPreview} from './ModelPreview';

const relativeTime=(value:string|null)=>{
  if(!value)return'从未连接';
  const seconds=Math.max(0,Math.floor((Date.now()-Date.parse(value))/1000));
  if(seconds<10)return'刚刚';
  if(seconds<60)return`${seconds} 秒前`;
  if(seconds<3600)return`${Math.floor(seconds/60)} 分钟前`;
  if(seconds<86400)return`${Math.floor(seconds/3600)} 小时前`;
  return`${Math.floor(seconds/86400)} 天前`;
};
const duration=(value:string)=>{
  const seconds=Math.max(0,Math.floor((Date.now()-Date.parse(value))/1000));
  return seconds<60?`${seconds}s`:`${Math.floor(seconds/60)}m ${seconds%60}s`;
};
const statusLabel:Record<MonitorCustomer['status'],string>={
  processing:'处理中',active:'活跃',offline:'离线',disabled:'已禁用'
};
const projectStatusLabel:Record<MonitorProject['status'],string>={
  processing:'处理中',preview:'待提交预览',recent:'最近修改',idle:'空闲'
};

export function MonitoringPage(){
  const [data,setData]=useState<MonitorOverview|null>(null);
  const [selectedId,setSelectedId]=useState<string|null>(null);
  const [authorized,setAuthorized]=useState(false);
  const [adminToken,setAdminToken]=useState('');
  const [loading,setLoading]=useState(true);
  const [error,setError]=useState('');
  const [preview,setPreview]=useState<{customerId:string;project:MonitorProject}|null>(null);
  const [mesh,setMesh]=useState<MeshResult|null>(null);
  const [previewLoading,setPreviewLoading]=useState(false);
  const [previewError,setPreviewError]=useState('');

  const load=useCallback(async(silent=false)=>{
    if(!silent)setLoading(true);
    try{
      const result=await api.adminMonitor.overview();
      setData(result);setAuthorized(true);setError('');
      const modraCustomers=result.customers.filter(item=>item.grants.includes('modra'));
      setSelectedId(current=>modraCustomers.some(item=>item.id===current)?current:modraCustomers[0]?.id??null);
    }catch(cause){
      const message=(cause as Error).message;
      if(message==='需要管理密钥'||message==='需要认证'){
        setAuthorized(false);setData(null);
      }else setError(message);
    }finally{if(!silent)setLoading(false);}
  },[]);

  useEffect(()=>{
    void load();
    if(!authorized)return;
    const timer=window.setInterval(()=>void load(true),5000);
    return()=>window.clearInterval(timer);
  },[load,authorized]);

  useEffect(()=>{
    if(!preview){setMesh(null);setPreviewError('');return;}
    let cancelled=false;
    setMesh(null);setPreviewError('');setPreviewLoading(true);
    api.adminMonitor.mesh(preview.customerId,preview.project.id,preview.project.preview?.previewId)
      .then(result=>{if(!cancelled)setMesh(result);})
      .catch(cause=>{if(!cancelled)setPreviewError((cause as Error).message);})
      .finally(()=>{if(!cancelled)setPreviewLoading(false);});
    return()=>{cancelled=true;};
  },[preview]);

  useEffect(()=>{
    if(!preview||!data)return;
    const latest=data.customers.find(item=>item.id===preview.customerId)?.projects
      .find(item=>item.id===preview.project.id);
    if(!latest)return;
    if(latest.revision!==preview.project.revision||
      latest.preview?.previewId!==preview.project.preview?.previewId)
      setPreview({customerId:preview.customerId,project:latest});
  },[data,preview?.customerId,preview?.project.id,preview?.project.revision,
    preview?.project.preview?.previewId]);

  const customers=useMemo(()=>data?.customers.filter(item=>item.grants.includes('modra'))??[],[data]);
  const selected=customers.find(item=>item.id===selectedId)??null;
  const metrics=useMemo(()=>({
    active:customers.filter(item=>item.status==='active'||item.status==='processing').length,
    processing:customers.filter(item=>item.status==='processing').length,
    projects:customers.reduce((sum,item)=>sum+item.projects.length,0),
    tools:customers.reduce((sum,item)=>sum+item.totalToolCalls,0)
  }),[customers]);

  const login=async(event:FormEvent)=>{
    event.preventDefault();setLoading(true);setError('');
    try{await api.login(adminToken);setAdminToken('');await load(true);}
    catch(cause){setAuthorized(false);setError((cause as Error).message);}
    finally{setLoading(false);}
  };

  return <div className="monitor-page">
    <header className="keys-topbar">
      <a className="keys-brand" href="/"><span className="brand-symbol"><KeyRound size={18}/></span><span>MCP 管理</span></a>
      <nav className="monitor-nav">
        <a className="active" href="/admin/monitor">运行监控</a>
        <a href="/admin/keys">API Keys</a>
        <a className="keys-back" href="/">返回工作台</a>
      </nav>
    </header>
    <main className="monitor-main">
      <div className="monitor-heading">
        <h1>运行监控</h1>
        {authorized&&<button className="monitor-refresh" onClick={()=>void load()} disabled={loading}>
          <RefreshCw size={15}/>刷新
        </button>}
      </div>
      {!authorized?<form className="keys-login" onSubmit={login}>
        <h2>管理密钥</h2>
        <label htmlFor="monitor-admin-token">管理密钥</label>
        <input id="monitor-admin-token" type="password" autoComplete="current-password"
          value={adminToken} onChange={event=>setAdminToken(event.target.value)}
          placeholder="输入 MODRA_ADMIN_TOKEN" required/>
        {error&&<p className="keys-error" role="alert">{error}</p>}
        <button className="keys-primary" type="submit" disabled={loading||!adminToken.trim()}>
          {loading?'验证中':'进入监控'}
        </button>
      </form>:<>
        {data&&<section className="runtime-directory" aria-label="MCP 服务">
          {data.runtimes.map(runtime=><RuntimeRow key={runtime.product} runtime={runtime}/>)}
        </section>}
        <section className="monitor-metrics" aria-label="Modra 平台请求">
          <div><span>Modra 接入平台</span><strong>{customers.length}</strong></div>
          <div><span>Modra 近期活跃</span><strong>{metrics.active}</strong></div>
          <div><span>正在处理</span><strong>{metrics.processing}</strong></div>
          <div><span>模型项目</span><strong>{metrics.projects}</strong></div>
          <div><span>MCP 工具调用</span><strong>{metrics.tools}</strong></div>
        </section>
        {error&&<p className="keys-error" role="alert">{error}</p>}
        <div className="monitor-layout">
          <aside className="monitor-clients">
            <div className="monitor-section-heading"><h2>Modra 平台</h2><span>{customers.length}</span></div>
            {loading&&!data?<div className="monitor-empty">加载中</div>:
            customers.length===0?<div className="monitor-empty">暂无已授权 Modra 的平台</div>:
            customers.map(customer=><CustomerRow key={customer.id} customer={customer}
              selected={customer.id===selectedId} onClick={()=>setSelectedId(customer.id)}/>)}
          </aside>
          <section className="monitor-detail">
            {!selected?<div className="monitor-empty">选择一个平台查看运行情况</div>:<>
              <div className="monitor-customer-heading">
                <div><h2>{selected.name}</h2><code>{selected.keyHint}</code></div>
                <span className={`monitor-status ${selected.status}`}>{statusLabel[selected.status]}</span>
              </div>
              <div className="monitor-stats">
                <div><span>最近请求</span><strong>{relativeTime(selected.lastSeenAt)}</strong></div>
                <div><span>请求总数</span><strong>{selected.totalRequests}</strong></div>
                <div><span>失败请求</span><strong>{selected.failedRequests}</strong></div>
                <div><span>平均请求耗时</span><strong>{selected.averageRequestMs===null?'—':`${selected.averageRequestMs} ms`}</strong></div>
                <div><span>MCP 工具调用</span><strong>{selected.totalToolCalls}</strong></div>
                <div><span>工具失败</span><strong>{selected.failedToolCalls}</strong></div>
                <div><span>平均工具耗时</span><strong>{selected.averageToolMs===null?'—':`${selected.averageToolMs} ms`}</strong></div>
                <div><span>实时连接</span><strong>{selected.activeConnections.length}</strong></div>
              </div>
              <section className="monitor-section">
                <div className="monitor-section-heading"><h3>当前活动</h3>
                  <span>{selected.activeRequests.length+selected.activeConnections.length}</span></div>
                {selected.activeRequests.length===0&&selected.activeConnections.length===0?
                  <div className="monitor-empty compact">当前没有执行中的请求</div>:
                  <div className="monitor-activity-list">
                    {selected.activeRequests.map(item=><div className="monitor-activity" key={item.id}>
                      <Wrench size={15}/><strong>{item.label}</strong>
                      {item.projectId&&<code>{selected.projects.find(p=>p.id===item.projectId)?.name??item.projectId.slice(0,8)}</code>}
                      <time>{duration(item.startedAt)}</time>
                    </div>)}
                    {selected.activeConnections.map(item=><div className="monitor-activity" key={item.id}>
                      <Activity size={15}/><strong>{item.label}</strong>
                      {item.projectId&&<code>{selected.projects.find(p=>p.id===item.projectId)?.name??item.projectId.slice(0,8)}</code>}
                      <time>{duration(item.startedAt)}</time>
                    </div>)}
                  </div>}
              </section>
              <section className="monitor-section monitor-project-section">
                <div className="monitor-section-heading"><h3>模型项目</h3><span>{selected.projects.length}</span></div>
                {selected.projectError?<p className="keys-error">{selected.projectError}</p>:
                selected.projects.length===0?<div className="monitor-empty compact">该平台还没有模型项目</div>:
                <div className="monitor-project-list">
                  {selected.projects.map(project=><article className="monitor-project" key={project.id}>
                    <div className="monitor-project-icon"><Box size={18}/></div>
                    <div className="monitor-project-info">
                      <strong>{project.name}</strong>
                      <span>v{project.revision} · {project.objectCount} 个已保存对象 · 更新于 {relativeTime(project.updatedAt)}</span>
                      {project.activeRequests.map(item=><small key={item.id}>{item.label} · {duration(item.startedAt)}</small>)}
                    </div>
                    <span className={`monitor-project-status ${project.status}`}>{projectStatusLabel[project.status]}</span>
                    <button className="monitor-preview-button" onClick={()=>setPreview({customerId:selected.id,project})}>
                      <Eye size={15}/>预览
                    </button>
                  </article>)}
                </div>}
              </section>
            </>}
          </section>
        </div>
        <div className="monitor-footnote"><Clock3 size={13}/>统计自服务进程启动后，5 秒自动刷新；MCP 为无状态请求，活跃状态不代表持久 TCP 连接。未提交预览会在提交或 20 分钟后清除。</div>
      </>}
    </main>
    {preview&&<div className="monitor-modal-backdrop" onMouseDown={event=>{
      if(event.target===event.currentTarget)setPreview(null);
    }}>
      <section className="monitor-preview-modal" role="dialog" aria-modal="true" aria-label="模型预览">
        <div className="monitor-preview-header"><div><h2>{preview.project.name}</h2>
          <span>{preview.project.preview?`未提交预览 · 基于 Revision ${preview.project.preview.baseRevision}`:
            `Revision ${preview.project.revision}`}</span></div>
          <button onClick={()=>setPreview(null)} aria-label="关闭预览"><X size={18}/></button></div>
        <div className="monitor-preview-stage">
          {previewLoading?<div className="monitor-preview-state">正在加载模型…</div>:
          previewError?<div className="monitor-preview-state error">{previewError}</div>:
          mesh?<ModelPreview mesh={mesh} projectId={preview.project.id} revision={preview.project.revision}/>:
          <div className="monitor-preview-state">暂无可预览网格</div>}
        </div>
        <footer><span><Shapes size={14}/>{mesh?`${mesh.triangles.toLocaleString()} 个三角面`:'模型预览'}</span>
          <span>{preview.project.preview?'未提交预览':'已保存模型 · 只读预览'}</span></footer>
      </section>
    </div>}
  </div>;
}

function CustomerRow({customer,selected,onClick}:{customer:MonitorCustomer;selected:boolean;onClick:()=>void}){
  return <button className={`monitor-client-row ${selected?'selected':''}`} onClick={onClick}>
    <span className={`monitor-client-dot ${customer.status}`}/>
    <span className="monitor-client-main"><strong>{customer.name}</strong>
      <small>{customer.projects.length} 个项目 · {relativeTime(customer.lastSeenAt)}</small></span>
    <span className={`monitor-status monitor-status-small ${customer.status}`}>{statusLabel[customer.status]}</span>
  </button>;
}


function RuntimeRow({runtime}:{runtime:RuntimeSummary}){
  const modra=runtime.product==='modra';
  const name=modra?'Modra':runtime.product==='cesium'?'Cesium':'OpenLayers';
  const state={reachable:'可访问',unavailable:'状态获取失败',unconfigured:'未配置'}[runtime.state];
  return <article><h2>{name}</h2><span>{state}</span>
    <div>{modra?'最近 API 请求':'最近授权请求'}：{runtime.lastApiActivityAt?relativeTime(runtime.lastApiActivityAt):'暂无记录'}</div>
    {!modra&&<div>Viewer 已连接：{runtime.viewerConnected??'—'} · 可执行：{runtime.viewerReady??'—'}</div>}
  </article>;
}
