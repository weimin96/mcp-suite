import {useEffect,useState} from 'react'
import {Button} from '@/components/ui/button'
import {Checkbox} from '@/components/ui/checkbox'
import {Input} from '@/components/ui/input'
import {Field,Panel,SelectControl,ErrorNotice,Loading,EmptyState,IssuedValue,ConfirmButton,RefreshButton} from '@/components/common'
import {DataTable,Pagination} from '@/components/data-controls'
import {useAction} from '@/hooks/use-resource'
import {formatDate} from '@/lib/api'
import {managementTag} from './api.js'
import {usePluginRead,useDetailAction} from './hooks'
import {nameOf,useRegistryWindow,type Refresh} from './registry'
import type {Controller,Detail,GrantMode,PluginRegistration,PluginKey} from './types'
export function PluginKeys({state,records,refresh}:{state:Controller;records:PluginRegistration[];refresh:Refresh}){
 const [offset,setOffset]=useState(0),[name,setName]=useState(''),[space,setSpace]=useState(''),[issued,setIssued]=useState(''),[selected,setSelected]=useState<Map<string,string>>(new Map()),[selectionError,setSelectionError]=useState('')
 const action=useAction()
 const read=usePluginRead(state,'keys:'+offset,signal=>state.api.keys(offset,51,signal))
 const spaces=usePluginRead(state,'spaces',signal=>state.api.spaces(signal))
 const w=useRegistryWindow(records)
 const tags=new Map(records.map(r=>[r.manifest.id,managementTag(r)]))
 const valid=[...selected].every(([id,tag])=>tags.get(id)===tag)
 useEffect(()=>{if(!valid){setSelected(new Map());setSelectionError('已选插件发生变更，请重新选择后提交')}},[valid])
 const toggle=(r:PluginRegistration,checked:boolean)=>{
  const id=r.manifest.id
  if(checked&&selected.size>=32&&!selected.has(id)){setSelectionError('每把密钥最多授权 32 个插件');return}
  setSelected(old=>{const next=new Map(old);if(checked)next.set(id,managementTag(r));else next.delete(id);return next});setSelectionError('')
 }
 async function issue(){
  if(!valid||!selected.size||selected.size>32||issued)return
  try{
   const {key}=await state.api.issueKey({name,grants:[...selected].map(([id,etag])=>({id,etag})),...(space?{spaceId:space}:{})})
   if(!state.active())return
   if(typeof key!=='string'||!key)throw Error('接口未返回密钥明文')
   setIssued(key);setName('');setSelected(new Map());await read.refresh();await spaces.refresh()
  }catch(e){if(state.active()&&typeof e==='object'&&e&&'status' in e&&e.status===412){setSelected(new Map());await refresh();throw Error('插件已变更，未创建密钥。请重新选择后再提交')}throw e}
 }
 const rows=read.data?.slice(0,50)??[]
 const revoke=(row:PluginKey)=>void action.run(async()=>{await state.api.revokeKey(row.id);if(state.active())await read.refresh()})
 return <Panel title="插件访问密钥" actions={<RefreshButton loading={read.loading} onClick={()=>{void read.refresh();void spaces.refresh()}}/>}>
 <form data-part="key-form" className="grid gap-3 mb-4" onSubmit={e=>{e.preventDefault();void action.run(issue)}}>
 <fieldset disabled={action.busy||!!issued} className="grid gap-3 min-w-0">
 <div className="grid sm:grid-cols-2 gap-3"><Field label="密钥名称">{id=><Input id={id} data-part="key-name" required maxLength={80} value={name} onChange={e=>setName(e.target.value)}/>}</Field><Field label="所属空间">{id=><SelectControl id={id} part="key-space" label="所属空间" value={space} options={[['','创建新空间'],...(spaces.data??[]).map(s=>[s.id,s.name+' · '+s.id.slice(0,8)] as const)]} onChange={setSpace}/>}</Field></div>
 <div className="grid gap-2"><strong className="text-sm">插件授权 · 已选 {selected.size} / 32</strong><Input type="search" aria-label="搜索可授权插件" placeholder="搜索名称或插件 ID" value={w.search} onChange={e=>w.setSearch(e.target.value)}/><div data-part="grants" className="grid sm:grid-cols-2 gap-2 max-h-60 overflow-y-auto">{w.rows.map(r=><label key={r.manifest.id} className="flex items-center gap-2 break-all"><Checkbox checked={selected.has(r.manifest.id)} value={r.manifest.id} onCheckedChange={v=>toggle(r,v===true)}/>{nameOf(r)}</label>)}</div>{!w.rows.length&&<EmptyState>暂无可授权的插件</EmptyState>}{w.pages>1&&<Pagination page={w.page} pages={w.pages} onChange={w.setPage} count={w.count}/>}
 {!!selected.size&&<details><summary className="cursor-pointer text-xs text-muted-foreground">已选插件（含其他页）</summary><div className="flex flex-wrap gap-1 mt-1">{[...selected.keys()].map(id=><Button key={id} size="sm" variant="outline" type="button" onClick={()=>setSelected(old=>{const n=new Map(old);n.delete(id);return n})}>{id} ×</Button>)}</div></details>}
 </div><Button type="submit" className="w-fit" disabled={!valid||!name.trim()||!selected.size||action.busy||!!issued}>创建密钥</Button></fieldset>
 <ErrorNotice message={selectionError||action.error||spaces.error}/></form>
 {issued&&<div data-part="issued"><IssuedValue label="新密钥（仅显示一次）" value={issued} onDismiss={()=>setIssued('')}/></div>}
 <ErrorNotice message={read.error}/>{read.loading&&!read.data?<Loading/>:<DataTable rows={rows} rowKey={r=>r.id} empty="暂无插件访问密钥" columns={[
 {label:'名称',render:r=><div>{r.name}<div className="text-xs text-muted-foreground">{r.keyHint}</div></div>},
 {label:'空间',render:r=><span className="break-all">{spaces.data?.find(s=>s.id===r.spaceId)?.name??r.spaceId}</span>},
 {label:'授权',render:r=><span className="whitespace-normal break-all">{r.grants.join('、')||'无'}</span>},
 {label:'操作',render:r=>r.enabled===false||r.revokedAt?'已撤销':<ConfirmButton label="撤销" description={'撤销密钥 '+r.name+'？该密钥将立即失效。'} destructive disabled={action.busy} onConfirm={()=>revoke(r)}/>},
 ]}/>}
 {(offset>0||(read.data?.length??0)>50)&&<div className="flex gap-2 items-center mt-3"><Button variant="outline" size="sm" disabled={!offset||read.loading} onClick={()=>setOffset(v=>Math.max(0,v-50))}>上一页</Button><span>第 {offset/50+1} 页</span><Button variant="outline" size="sm" disabled={(read.data?.length??0)<=50||read.loading} onClick={()=>setOffset(v=>v+50)}>下一页</Button></div>}
 </Panel>
}
export function CallGrants({state,detail}:{state:Controller;detail:Detail}){
 const manifest=detail.record.manifest,targets=detail.grantTargets
 const eligible=(manifest.permissions?.calls??[]).map(id=>{const target=targets.get(id);const reason=!target?'未登记':target.manifest.runtime.kind==='container'&&target.manifest.runtime.identity==='scoped-v2'?'不支持服务授权':!target.manifest.capabilities.includes('mcp')?'未提供 MCP':'';return {id,target,reason}})
 const [selected,setSelected]=useState(eligible.find(t=>!t.reason)?.id??''),[mode,setMode]=useState<GrantMode>(manifest.runtime.kind==='container'?'workload':'direct'),[tools,setTools]=useState(''),[ttl,setTtl]=useState('86400'),[issued,setIssued]=useState<{key:string;mode:GrantMode}>(),[notice,setNotice]=useState('')
 const read=usePluginRead(state,'grants',signal=>detail.api.callGrants(signal),detail),action=useDetailAction(state,detail)
 useEffect(()=>{const clear=()=>setIssued(undefined);detail.controller.signal.addEventListener('abort',clear,{once:true});return()=>detail.controller.signal.removeEventListener('abort',clear)},[detail])
 const target=eligible.find(t=>t.id===selected)
 const rows=(read.data??[]).filter(g=>g.sourceId===detail.id&&g.revokedAt===null&&(!g.expiresAt||Date.parse(g.expiresAt)>Date.now()))
 async function create(){
  if(!target?.target||target.reason)throw Error('请选择支持服务授权的目标插件')
  if(issued)throw Error('请先保存上一条凭据')
  const scope=tools.split(',').map(v=>v.trim()).filter(Boolean)
  if(mode!=='direct'&&!scope.length)throw Error(mode==='lease'?'租约模式必须明确授权工具':'工作负载必须明确授权工具')
  const result=await detail.api.grant(target.target,{mode,ttlSeconds:Number(ttl),...(scope.length?{tools:scope}:{})})
  if(!state.active(detail))return
  if(result.record.mode!==mode)throw Error('授权结果与所选凭据模式不一致，请刷新后核对')
  if(mode==='workload')setNotice('工作负载授权已创建')
  else{if(typeof result.key!=='string'||!result.key)throw Error('未返回调用凭据，请核对授权状态');setIssued({key:result.key,mode})}
  await read.refresh()
 }
 return <Panel title="跨插件调用权限"><div className="plugin-call-grants grid gap-3">
 <SelectControl label="调用目标" value={selected} options={[['','选择目标'],...eligible.map(t=>[t.id,t.id+(t.reason?'（'+t.reason+'）':'')] as const)]} onChange={setSelected}/>
 <SelectControl<GrantMode> label="凭据模式" value={mode} options={[...(manifest.runtime.kind==='container'?[['workload','托管工作负载'] as const]:[]),['direct','直接调用密钥'],...(manifest.runtime.kind==='remote'?[['lease','外部分发登记凭据（短期租约）'] as const]:[])]} onChange={setMode}/>
 <Input aria-label="工具范围" value={tools} placeholder={mode==='direct'?'工具名称，逗号分隔；留空为全部':'必填工具名称，逗号分隔'} onChange={e=>setTools(e.target.value)}/>
 <SelectControl label="授权有效期" value={ttl} options={ [['3600','1 小时'],['86400','24 小时'],['604800','7 天'],['2592000','30 天']]} onChange={setTtl}/>
 <Button className="w-fit" disabled={action.busy||!target||!!target.reason||!!issued} onClick={()=>{setNotice('');void action.run(create)}}>创建授权</Button>
 <ErrorNotice message={action.error||read.error}/><p role="status">{notice}</p>
 {issued&&<IssuedValue label={issued.mode==='lease'?'登记凭据（仅显示一次，用于换取短期调用租约）':'调用密钥（仅显示一次）'} value={issued.key} onDismiss={()=>setIssued(undefined)}/>}
 {rows.length?rows.map(g=><div key={g.id} className="flex items-center justify-between flex-wrap gap-2 border-t pt-2"><div className="min-w-0 break-all"><strong>{g.targetId}</strong><div className="text-xs text-muted-foreground">{g.keyHint} · {{workload:'工作负载身份',lease:'短期租约',direct:'直接调用'}[g.mode]}{g.stale?' · 运行代际已失效':''} · {g.tools?.join('、')??'全部工具'} · {g.expiresAt?formatDate(g.expiresAt):'旧版长期授权'}</div></div><ConfirmButton label="撤销" description={'撤销调用 '+g.targetId+' 的授权？'} destructive disabled={action.busy} onConfirm={()=>void action.run(async()=>{await detail.api.revoke(g.id);if(state.active(detail)){setIssued(undefined);await read.refresh()}})}/></div>):<EmptyState>暂无调用授权</EmptyState>}
 </div></Panel>
}
