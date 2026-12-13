import {useEffect,useState} from 'react'
import {Button} from '@/components/ui/button'
import {Input} from '@/components/ui/input'
import {Panel,ErrorNotice,EmptyState,Loading,StatusBadge} from '@/components/common'
import {Facts} from '@/components/data-controls'
import {formatDate} from '@/lib/api'
import {usePluginRead,useDetailAction} from './hooks'
import type {Controller,Detail,PluginAPI,HistoryEvent,Trace,TraceHealth} from './types'
const lookup=(labels:Record<string,string>,key:string)=>labels[key]??key
const historyLabels={registered:'登记',intent_changed:'运行意图变更',unregistered:'注销',runtime_starting:'开始协调',runtime_ready:'就绪',runtime_error:'运行异常',runtime_stopping:'停止中',runtime_stopped:'已停止',call_granted:'签发调用授权',call_revoked:'撤销调用授权',release_imported:'导入版本',resource_bound:'绑定资源',resource_updated:'更新资源',resource_archive_receipt:'登记归档凭证',resource_archive_verified:'校验归档摘要',key_granted:'API Key 授权',key_revoked:'API Key 撤销'}
function HistoryContent({state,detail}:{state:Controller;detail:Detail}){
 const [events,setEvents]=useState<HistoryEvent[]>([]),[more,setMore]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState('')
 async function load(reset=false){
  const read=state.read('history',detail);setBusy(true);setError('')
  try{const result=await detail.api.history(reset?undefined:events.at(-1)?.seq,read.signal);if(read.active()){setEvents(v=>reset?result.events:[...v,...result.events]);setMore(result.events.length===30)}}
  catch(e){if(read.active())setError(e instanceof Error?e.message:'加载失败')}
  finally{if(read.active())setBusy(false);read.finish()}
 }
 useEffect(()=>{void load(true);return()=>state.cancelRead('history',detail)},[detail,state])
 return <div className="grid gap-2 mt-3"><div><Button size="sm" variant="outline" disabled={busy} onClick={()=>void load(true)}>刷新</Button></div><ErrorNotice message={error}/>{events.length?events.map(e=><div key={e.seq} className="grid gap-1 border-b pb-2"><span>{lookup(historyLabels,e.event)}</span><span className="text-xs text-muted-foreground break-all">{formatDate(e.occurredAt)} {e.detail}</span></div>):busy?<Loading/>:<EmptyState>暂无历史记录</EmptyState>}{more&&<Button size="sm" variant="outline" disabled={busy} onClick={()=>void load()}>加载更多</Button>}</div>
}
export function RuntimeHistory({state,detail}:{state:Controller;detail:Detail}){
 const [open,setOpen]=useState(false)
 return <Panel><details className="plugin-runtime-history" onToggle={e=>setOpen(e.currentTarget.open)}><summary className="cursor-pointer font-semibold">运行历史</summary>{open&&<HistoryContent state={state} detail={detail}/>}</details></Panel>
}
export function RuntimeMonitor({state,detail}:{state:Controller;detail:Detail}){
 const [metrics,setMetrics]=useState<Awaited<ReturnType<PluginAPI['metrics']>>>(),[volumes,setVolumes]=useState<Awaited<ReturnType<PluginAPI['volumes']>>>(),[logs,setLogs]=useState<Awaited<ReturnType<PluginAPI['logs']>>>()
 const action=useDetailAction(state,detail)
 const kindName={application:'应用',postgres:'PostgreSQL',redis:'Redis'}
 return <Panel title="运行监控"><div className="plugin-monitor grid gap-3">
 <Button className="w-fit" size="sm" variant="outline" disabled={action.busy} onClick={()=>void action.run(async()=>{const result=await detail.api.metrics();if(state.active(detail))setMetrics(result)})}>采样</Button>
 {metrics&&<><div className="text-xs text-muted-foreground">采样时间：{formatDate(metrics.sampledAt)}</div>{metrics.containers.map(item=><div className="grid gap-2 border-t pt-2" key={item.kind}><strong>{lookup(kindName,item.kind)}</strong><Facts items={item.state==='running'?[['CPU',item.cpu??'不可用'],['内存',item.memory??'不可用'],['内存占比',item.memoryPercent??'不可用'],['网络 I/O',item.network??'不可用'],['磁盘 I/O',item.blockIO??'不可用'],['进程数',item.pids??'不可用']]:[['状态',item.state==='stopped'?'已停止':'未创建']]}/></div>)}</>}
 <Button className="w-fit" size="sm" variant="outline" disabled={action.busy} onClick={()=>void action.run(async()=>{const result=await detail.api.volumes();if(state.active(detail))setVolumes(result)})}>查看数据卷</Button>
 {volumes&&<div className="grid gap-1 text-xs break-all">{volumes.volumes.length?<><div>采样时间：{formatDate(volumes.sampledAt)}</div>{volumes.volumes.map(v=><div key={v.name}>{lookup(kindName,v.kind)} · {v.name} · {v.size??'容量未知'}</div>)}</>:<div>暂无数据卷</div>}</div>}
 <Button className="w-fit" size="sm" variant="outline" disabled={action.busy} onClick={()=>void action.run(async()=>{const result=await detail.api.logs();if(state.active(detail))setLogs(result)})}>查看最近 100 行日志</Button>
 {logs&&(logs.available&&logs.text?<pre className="max-h-80 overflow-auto whitespace-pre-wrap break-all rounded bg-muted p-3 text-xs">{logs.text}</pre>:<div>{logs.available?'暂无日志':logs.reason}</div>)}<ErrorNotice message={action.error}/>
 </div></Panel>
}
const stages={identity:'身份验证',authorization:'权限检查',discovery:'工具发现',routing:'路由',upstream:'插件响应',artifact:'成果处理',response:'返回结果'}
const outcomes={ok:'成功',rejected:'已拒绝',upstream_error:'上游失败',tool_error:'工具执行失败',partial:'部分完成',unverified:'结果未判定',cancelled:'已取消',failed:'失败'}
const routes={aggregate:'聚合',direct:'直连',artifact:'成果',preview:'预览',workspace:'项目协作'}
const elapsed=(v:number)=>Number.isFinite(v)?Number(v.toFixed(2))+' ms':'未记录'
function TraceRow({trace}:{trace:Trace}){
 return <details className="plugin-trace rounded-md border p-2"><summary className="cursor-pointer"><span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1"><StatusBadge active={trace.status==='ok'}>{lookup(outcomes,trace.status)}</StatusBadge><span>{trace.method}</span><span>{elapsed(trace.durationMs)}</span><time className="text-xs text-muted-foreground">{formatDate(trace.startedAt)}</time></span></summary><div className="grid gap-2 mt-2"><div>{lookup(routes,trace.route)}{trace.httpStatus?' · HTTP '+trace.httpStatus:''}</div><code className="break-all text-xs">{trace.traceId}</code><Facts className="trace-timing" items={trace.stages.map(s=>[lookup(stages,s.stage),elapsed(s.durationMs)+(s.count>1?' · '+s.count+' 次':'')+(s.failures?' · '+s.failures+' 次失败':'')])}/>
 {trace.plugins.map(p=><div key={p.pluginId} className="trace-upstream grid gap-1 border-t pt-2 break-all"><strong>{p.pluginId} · {p.version}</strong><span>代际 {p.revision} · 上游请求 {p.upstreamCalls} 次 · {elapsed(p.upstreamMs)}{p.failures?' · '+p.failures+' 次失败':''}</span>{p.toolDispatches>0&&<><span>派发工具 {p.toolDispatches} 次</span>{p.toolFingerprints.map(id=><code key={id}>工具指纹 {id.slice(0,12)}</code>)}</>}</div>)}</div></details>
}
function Health({value:m}:{value:TraceHealth}){
 const labels={sqlite:'本机 SQLite',memory:'仅内存',invalid:'存储配置无效，仅内存',unavailable:'存储不可用，仅内存'}
 const values=[lookup(labels,m.storage.mode),'保留 '+m.retentionMs/60000+' 分钟，最多 '+m.capacity+' 条']
 if(m.restored)values.push('启动恢复 '+m.restored+' 条')
 if(m.skipped)values.push('跳过异常记录 '+m.skipped+' 条')
 if(m.storage.degraded)values.push('追踪存储异常')
 if(m.storage.dropped)values.push('未持久化 '+m.storage.dropped+' 条')
 if(m.exporter.mode!=='off'){values.push(m.exporter.mode==='invalid'?'OTLP 配置无效':m.exporter.degraded?'本机 OTLP 异常':'本机 OTLP');if(m.exporter.dropped)values.push('未导出 '+m.exporter.dropped+' 条')}
 return <p className={m.storage.degraded||m.storage.dropped||m.exporter.degraded||m.exporter.dropped||m.skipped?'text-destructive':'text-muted-foreground'}>{values.join(' · ')}</p>
}
function TraceContent({state,detail}:{state:Controller;detail:Detail}){
 const [query,setQuery]=useState('')
 const read=usePluginRead(state,'traces',signal=>Promise.all([detail.api.traces(query.trim(),signal),detail.api.traceStatus(signal)]),detail)
 return <div className="grid gap-3 mt-3">{read.data&&<Health value={read.data[1]}/>}<form className="flex gap-2" onSubmit={e=>{e.preventDefault();void read.refresh()}}><Input type="search" aria-label="追踪 ID" placeholder="追踪 ID" maxLength={128} value={query} onChange={e=>setQuery(e.target.value)}/><Button type="submit">查询</Button></form><ErrorNotice message={read.error?(read.data?'刷新失败，保留上次结果：':'查询失败：')+read.error:undefined}/>{read.data?.[0].length?read.data[0].map(t=><TraceRow key={t.traceId} trace={t}/>):read.loading?<Loading/>:<EmptyState>暂无匹配的调用记录</EmptyState>}</div>
}
export function Traces({state,detail}:{state:Controller;detail:Detail}){
 const [open,setOpen]=useState(false)
 return <Panel><details className="plugin-traces" onToggle={e=>setOpen(e.currentTarget.open)}><summary className="cursor-pointer font-semibold">调用追踪</summary>{open&&<TraceContent state={state} detail={detail}/>}</details></Panel>
}
