import {useEffect,useState} from 'react'
import {Button} from '@/components/ui/button'
import {Input} from '@/components/ui/input'
import {Panel,Field,ErrorNotice,EmptyState,Loading,RefreshButton,ConfirmButton} from '@/components/common'
import {useAction} from '@/hooks/use-resource'
import {formatDate} from '@/lib/api'
import {usePluginRead,useDetailAction} from './hooks'
import type {Controller,Detail,ResourceKind,Resource,RetainedResource} from './types'
export type AfterWrite=(detail:Detail,notice?:string)=>Promise<void>
function ResourceRow({state,detail,kind,resource,managed,pool,afterWrite}:{state:Controller;detail:Detail;kind:ResourceKind;resource?:Resource;managed:boolean;pool:boolean;afterWrite:AfterWrite}){
 const [endpoint,setEndpoint]=useState(resource?.endpoint??''),[credential,setCredential]=useState('')
 useEffect(()=>{const clear=()=>setCredential('');detail.controller.signal.addEventListener('abort',clear,{once:true});return()=>detail.controller.signal.removeEventListener('abort',clear)},[detail])
 const action=useDetailAction(state,detail)
 return <div className="grid gap-2 border-t pt-3"><strong>{kind==='postgres'?'PostgreSQL':'Redis'}</strong><div className="text-sm text-muted-foreground">{resource?resource.mode==='pool'?'共享资源池 · 已分配':resource.mode==='managed'?'平台托管 · 已分配':'外部绑定 · 已分配':pool?'未分配 · 启用时从共享池分配':managed?'未分配 · 启用时自动创建':'未分配 · 请绑定外部资源'}</div>
 {resource?.endpoint&&<code className="text-xs break-all">{resource.endpoint}</code>}{resource?.namespace&&<code className="text-xs break-all">{resource.namespace}</code>}
 {resource?.mode==='managed'?<div><ConfirmButton label="轮换凭据" description={'确认轮换 '+kind+' 的凭据？新凭据将在下次启用时生效。'} disabled={action.busy} onConfirm={()=>void action.run(async()=>{const result=await detail.api.rotate(kind);if(state.active(detail))await afterWrite(detail,result.applyOnNextEnable?'凭据已更新，下次启用时生效':'凭据已更新')})}/></div>:resource?.mode!=='pool'&&<form className="grid gap-2" autoComplete="off" onSubmit={e=>{e.preventDefault();void action.run(async()=>{const latest=state.records.find(r=>r.manifest.id===detail.id);if(latest?.desiredState!=='disabled'||!['stopped','not_managed'].includes(latest.observedState))throw Error('请先停用插件并等待停止');await detail.api.bind(kind,{endpoint,credential});if(state.active(detail)){setCredential('');await afterWrite(detail,'资源凭据已更新')}})}}>
 <Field label="资源地址（不含密码）">{id=><Input id={id} value={endpoint} required autoComplete="off" onChange={e=>setEndpoint(e.target.value)} placeholder={kind==='postgres'?'postgresql://plugin@db:5432/database':'redis://plugin@cache:6379/0'}/>}</Field>
 <Field label="独立账户密码">{id=><Input id={id} value={credential} required type="password" autoComplete="new-password" onChange={e=>setCredential(e.target.value)}/>}</Field><Button className="w-fit" type="submit" disabled={action.busy}>{resource?'更新凭据':'绑定外部资源'}</Button></form>}
 <ErrorNotice message={action.error}/></div>
}
export function Resources({state,detail,afterWrite}:{state:Controller;detail:Detail;afterWrite:AfterWrite}){
 const read=usePluginRead(state,'resources',signal=>detail.api.resources(signal),detail)
 return <Panel title="资源" actions={<Button variant="outline" size="sm" disabled={read.loading} onClick={()=>void read.refresh()}>刷新资源</Button>}><ErrorNotice message={read.error}/>{read.data?<div className="grid gap-3">{(detail.record.manifest.resources?.services??[]).map(kind=><ResourceRow key={kind} state={state} detail={detail} kind={kind} resource={read.data![0].find(r=>r.kind===kind)} managed={read.data![1].managedKinds.includes(kind)} pool={read.data![1].poolKinds.includes(kind)} afterWrite={afterWrite}/>)}{detail.record.manifest.resources?.storage&&<div>持久存储 · {detail.record.manifest.resources.storage.mountPath}</div>}</div>:read.loading?<Loading/>:null}</Panel>
}
function ArchiveRow({state,resource,reload}:{state:Controller;resource:RetainedResource;reload:()=>Promise<void>}){
 const action=useAction(),[ref,setRef]=useState(''),[sha,setSha]=useState(''),[size,setSize]=useState('')
 return <div className="grid gap-2 border-t pt-3"><strong className="break-all">{resource.pluginId} · {resource.kind}</strong><div className="text-xs text-muted-foreground break-all">资源编号 {resource.resourceId} · {resource.mode}</div>
 {resource.archiveRef?<><div>归档 {resource.archiveRef}</div><code className="text-xs break-all">{resource.archiveSha256}</code><div>{resource.archiveVerifiedAt?'最近摘要校验 '+formatDate(resource.archiveVerifiedAt):'尚未校验实际归档文件'}</div><Button size="sm" className="w-fit" variant="outline" disabled={action.busy} onClick={()=>void action.run(async()=>{const result=await state.api.verifyArchive(resource.resourceId);if(state.active()){if(result.verified!==true)throw Error('归档校验未完成');await reload()}})}>校验归档</Button></>:<form className="grid gap-2" onSubmit={e=>{e.preventDefault();void action.run(async()=>{await state.api.archive(resource.resourceId,{owner:resource.owner,archiveRef:ref.trim(),sha256:sha.trim(),bytes:Number(size)});if(state.active())await reload()})}}><Input aria-label="归档编号" placeholder="归档文件名" required maxLength={128} value={ref} onChange={e=>setRef(e.target.value)}/><Input aria-label="归档摘要" placeholder="SHA-256" required maxLength={64} value={sha} onChange={e=>setSha(e.target.value)}/><Input aria-label="归档大小" placeholder="文件字节数" type="number" min="1" step="1" required value={size} onChange={e=>setSize(e.target.value)}/><Button type="submit" className="w-fit" disabled={action.busy}>登记归档凭证</Button></form>}
 <ErrorNotice message={action.error}/></div>
}
function RetainedList({state}:{state:Controller}){
 const [cursor,setCursor]=useState('')
 const read=usePluginRead(state,'retained:'+cursor,signal=>state.api.retained(cursor,signal))
 return <div className="grid gap-3 mt-3"><div className="flex gap-2"><RefreshButton loading={read.loading} onClick={()=>void read.refresh()}/>{read.data?.nextCursor&&<Button variant="outline" size="sm" disabled={read.loading} onClick={()=>setCursor(read.data!.nextCursor!)}>下一页</Button>}{cursor&&<Button variant="outline" size="sm" onClick={()=>setCursor('')}>返回首页</Button>}</div><ErrorNotice message={read.error}/><div data-part="retained-list" className="grid gap-3">{read.loading&&!read.data?<Loading/>:read.data?.resources.length?read.data.resources.map(r=><ArchiveRow key={r.resourceId} state={state} resource={r} reload={read.refresh}/>):<EmptyState>暂无保留资源</EmptyState>}</div><div className="text-xs text-muted-foreground">归档凭证及摘要校验不释放原有资源。</div></div>
}
export function RetainedResources({state}:{state:Controller}){const [open,setOpen]=useState(false);return <Panel><details data-part="retained-panel" onToggle={e=>setOpen(e.currentTarget.open)}><summary className="cursor-pointer font-semibold">保留资源与归档</summary>{open&&<RetainedList state={state}/>}</details></Panel>}
