import {useState} from 'react'
import {Button} from '@/components/ui/button'
import {Input} from '@/components/ui/input'
import {Checkbox} from '@/components/ui/checkbox'
import {ConfirmButton,EmptyState,ErrorNotice,Field,IssuedValue,Loading,PageHeader,Panel,RefreshButton,StatusBadge} from '@/components/common'
import {type Request,type ShareLinkRecord,type ShareCreatedResult,type ShareCapability,productNames,formatDate} from '@/lib/api'
import {useAction,useResource} from '@/hooks/use-resource'
const statuses={active:'有效',revoked:'已撤销',expired:'已过期'}
const capabilities:Record<ShareCapability,string>={view:'查看',interact:'交互',download:'下载',embed:'嵌入'}
function localInput(value:string|null){if(!value)return '';const date=new Date(value),pad=(n:number)=>String(n).padStart(2,'0');return date.getFullYear()+'-'+pad(date.getMonth()+1)+'-'+pad(date.getDate())+'T'+pad(date.getHours())+':'+pad(date.getMinutes())}
function ShareRow({record,request,refresh,reveal}:{record:ShareLinkRecord;request:Request;refresh:()=>Promise<void>;reveal:(url:string)=>void}){
  const [title,setTitle]=useState(record.title),[expiry,setExpiry]=useState(localInput(record.expiresAt)),[selected,setSelected]=useState(record.capabilities)
  const action=useAction(),path='/api/admin/shares/'+encodeURIComponent(record.id)
  return <Panel title={<div className="flex items-center gap-2 flex-wrap"><span>{record.title}</span><StatusBadge active={record.status==='active'}>{statuses[record.status]}</StatusBadge></div>} actions={<span className="text-xs text-muted-foreground">{productNames[record.product]} · 修订 {record.revision}</span>}>
    <div className="flex flex-wrap gap-x-5 gap-y-1 text-xs text-muted-foreground mb-4"><span>浏览 {record.viewCount}</span><span>创建 {formatDate(record.createdAt)}</span><span>过期 {formatDate(record.expiresAt)}</span><span>最近访问 {formatDate(record.lastViewedAt)}</span><span className="break-all">Work {record.workId} · Space {record.spaceId}</span></div>
    <form className="grid gap-3" onSubmit={e=>{e.preventDefault();void action.run(async()=>{await request(path,'PATCH',{title,capabilities:selected,expiresAt:expiry?new Date(expiry).toISOString():null});await refresh()})}}>
      <div className="grid gap-3 md:grid-cols-2"><Field label="标题">{id=><Input id={id} required maxLength={120} value={title} onChange={e=>setTitle(e.target.value)}/>}</Field><Field label="过期时间（留空为永久）">{id=><Input id={id} type="datetime-local" value={expiry} onChange={e=>setExpiry(e.target.value)}/>}</Field></div>
      <fieldset className="flex gap-3 flex-wrap"><legend className="mb-2 font-medium">分享能力</legend>{(Object.entries(capabilities) as [ShareCapability,string][]).map(([c,label])=><label key={c} className="flex gap-2 items-center"><Checkbox checked={selected.includes(c)} onCheckedChange={checked=>setSelected(v=>checked===true?[...v,c]:v.filter(x=>x!==c))}/>{label}</label>)}</fieldset>
      <div className="flex flex-wrap gap-2"><Button type="submit" size="sm" disabled={action.busy}>保存</Button>{record.status==='revoked'?<Button type="button" size="sm" variant="outline" disabled={action.busy} onClick={()=>void action.run(async()=>{await request(path+'/restore','POST');await refresh()})}>恢复</Button>:<><ConfirmButton label="撤销" destructive description="撤销后公开访问立即失效。" disabled={action.busy} onConfirm={()=>void action.run(async()=>{await request(path+'/revoke','POST');await refresh()})}/><ConfirmButton label="轮换链接" description="轮换后旧链接立即失效，新链接仅显示一次。" disabled={action.busy} onConfirm={()=>void action.run(async()=>{const result=await request<ShareCreatedResult>(path+'/rotate','POST');reveal(result.publicUrl);await refresh()})}/></>}</div>
    </form><ErrorNotice message={action.error}/>
  </Panel>
}
export function SharesPage({request}:{request:Request}){
  const resource=useResource<ShareLinkRecord[]>(request,'/api/admin/shares'),[issued,setIssued]=useState('')
  return <div id="shares" className="space-y-4"><PageHeader title="分享链接" actions={<RefreshButton loading={resource.loading} onClick={()=>void resource.refresh()}/>}/><ErrorNotice message={resource.error}/>{issued&&<div id="share-issued"><IssuedValue key={issued} label="新公开链接（仅显示一次）" inputId="share-link" dismissId="share-dismiss" value={issued} onDismiss={()=>setIssued('')}/></div>}{resource.loading&&!resource.data?<Loading/>:<div id="share-records" className="grid gap-4">{resource.data?.length?resource.data.map(r=><ShareRow key={r.id+':'+r.updatedAt} record={r} request={request} refresh={resource.refresh} reveal={setIssued}/>):<Panel><EmptyState>暂无分享链接</EmptyState></Panel>}</div>}</div>
}
