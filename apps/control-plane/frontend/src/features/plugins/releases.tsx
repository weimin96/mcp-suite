import {useCallback,useEffect,useRef,useState} from 'react'
import {Button} from '@/components/ui/button'
import {Textarea} from '@/components/ui/textarea'
import {Panel,ErrorNotice,EmptyState,Loading,ConfirmButton,StatusBadge} from '@/components/common'
import {Facts} from '@/components/data-controls'
import {formatDate,errorMessage} from '@/lib/api'
import {useDetailAction,usePluginRead} from './hooks'
import {isConflict} from './state.js'
import {PackageImport,type Refresh} from './registry'
import type {Controller,Detail,Proof,Operation,UpgradePlan,Release,ShadowResult} from './types'
import type {AfterWrite} from './resources'
const phaseNames={stopping:'停止旧版本',checkpointing:'建立恢复点',switching:'切换版本',starting:'启动候选版本',verifying:'验证候选协议',rolling_back:'回滚旧版本',verifying_rollback:'验证回滚结果',completed:'已完成'}
const resultNames={running:'升级中',succeeded:'升级成功',rolled_back:'升级失败，已回滚',failed:'升级失败',interrupted:'升级中断',manual_recovery:'需要人工恢复'}
const schemaNames={legacy:'未声明',compatible:'兼容',migration_required:'需要迁移',unknown:'缺少合同'}
const changeNames={added:'新增',removed:'移除',changed:'变更',renamed:'重命名'}
const probeNames={health:'健康检查',initialize:'MCP 初始化','notifications/initialized':'初始化确认','tools/list':'工具发现','prompts/list':'提示词发现','resources/list':'资源发现','resources/read':'界面读取',app:'应用检查','scoped-v2':'独立身份',selfTest:'只读自检'}
const diffNames={added:'新增工具',removed:'移除工具',changed:'合同变化',incompatible:'不兼容'}
const sampleFailures={unknown_tool:'基线没有该工具',unknown_field:'基线未声明该字段',missing_baseline_field:'缺少基线必填字段',removed_tool:'候选移除了工具',missing_candidate_field:'缺少候选必填字段',changed_contract:'工具合同已变化',changed_field:'字段已变化'}
const label=(map:Record<string,string>,key:string)=>map[key]??key
export function readSamples(value:string){
 const lines=value.trim().split(/\r?\n/).filter(line=>line.trim())
 if(!lines.length)return
 if(lines.length>32)throw Error('最多检查 32 条样本')
 return lines.map((line,index)=>{const [tool,...fields]=line.trim().split(/\s+/);if(!/^[a-zA-Z0-9_.-]{1,128}$/.test(tool)||fields.length>64||new Set(fields).size!==fields.length||fields.some(name=>!/^[$_\p{L}][$\p{L}\p{N}_.-]{0,127}$/u.test(name)))throw Error('第 '+(index+1)+' 条只填工具名和字段名，不填值');return {tool,fields}})
}
function ProofView({proof}:{proof?:Proof}){
 if(!proof)return null
 return <div className="grid gap-2">{([['before','旧版本'],['candidate','候选版本'],['rollback','回滚版本']] as const).map(([key,title])=>{const p=proof[key];return p&&<details key={key} className="rounded border p-2"><summary className="cursor-pointer">{title}{p.version?' '+p.version:''} · {p.tools} 个工具 · {p.resources} 个资源</summary><p className="mt-2 break-words">{[p.protocol,p.runtimeRevision!=null?'代际 '+p.runtimeRevision:null,p.uiResources!=null?p.uiResources+' 个界面资源':null,...(p.checks??[]).map(c=>label(probeNames,c))].filter(Boolean).join(' · ')}</p></details>})}{proof.toolDiff&&<Facts className="release-facts" items={Object.entries(diffNames).map(([key,title])=>{const tools=proof.toolDiff?.[key]??[];return [title,<span className={key==='incompatible'&&tools.length?'text-destructive':''}>{tools.length?tools.length+'：'+tools.join('、'):'0'}</span>]})}/>}</div>
}
function OperationView({operation:o}:{operation:Operation|null|undefined}){
 return <div className="release-operation grid gap-2" aria-live="polite">{o&&<><div className="flex flex-wrap gap-2"><StatusBadge active={o.status==='succeeded'}>{label(resultNames,o.status)}</StatusBadge>{o.fromVersion&&o.toVersion&&<span>{o.fromVersion} → {o.toVersion}</span>}</div>{o.status==='running'&&<p>{label(phaseNames,o.phase)}</p>}<ErrorNotice message={o.error}/>{!!o.checkpoint&&<p>已创建升级恢复点</p>}{o.updatedAt&&<p className="text-xs text-muted-foreground">最后更新：{formatDate(o.updatedAt)}</p>}<ProofView proof={o.proof}/></>}</div>
}
function PlanFacts({plan:p}:{plan:UpgradePlan}){
 const changes=(items:UpgradePlan['configChanges'])=>items?.length?items.map(c=>label(changeNames,c.kind)+' '+c.key+(c.to?' → '+c.to:'')).join('、'):'无变化'
 const reasons=new Map<string,string>()
 for(const [title,items] of [['自动升级',p.blockers],['手动激活',p.manualBlockers]] as const)for(const {message,code} of items??[]){const reason=message||code;if(reason)reasons.set(reason,reasons.has(reason)?'':title+'：')}
 return <><Facts className="release-facts" items={[
 ['数据结构',label(schemaNames,p.status)+(p.from!=null&&p.to!=null?' · '+p.from+' → '+p.to:'')],['恢复点',p.requiresCheckpoint?'需要':'不需要'],['配置变更',changes(p.configChanges)],['能力变更',changes(p.capabilityChanges)],['重新授权',p.requiresReauthorization?'需要':'不需要'],['自动升级',p.automaticAllowed?'可用':'不可用'],['手动激活',p.manualAllowed?'可用':'不可用']
 ]}/>{!!reasons.size&&<ul className="list-disc pl-5 text-sm">{[...reasons].map(([reason,prefix])=><li key={reason}>{prefix+reason}</li>)}</ul>}</>
}
function PlanEditor({state,detail,release,baselineDigest,plan,close,execute}:{state:Controller;detail:Detail;release:Release;baselineDigest?:string;plan:UpgradePlan;close:()=>void;execute:(plan:UpgradePlan)=>Promise<void>}){
 const [input,setInput]=useState(''),[notice,setNotice]=useState(''),[result,setResult]=useState<ShadowResult>(),[approved,setApproved]=useState(true)
 const epoch=useRef(0),alive=useRef(true)
 useEffect(()=>{alive.current=true;return()=>{alive.current=false;epoch.current++}},[])
 const action=useDetailAction(state,detail)
 const approve=()=>void action.run(async()=>{if(plan.shadowAllowed&&!approved)throw Error('请完成当前样本验证');await execute(plan)})
 async function probe(){
  setApproved(false);setResult(undefined);setNotice('正在验证候选版本…')
  const submitted=epoch.current,samples=readSamples(input)
  try{
   const value=await detail.api.shadow(release.version,samples?{baselineDigest,candidateDigest:release.digest,samples}:undefined)
   if(!alive.current||!state.active(detail)||submitted!==epoch.current)return
   if(value.version!==release.version)throw Error('影子验证返回了其他版本')
   const report=value.regression
   if(samples&&(!report||report.baselineDigest!==baselineDigest||report.candidateDigest!==release.digest||
     report.baselineVersion!==plan.fromVersion||report.candidateVersion!==release.version||
     !Number.isSafeInteger(report.runtimeRevision)||report.runtimeRevision!==value.proof?.before?.runtimeRevision||
     report.runtimeRevision!==value.proof?.candidate?.runtimeRevision||report.count!==samples.length||
     !Array.isArray(report.failures)||report.failures.length>report.count||report.passed!==report.count-report.failures.length||
     value.compatible===true&&report.failures.length))throw Error('未取得当前版本的样本结果')
   setResult(value);setApproved(value.compatible===true);setNotice(value.compatible?'协议验证通过':'验证未通过，已阻止切换')
  }catch(e){if(alive.current&&submitted===epoch.current)setNotice('');throw e}
 }
 return <div className="grid gap-3"><h4 className="font-semibold">{plan.fromVersion} → {plan.toVersion}</h4><PlanFacts plan={plan}/>
 {plan.shadowAllowed&&detail.record.manifest.capabilities.includes('mcp')&&<details><summary className="cursor-pointer">参数结构回归（可选）</summary><label className="grid gap-1 mt-2">每行一个工具，空格后只填字段名，不填参数值<Textarea aria-label="工具与字段名" rows={3} maxLength={8192} spellCheck={false} placeholder={'search query limit\nstatus'} value={input} onChange={e=>{epoch.current++;setInput(e.target.value);setApproved(false);setResult(undefined);setNotice('样本已更改，请重新验证')}}/></label></details>}
 <div className="flex flex-wrap gap-2">{plan.shadowAllowed&&<Button size="sm" variant="outline" disabled={action.busy} onClick={()=>void action.run(probe)}>影子验证</Button>}{(plan.automaticAllowed||plan.manualAllowed)&&<ConfirmButton label={plan.automaticAllowed?'确认升级':'确认激活'} description={plan.automaticAllowed?'切换到 '+plan.toVersion+' 将短暂停止服务。确认业务数据向后兼容且可安全回滚？':'确认在停用状态下切换到 '+plan.toVersion+'？'} disabled={action.busy||plan.shadowAllowed&&!approved} onConfirm={approve}/>}<Button size="sm" variant="ghost" disabled={action.busy} onClick={close}>收起</Button></div>
 <ErrorNotice message={action.error}/><p role="status">{notice}</p>{result&&<><ProofView proof={result.proof}/>{result.regression&&<><p>参数结构匹配 {result.regression.passed} / {result.regression.count}</p>{result.regression.failures.map(f=><ErrorNotice key={f.index+':'+f.reason} message={'第 '+f.index+' 条：'+label(sampleFailures,f.reason)}/>)}</>}</>}
 </div>
}
function Plan({state,detail,release,baselineDigest,close,execute}:{state:Controller;detail:Detail;release:Release;baselineDigest?:string;close:()=>void;execute:(plan:UpgradePlan)=>Promise<void>}){
 const read=usePluginRead(state,'plan',async signal=>{const data=await detail.api.plan(release.version,signal);if(data.fromVersion!==detail.record.manifest.version||data.toVersion!==release.version)throw Object.assign(Error('版本基线已变更'),{status:412});return data},detail)
 return <section className="release-plan rounded border p-3 grid gap-2"><ErrorNotice message={read.error}/>{read.data?<PlanEditor state={state} detail={detail} release={release} baselineDigest={baselineDigest} plan={read.data} close={close} execute={execute}/>:read.loading?<Loading/>:<Button onClick={()=>void read.refresh()} variant="outline">重试</Button>}</section>
}
export function Releases({state,detail,afterWrite,refresh}:{state:Controller;detail:Detail;afterWrite:AfterWrite;refresh:Refresh}){
 const [selected,setSelected]=useState<Release>(),[operation,setOperation]=useState<Operation|null>(),[executing,setExecuting]=useState(false),[progress,setProgress]=useState('')
 const read=usePluginRead(state,'overview',async signal=>{const result=await detail.api.overview(signal);if(result.installedVersion!==detail.record.manifest.version)throw Object.assign(Error('版本基线已变更'),{status:412});return result},detail)
 const reload=useCallback(()=>{setSelected(undefined);void read.refresh()},[read.refresh])
 useEffect(()=>{detail.refreshReleases=reload;return()=>{detail.refreshReleases=undefined}},[detail,reload])
 useEffect(()=>{if(read.data)setOperation(read.data.operation)},[read.data])
 const watching=executing||operation?.status==='running'
 useEffect(()=>{
  if(!watching)return
  let alive=true,timer:ReturnType<typeof setTimeout>|undefined
  const poll=async()=>{
   if(!alive||!state.active(detail))return
   const read=state.read('operation',detail)
   try{const result=await detail.api.operation(read.signal);if(!alive||!read.active())return
    if(result){setOperation(result);setProgress('')}
    if(executing||result?.status==='running')timer=setTimeout(poll,1200)
    else await afterWrite(detail)
   }catch(e){if(alive&&read.active()){setProgress('状态更新失败，保留上次结果：'+errorMessage(e));if(executing)timer=setTimeout(poll,1200)}}finally{read.finish()}
  }
  timer=setTimeout(poll,1200)
  return()=>{alive=false;clearTimeout(timer);state.cancelRead('operation',detail)}
 },[watching,executing,state,detail,afterWrite])
 async function execute(plan:UpgradePlan){
  const automatic=plan.automaticAllowed===true
  if(!automatic&&plan.manualAllowed!==true)throw Error('该版本暂时无法切换')
  setExecuting(true);setProgress(automatic?'正在提交升级…':'正在切换版本…')
  let failure:unknown
  try{await detail.api.switchVersion(plan.toVersion,automatic)}catch(e){if(isConflict(e))throw e;failure=e}
  finally{setExecuting(false);setProgress('')}
  if(state.active(detail))await afterWrite(detail,failure?'版本操作未确认：'+errorMessage(failure):undefined)
 }
 const data=read.data,baseline=data?.releases.find(r=>r.version===data.installedVersion)?.digest
 return <Panel title="签名版本" actions={<Button size="sm" variant="outline" disabled={executing||read.loading} onClick={reload}>刷新版本</Button>}><div className="grid gap-3 plugin-releases">
 <ErrorNotice message={read.error}/><OperationView operation={operation}/><p role="status">{progress}</p>
 {data?<div className="grid divide-y" inert={watching}>{data.releases.length?data.releases.map(r=><div className="plugin-release-row flex flex-wrap gap-2 items-center justify-between py-2 min-w-0" key={r.version}><div className="min-w-0"><strong>{r.version}{r.version===data.installedVersion?' · 当前':r.version===data.previousVersion?' · 上一版本':''}</strong><details><summary className="text-xs cursor-pointer text-muted-foreground">签名信息</summary><div className="text-xs break-all">SHA-256 {r.digest}</div><div className="text-xs break-all">签名者 {r.signer}</div><time className="text-xs">{formatDate(r.createdAt)}</time></details></div>{r.version!==data.installedVersion&&<Button size="sm" variant="outline" onClick={()=>setSelected(r)}>{r.version===data.previousVersion?'检查回滚':'检查版本'}</Button>}</div>):<EmptyState>暂无签名版本</EmptyState>}</div>:read.loading?<Loading/>:null}
 {selected&&<Plan key={selected.version+':'+selected.digest} state={state} detail={detail} release={selected} baselineDigest={baseline} close={()=>setSelected(undefined)} execute={execute}/>}
 <div className="border-t pt-3"><PackageImport state={state} refresh={refresh} detail={detail}/></div>
 </div></Panel>
}
