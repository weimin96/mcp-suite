import {useEffect,useMemo,useRef,useState} from 'react'
import {Button} from '@/components/ui/button'
import {Input} from '@/components/ui/input'
import {Dialog,DialogContent,DialogHeader,DialogTitle,DialogDescription} from '@/components/ui/dialog'
import {Textarea} from '@/components/ui/textarea'
import {Panel,EmptyState,ErrorNotice,Loading,RefreshButton,StatusBadge,SelectControl,Field} from '@/components/common'
import {FileUpload,Pagination} from '@/components/data-controls'
import {useAction} from '@/hooks/use-resource'
import {formatDate} from '@/lib/api'
import type {Controller,PluginRegistration,CatalogEntry} from './types'
import {usePluginRead} from './hooks'
import {cn} from '@/lib/utils'
export const nameOf=(r:PluginRegistration)=>r.manifest.name||r.manifest.id
export const observedLabel=(value:string)=>({not_managed:'未托管',ready:'运行中',starting:'启动中',stopping:'停用中',stopped:'已停止',error:'错误'} as Record<string,string>)[value]??value
export const packageAccept='.mcpoffline,.mcpplug,.json,application/json,application/vnd.mcp-suite.plugin+gzip,application/vnd.mcp-suite.offline'
export type Refresh=(options?:{selectId?:string;force?:import('./types').Detail;notice?:string})=>Promise<void>
export function useRegistryWindow(records:PluginRegistration[],size=25){
 const [search,setSearch]=useState(''),[rawPage,setPage]=useState(0)
 const filtered=useMemo(()=>records.filter(r=>[nameOf(r),r.manifest.id].some(s=>s.toLowerCase().includes(search.trim().toLowerCase()))),[records,search])
 const pages=Math.max(1,Math.ceil(filtered.length/size)),page=Math.min(rawPage,pages-1)
 useEffect(()=>{if(page!==rawPage)setPage(page)},[page,rawPage])
 return {search,setSearch:(value:string)=>{setSearch(value);setPage(0)},page,pages,setPage,count:filtered.length,rows:filtered.slice(page*size,(page+1)*size)}
}
export function PluginList({records,selected,onSelect}:{records:PluginRegistration[];selected?:string;onSelect:(record:PluginRegistration)=>void}){
 const w=useRegistryWindow(records)
 return <Panel title="已登记插件" className="self-start"><div className="grid gap-3"><Input type="search" aria-label="搜索插件列表" placeholder="搜索名称或插件 ID" value={w.search} onChange={e=>w.setSearch(e.target.value)}/><ul className="plugin-list grid gap-1" aria-label="插件列表" data-part="list">{w.rows.map(r=><li key={r.manifest.id}><Button aria-label={nameOf(r)} aria-controls="plugin-details" aria-pressed={selected===r.manifest.id} variant="ghost" className={cn('w-full h-auto min-h-10 justify-between gap-2 whitespace-normal text-left px-2',selected===r.manifest.id&&'bg-accent')} onClick={()=>onSelect(r)}><span className="min-w-0 break-all"><span className="block font-medium">{nameOf(r)}</span>{r.manifest.name&&r.manifest.name!==r.manifest.id&&<span className="block text-xs text-muted-foreground">{r.manifest.id}</span>}</span><StatusBadge active={r.observedState==='ready'}>{observedLabel(r.observedState)}</StatusBadge></Button></li>)}</ul>{!w.rows.length&&<EmptyState>{w.search?'没有匹配的插件':'暂无插件'}</EmptyState>}{w.pages>1&&<Pagination page={w.page} pages={w.pages} count={w.count} onChange={w.setPage}/>}</div></Panel>
}
export function Registration({state,refresh}:{state:Controller;refresh:Refresh}){
 const [open,setOpen]=useState(false),[manifest,setManifest]=useState(''),[error,setError]=useState('')
 const epoch=useRef(0),action=useAction()
 return <><Button data-part="add" aria-expanded={open} onClick={()=>{epoch.current++;setOpen(v=>!v)}} variant="outline">添加插件</Button>
 <Dialog open={open} onOpenChange={v=>{if(!action.busy){epoch.current++;setOpen(v)}}}><DialogContent className="max-h-[90dvh] overflow-y-auto"><DialogHeader><DialogTitle>注册插件</DialogTitle><DialogDescription className="sr-only">导入插件 Manifest</DialogDescription></DialogHeader><form data-part="add-form" className="grid gap-3" onSubmit={e=>{e.preventDefault();void action.run(async()=>{
 if(new TextEncoder().encode(manifest).length>16*1024)throw Error('Manifest 不能超过 16 KB')
 let value:unknown;try{value=JSON.parse(manifest)}catch{throw Error('请输入有效的 Manifest JSON')}
 if(!value||typeof value!=='object'||Array.isArray(value))throw Error('Manifest 必须是 JSON 对象')
 await state.api.register(value);if(!state.active())return;setOpen(false);setManifest('');await refresh({selectId:'id' in value&&typeof value.id==='string'?value.id:undefined})
 })}}>
 <FileUpload label="导入 JSON 文件" accept=".json,application/json" part="file" disabled={action.busy} onFile={async file=>{const current=++epoch.current;if(!file)return;try{if(file.size>16*1024)throw Error('Manifest 文件不能超过 16 KB');const value=await file.text();if(current===epoch.current&&state.active()){setManifest(value);setError('')}}catch(e){if(current===epoch.current)setError(e instanceof Error?e.message:'读取失败')}}}/>
 <Field label="Manifest JSON">{id=><Textarea id={id} data-part="manifest" rows={8} spellCheck={false} required value={manifest} onChange={e=>{epoch.current++;setManifest(e.target.value)}}/>}</Field>
 <ErrorNotice message={action.error||error}/><div className="flex justify-end gap-2"><Button type="button" variant="outline" disabled={action.busy} onClick={()=>{epoch.current++;setOpen(false)}}>取消</Button><Button type="submit" disabled={action.busy}>注册插件</Button></div></form></DialogContent></Dialog></>
}
export function PackageImport({state,refresh,detail}:{state:Controller;refresh:Refresh;detail?:import('./types').Detail}){
 const [file,setFile]=useState<File>(),[generation,setGeneration]=useState(0),[notice,setNotice]=useState('')
 const action=useAction()
 return <form data-part={detail?undefined:'signed-import'} className="grid gap-3" onSubmit={e=>{e.preventDefault();if(!file)return;void action.run(async()=>{if(detail&&state.dirty())throw Error('请先保存配置或放弃修改');const task=async()=>{const result=await state.api.importPackage(file);if(!state.active(detail))return;setFile(undefined);setGeneration(g=>g+1);setNotice('已导入 '+result.id+' · '+result.version);await refresh({selectId:result.id,force:detail,notice:'已导入 '+result.id+' · '+result.version})};if(detail)await state.transaction(detail,task);else await task()})}}>
 <FileUpload key={generation} label="签名插件包" part={detail?undefined:'signed-file'} accept={packageAccept} disabled={action.busy} required onFile={setFile}/><div><Button type="submit" disabled={action.busy||!file}>{detail?'导入签名包':'安装签名插件'}</Button></div><p role="status">{notice}</p><ErrorNotice message={action.error}/></form>
}
export function LicensePanel({state,refresh,revision}:{state:Controller;refresh:Refresh;revision:number}){
 const read=usePluginRead(state,'license',signal=>state.api.license(signal)),action=useAction()
 const [file,setFile]=useState<File>(),[generation,setGeneration]=useState(0),[notice,setNotice]=useState('')
 useEffect(()=>{if(revision)void read.refresh()},[revision,read.refresh])
 const data=read.data
 return <Panel title="平台许可" actions={<RefreshButton loading={read.loading} onClick={()=>void read.refresh()}/>}>
 <div data-part="license" role="status" className="grid gap-1">{data?<><StatusBadge active={data.mode==='licensed'}>{{development:'开发模式',licensed:'已授权',invalid:'许可无效'}[data.mode]}</StatusBadge>{data.customer&&<div>客户：{data.customer}</div>}{data.installationId&&<div className="break-all">安装 ID：{data.installationId}</div>}{data.expiresAt&&<div>有效期：{formatDate(data.expiresAt)}</div>}{data.reason&&<ErrorNotice message={data.reason}/>}</>:read.loading?<Loading/>:null}</div><ErrorNotice message={read.error}/>
 {data?.renewable&&<form data-part="license-renew" className="mt-3 grid gap-3" onSubmit={e=>{e.preventDefault();if(!file)return;void action.run(async()=>{if(file.size>128*1024)throw Error('许可文件超过大小限制');const payload=JSON.parse(await file.text());if(!state.active())return;await state.api.renew(payload);if(!state.active())return;setFile(undefined);setGeneration(g=>g+1);setNotice('许可已更新');await read.refresh();await refresh()})}}><FileUpload key={generation} label="签名许可" accept=".json,application/json" part="license-file" required onFile={setFile} disabled={action.busy}/><div><Button type="submit" disabled={!file||action.busy}>更新许可</Button></div><p role="status">{notice}</p><ErrorNotice message={action.error}/></form>}
 </Panel>
}
// SemVer ordering is numeric (including arbitrarily large numeric identifiers).
export function compareVersions(left:string,right:string){
 const parse=(value:string)=>{const [core,...parts]=value.split('+',1)[0].split('-');return {core:core.split('.').map(BigInt),pre:parts.join('-').split('.')}}
 const a=parse(left),b=parse(right)
 for(let i=0;i<3;i++)if(a.core[i]!==b.core[i])return a.core[i]<b.core[i]?-1:1
 if(!a.pre[0]&&!b.pre[0])return 0;if(!a.pre[0])return 1;if(!b.pre[0])return -1
 for(let i=0;i<Math.max(a.pre.length,b.pre.length);i++){if(a.pre[i]===undefined)return -1;if(b.pre[i]===undefined)return 1;if(a.pre[i]===b.pre[i])continue;const an=/^\d+$/.test(a.pre[i]),bn=/^\d+$/.test(b.pre[i]);if(an&&bn)return BigInt(a.pre[i])<BigInt(b.pre[i])?-1:1;if(an!==bn)return an?-1:1;return a.pre[i]<b.pre[i]?-1:1}
 return 0
}
function MarketRow({versions,state,refresh,reload}:{versions:CatalogEntry[];state:Controller;refresh:Refresh;reload:()=>Promise<void>}){
 const latest=versions[0],current=latest.installedVersion
 const [selected,setSelected]=useState(latest.version),version=versions.find(v=>v.version===selected)??latest,action=useAction()
 return <div className="plugin-market-row flex flex-wrap justify-between items-center gap-2 py-2 border-b min-w-0"><div className="min-w-0 break-all"><strong>{latest.name??latest.id}</strong><div className="text-xs text-muted-foreground">{latest.id} · {latest.capabilities.map(c=>c==='app'?'Web 应用':'MCP').join(' / ')}</div>{current&&<div className="text-xs text-muted-foreground">已安装 {current}{versions.some(v=>compareVersions(v.version,current)>0)?' · 有新版本':''}</div>}<ErrorNotice message={action.error}/></div><div className="flex gap-2 flex-wrap items-center"><SelectControl label={'选择 '+latest.id+' 版本'} value={version.version} options={versions.map(v=>[v.version,v.version+(v.version===current?'（当前）':'')])} onChange={setSelected} disabled={action.busy}/><Button size="sm" disabled={action.busy||version.version===current} onClick={()=>void action.run(async()=>{const result=await state.api.install({id:version.id,version:version.version,digest:version.digest});if(state.active()){await refresh({selectId:result.id});await reload()}})}>{version.version===current?'已安装':current?'导入版本':'安装'}</Button></div></div>
}
export function Marketplace({state,refresh}:{state:Controller;refresh:Refresh}){
 const read=usePluginRead(state,'catalog',signal=>state.api.catalog(signal))
 const [search,setSearch]=useState(''),[category,setCategory]=useState(''),[installed,setInstalled]=useState('')
 const entries=read.data?.entries??[],groups=new Map<string,CatalogEntry[]>()
 for(const entry of entries){if(category&&!entry.capabilities.includes(category as 'mcp'|'app'))continue;const group=groups.get(entry.id)??[];group.push(entry);groups.set(entry.id,group)}
 const rows=[...groups.values()].map(versions=>versions.sort((a,b)=>compareVersions(b.version,a.version))).filter(versions=>{const current=versions[0].installedVersion,update=!!current&&versions.some(v=>compareVersions(v.version,current)>0);return !(installed==='new'&&current||installed==='installed'&&!current||installed==='update'&&!update)}).map(versions=>versions.filter(v=>!search||[v.id,v.name??'',v.version].some(s=>s.toLowerCase().includes(search.trim().toLowerCase())))).filter(v=>v.length)
 return <Panel title="插件仓库" actions={<RefreshButton loading={read.loading} onClick={()=>void read.refresh()}/>}><ErrorNotice message={read.error}/>{read.data?.configured?<><div className="flex flex-wrap gap-2 mb-3"><Input data-part="catalog-search" aria-label="搜索插件" type="search" placeholder="搜索插件或版本" className="flex-1 min-w-32" value={search} onChange={e=>setSearch(e.target.value)}/>{search&&<Button type="button" variant="outline" size="sm" onClick={()=>setSearch('')}>清除搜索</Button>}<SelectControl part="catalog-category" label="插件类型" value={category} options={[['','全部类型'],['mcp','MCP 工具'],['app','Web 应用']]} onChange={setCategory}/><SelectControl part="catalog-installed" label="安装状态" value={installed} options={[['','全部状态'],['new','未安装'],['update','可更新'],['installed','已安装']]} onChange={setInstalled}/></div>{rows.length?rows.map(versions=><MarketRow key={versions[0].id} versions={versions} state={state} refresh={refresh} reload={read.refresh}/>):<EmptyState>{entries.length?'未找到符合条件的插件':'仓库暂无插件'}</EmptyState>}</>:read.loading?<Loading/>:<EmptyState>未配置私有仓库</EmptyState>}</Panel>
}
