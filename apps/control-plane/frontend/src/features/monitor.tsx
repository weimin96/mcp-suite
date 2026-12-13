import {EmptyState,ErrorNotice,Loading,PageHeader,Panel,RefreshButton,StatusBadge} from '@/components/common'
import {type Request,type ControlProduct,type RuntimeMonitorOverview,productNames,formatDate} from '@/lib/api'
import {useResource} from '@/hooks/use-resource'
const labels={reachable:'在线',unavailable:'无有效心跳',unconfigured:'未配置'}
export function MonitorPage({request,products}:{request:Request;products:ControlProduct[]}){
  const resource=useResource<RuntimeMonitorOverview>(request,'/api/admin/monitor',10000)
  const records=resource.data?.runtimes.filter(r=>products.includes(r.product))??[]
  return <div id="monitor" className="space-y-4"><PageHeader title="运行监控" actions={<><span id="monitor-sampled-at" className="text-xs text-muted-foreground">{resource.sampledAt?'最后成功采样 '+resource.sampledAt.toLocaleString():''}</span><RefreshButton onClick={()=>void resource.refresh()} loading={resource.loading}/></>}/>
    <div id="monitor-status"><ErrorNotice message={resource.error?(resource.data?'刷新失败，数据陈旧：':'监控数据不可用：')+resource.error:undefined}/></div>
    {resource.loading&&!resource.data?<Loading/>:<div id="runtimes" className="grid gap-4 lg:grid-cols-2">{records.length?records.map(r=><Panel key={r.product} title={productNames[r.product]} actions={<StatusBadge active={!resource.error&&r.state==='reachable'}>{resource.error?'上次观测：':''}{labels[r.state]}</StatusBadge>}><div className="grid grid-cols-2 gap-3 sm:grid-cols-4">{([['MCP 会话',r.mcpSessions],['Viewer',r.viewerConnected],['就绪',r.viewerReady],['在途请求',r.inFlightRequests]] as const).map(([label,value])=><div key={label} className="rounded-md bg-muted p-3"><div className="text-xs text-muted-foreground">{label}</div><div className="mt-1 text-xl font-semibold tabular-nums">{value??'—'}</div></div>)}</div><div className="mt-3 text-xs text-muted-foreground">最近心跳：{formatDate(r.lastHeartbeatAt)}</div>{r.instances.map(i=><div key={i.instanceId} className="mt-2 border-t pt-2 text-xs font-mono break-all">实例 {i.instanceId}</div>)}</Panel>):<Panel><EmptyState>暂无运行实例</EmptyState></Panel>}</div>}
  </div>
}
