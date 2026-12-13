import {useCallback,useEffect,useMemo,useRef,useState} from 'react'
import {Button} from '@/components/ui/button'
import {PageHeader,Panel,ErrorNotice,EmptyState,ConfirmButton,StatusBadge,Loading} from '@/components/common'
import {CopyField,Facts} from '@/components/data-controls'
import {formatDate,errorMessage,type Request} from '@/lib/api'
import type {LeaveGuard} from '@/hooks/use-leave-guard'
import {pluginSession} from './state.js'
import {sameRegistration} from './api.js'
import {PluginConfig} from './config'
import {CallGrants,PluginKeys} from './credentials'
import {Registration,PackageImport,LicensePanel,Marketplace,PluginList,nameOf,observedLabel,type Refresh} from './registry'
import {Resources,RetainedResources,type AfterWrite} from './resources'
import {RuntimeMonitor,RuntimeHistory,Traces} from './monitoring'
import {Releases} from './releases'
import {useDetailAction} from './hooks'
import type {Controller,Detail,PluginRegistration} from './types'
function safeApplicationUrl(value:string,adminOrigin:string){
 if(typeof value!=='string'||!/^https?:\/\/[^/@?#]+(?:\/|$)/i.test(value)||/[\\\s?#\u0000-\u001f\u007f]/.test(value))throw Error('应用地址无效')
 const url=new URL(value);if(!['https:','http:'].includes(url.protocol)||url.origin===adminOrigin||url.username||url.password)throw Error('应用必须使用独立 HTTP(S) 来源')
 return url.href
}
// The sandboxed preview host is also used by the SDK development studio.
// Keep its security/message protocol a single implementation.
function AppPreview({state,detail}:{state:Controller;detail:Detail}){
 const root=useRef<HTMLDivElement>(null),[error,setError]=useState('')
 useEffect(()=>{
  let alive=true,dispose:(()=>void)|undefined
  const mount=root.current!
  const path='/assets/plugin-apps.js'
  void import(/* @vite-ignore */path).then(mod=>{
   if(!alive||!state.active(detail))return
   dispose=mod.mountAppPreview(mount,{active:()=>alive&&state.active(detail),request:detail.api.preview})
  }).catch(e=>{if(alive)setError(errorMessage(e))})
  const stop=()=>{alive=false;dispose?.();mount.replaceChildren()}
  detail.controller.signal.addEventListener('abort',stop,{once:true})
  return()=>{detail.controller.signal.removeEventListener('abort',stop);stop()}
 },[state,detail])
 return <><ErrorNotice message={error}/><div className="shared-app-preview" ref={root}/></>
}
function Lifecycle({state,detail,afterWrite,busy}:{state:Controller;detail:Detail;afterWrite:AfterWrite;busy:boolean}){
 const action=useDetailAction(state,detail)
 const record=detail.record,m=record.manifest,enabled=record.desiredState==='enabled'
 const operate=(fn:()=>Promise<unknown>)=>void action.run(async()=>{await fn();if(state.active(detail))await afterWrite(detail)})
 return <Panel title="运行状态"><div className="grid gap-3">
 <Facts items={[
 ['期望状态',enabled?'启用':'停用'],['运行状态',<StatusBadge active={record.observedState==='ready'}>{observedLabel(record.observedState)}</StatusBadge>],
 ...(m.runtime.kind==='container'?[['网络', (m.permissions?.network==='private'?'私有隔离':'允许出站')+' · 根文件系统只读']] as [string,string][]:[]),
 ...(record.checkedAt?[['最近检查',formatDate(record.checkedAt)]] as [string,string][]:[])
 ]}/><ErrorNotice message={record.lastError}/>
 <div className="flex flex-wrap gap-2 plugin-actions"><Button size="sm" disabled={busy} onClick={()=>operate(()=>detail.api.changeState(enabled?'disabled':'enabled'))}>{enabled?'停用':'启用'}</Button>
 {m.runtime.kind==='container'&&<Button size="sm" variant="outline" disabled={!enabled||busy} onClick={()=>operate(detail.api.restart)}>重启</Button>}
 <ConfirmButton label="注销" description={'注销插件 '+nameOf(record)+'？业务数据将保留。'} destructive disabled={busy||enabled||['ready','starting','stopping'].includes(record.observedState)} onConfirm={()=>operate(detail.api.unregister)}/></div>
 <ErrorNotice message={action.error}/></div></Panel>
}
function Application({state,detail}:{state:Controller;detail:Detail}){
 const action=useDetailAction(state,detail),[href,setHref]=useState('')
 function open(){
  if(state.dirty()){void action.run(async()=>{});return}
  const tab=window.open('about:blank','_blank');if(tab)tab.opener=null
  void action.run(async()=>{try{const {url}=await detail.api.application();if(!state.active(detail)){tab?.close();return}const target=safeApplicationUrl(url,location.origin);if(tab)tab.location.replace(target);else setHref(target)}catch(e){tab?.close();throw e}})
 }
 return <><Button size="sm" variant="outline" disabled={action.busy} onClick={open}>打开应用（新标签页）</Button>{href&&<a href={href} target="_blank" rel="noopener noreferrer" className="underline">打开应用</a>}<ErrorNotice message={action.error}/></>
}
function PluginDetail({state,detail,refresh,afterWrite,notice}:{state:Controller;detail:Detail;refresh:Refresh;afterWrite:AfterWrite;notice:string}){
 const [stale,setStale]=useState(!!detail.stale),[busy,setBusy]=useState(false)
 const record=detail.record,m=record.manifest
 useEffect(()=>{detail.showConflict=()=>setStale(true);detail.busy=setBusy;return()=>{detail.showConflict=undefined;detail.busy=undefined}},[detail])
 return <article id="plugin-details" data-part="detail" className="min-w-0 grid gap-3 content-start">
 <div className="flex flex-wrap justify-between items-start gap-2"><div className="min-w-0"><h2 className="font-semibold text-lg break-all">{nameOf(record)}</h2><div className="text-xs text-muted-foreground break-all">{m.id} · {m.version} · {m.runtime.kind==='container'&&m.runtime.engine?m.runtime.engine.toUpperCase()+' · ':''}{m.capabilities.map(c=>c==='app'?'应用':'MCP').join(' / ')}</div></div></div>
 {stale&&<div className="plugin-conflict flex flex-wrap items-center gap-2 rounded border border-destructive/30 p-3" role="alert"><span>插件登记或配置已变更，原修改不会写入。</span><Button size="sm" variant="outline" onClick={()=>{if(state.canLeave())void refresh({force:detail})}}>重新加载</Button></div>}
 <p role="status" className="text-sm text-muted-foreground">{notice}</p>
 <div className="plugin-detail-body grid gap-3 min-w-0" inert={stale} aria-busy={busy}>
 <Lifecycle state={state} detail={detail} afterWrite={afterWrite} busy={busy}/>
 {(m.capabilities.includes('mcp')||m.capabilities.includes('app'))&&<Panel title="连接"><div className="grid gap-3">
 {m.capabilities.includes('mcp')&&<><CopyField label="插件 MCP 地址" value={new URL('/mcp/'+encodeURIComponent(detail.id),location.origin).href}/>{!stale&&<AppPreview state={state} detail={detail}/>}</>}
 {m.capabilities.includes('app')&&!(m.runtime.kind==='container'&&m.runtime.identity==='scoped-v2')&&<div><Application state={state} detail={detail}/></div>}</div></Panel>}
 {m.config?.length?<PluginConfig state={state} detail={detail} afterWrite={afterWrite}/>:null}
 {!!m.permissions?.calls?.length&&<CallGrants state={state} detail={detail}/>}
 {m.runtime.kind==='container'&&<RuntimeMonitor state={state} detail={detail}/>}
 <RuntimeHistory state={state} detail={detail}/><Traces state={state} detail={detail}/>
 {(m.resources?.services?.length||m.resources?.storage)&&<Resources state={state} detail={detail} afterWrite={afterWrite}/>}
 <Releases state={state} detail={detail} afterWrite={afterWrite} refresh={refresh}/>
 <Panel><details><summary className="cursor-pointer font-semibold">Manifest</summary><pre className="mt-2 max-h-96 overflow-auto whitespace-pre-wrap break-all text-xs">{JSON.stringify(m,null,2)}</pre></details></Panel>
 </div></article>
}
export function PluginsPage({request,guard}:{request:Request;guard:LeaveGuard}){
 const state=useMemo(()=>pluginSession(request),[request])
 const [records,setRecords]=useState<PluginRegistration[]>([]),[view,setView]=useState<{detail:Detail;generation:number}>(),[notice,setNotice]=useState(''),[error,setError]=useState(''),[loading,setLoading]=useState(true),[licenseRevision,setLicenseRevision]=useState(0)
 const generation=useRef(0)
 const select=useCallback((record:PluginRegistration)=>{const detail=state.select(record);setView({detail,generation:++generation.current});setNotice('')},[state])
 const refresh:Refresh=useCallback(async(options={})=>{
  if(!state.active())return
  const previous=state.detail,read=state.read('plugins')
  setLoading(true);setError('')
  try{
   const list=await state.api.list(read.signal);if(!read.active())return
   const selected=state.detail
   const requested=previous===selected&&options.selectId&&!state.dirty()?options.selectId:selected?.id
   const found=list.find(r=>r.manifest.id===requested)
   const record=found??(!selected?list[0]:undefined)
   state.records=list;setRecords(list)
   if(!selected&&record)select(record)
   else if(selected){
    const force=options.force===selected
    const targetChanged=selected.record.manifest.permissions?.calls?.some(id=>{const before=selected.grantTargets.get(id),after=list.find(r=>r.manifest.id===id);return (before||after)&&!sameRegistration(before,after)})
    if(!force&&selected.stale){/* Explicit reload is required. */}
    else if(!force&&!targetChanged&&sameRegistration(selected.record,record)&&record&&selected.record.manifest.version===record.manifest.version){
     selected.record=record;setView(v=>v?{...v}:v);if(options.selectId===record.manifest.id)selected.refreshReleases?.()
    }else if(!force&&state.dirty())state.conflict(selected)
    else if(record)select(record)
    else{state.clear();setView(undefined)}
   }
   if(options.notice&&selected===previous&&state.detail)setNotice(options.notice)
  }catch(e){if(read.active()){setError(errorMessage(e));if(options.force&&options.force===state.detail)state.conflict(options.force)}}
  finally{if(read.active())setLoading(false);read.finish()}
 },[state,select])
 const afterWrite:AfterWrite=useCallback(async(detail,notice)=>{if(state.active(detail))await refresh({force:detail,notice})},[refresh,state])
 useEffect(()=>{const handle={canLeave:state.canLeave,isDirty:state.dirty};guard.current=handle;void refresh();return()=>{state.close();if(guard.current===handle)guard.current=null}},[state,guard,refresh])
 return <section id="plugins" className="grid gap-4 min-w-0">
 <PageHeader title="插件管理" actions={<><Button variant="outline" size="sm" data-part="refresh" disabled={loading} onClick={()=>{void refresh();setLicenseRevision(v=>v+1)}}>刷新</Button><Registration state={state} refresh={refresh}/></>}/>
 <ErrorNotice message={error}/>
 <div className="grid gap-3 xl:grid-cols-2"><LicensePanel state={state} refresh={refresh} revision={licenseRevision}/><Panel title="安装插件"><PackageImport state={state} refresh={refresh}/></Panel></div>
 <Marketplace state={state} refresh={refresh}/><RetainedResources state={state}/>
 <Panel><CopyField label="聚合 MCP 地址" value={new URL('/mcp',location.origin).href}/></Panel>
 <div className="plugin-layout grid gap-3 min-w-0 xl:grid-cols-[minmax(14rem,1fr)_minmax(0,2fr)]"><PluginList records={records} selected={view?.detail.id} onSelect={r=>{if(r.manifest.id!==state.detail?.id&&state.canLeave())select(r)}}/>{view?<PluginDetail key={view.generation} state={state} detail={view.detail} refresh={refresh} afterWrite={afterWrite} notice={notice}/>:loading?<Loading/>:<Panel><EmptyState>请选择插件</EmptyState></Panel>}</div>
 <PluginKeys state={state} records={records} refresh={refresh}/>
 </section>
}
