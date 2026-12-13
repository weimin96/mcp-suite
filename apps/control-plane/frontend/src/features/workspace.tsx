import {useCallback,useEffect,useMemo,useState} from 'react'
import {Button} from '@/components/ui/button'
import {Input} from '@/components/ui/input'
import {ConfirmButton,EmptyState,ErrorNotice,Loading,Panel,RefreshButton,SelectControl,StatusBadge} from '@/components/common'
import {type Request} from '@/lib/api'
import {useAction,useResource} from '@/hooks/use-resource'
const roles={'':'不参与协作',viewer:'只读',editor:'编辑与执行',approver:'审批'} as const
type Role=keyof typeof roles
const states={pending:'等待审批',approved:'已批准',running:'执行中',uncertain:'等待核对',completed:'已交付',cancelled:'已取消'}
type Artifact={artifactId:string;revision:number;producer:string;type:string}
type Run={runId:string;revision:number;state:keyof typeof states;step:number;steps:{pluginId:string;version:string;type:string}[];input:Artifact;results:Artifact[];delivery:Artifact|null;canReconcile:boolean;inputRead:boolean;needsApproval:boolean}
type Member={keyId:string;name:string;enabled:boolean;memberId:string|null;role:Exclude<Role,''>|null}
type Project={spaceId:string;name:string;description:string;revision:number;keys:Member[];runs:Run[]}
type Space={id:string;name:string}
const shortType=(type:string)=>(type.split('.').at(-1)??type).replace('presentation','PPTX').replace('sheet','XLSX').replace('document','DOCX')
function MemberEditor({data,busy,onSave}:{data:Project;busy:boolean;onSave:(value:unknown)=>void}){
  const [description,setDescription]=useState(data.description)
  const [rows,setRows]=useState(()=>data.keys.map(key=>({key,role:key.role??'' as Role,binding:key.enabled?key.keyId:''})))
  const [error,setError]=useState('')
  const update=(id:string,patch:Partial<Pick<typeof rows[number],'role'|'binding'>>)=>setRows(rows=>rows.map(r=>r.key.keyId===id?{...r,...patch}:r))
  function save(){
    const members=rows.filter(r=>r.role).map(({key,role,binding})=>({keyId:key.memberId?binding:key.keyId,role,...(key.memberId?{memberId:key.memberId}:{})}))
    if(members.some(m=>!m.keyId)||new Set(members.map(m=>m.keyId)).size!==members.length){setError('每个成员须绑定一个有效且不重复的插件密钥。');return}
    setError('');onSave({expectedRevision:data.revision,description,members})
  }
  return <section className="grid content-start gap-3 min-w-0"><h3 className="font-semibold">成员与角色</h3><Input value={description} maxLength={280} placeholder="项目用途（选填）" aria-label="项目说明" disabled={busy} onChange={e=>setDescription(e.target.value)}/>
    <div className="text-xs text-muted-foreground">成员只能访问插件密钥已授权的成果；换绑不会转移插件授权。</div>
    {rows.length?rows.map(({key,role,binding})=>{
      const label=key.name+' · '+key.keyId.slice(0,8)
      return <div className="workspace-member flex flex-wrap items-center gap-2 border-b pb-2" key={key.keyId}><span className="flex-1 min-w-24 break-words">{label}{key.enabled?'':'（已撤销）'}</span><SelectControl<Role> label={label+' 的角色'} value={role} options={Object.entries(roles) as [Role,string][]} onChange={v=>update(key.keyId,{role:v})} disabled={busy}/>{key.memberId&&<SelectControl label={label+' 绑定的密钥'} value={binding} options={[[key.enabled?key.keyId:'',key.enabled?'保留当前绑定':'请换绑或取消角色'],...data.keys.filter(k=>k.enabled&&!k.memberId).map(k=>[k.keyId,'换绑至 '+k.name+' · '+k.keyId.slice(0,8)] as const)]} onChange={v=>update(key.keyId,{binding:v})} disabled={busy}/>}</div>
    }):<EmptyState>此空间还没有插件访问密钥。</EmptyState>}
    <div><ConfirmButton label="保存成员与说明" description={'保存「'+data.name+'」成员和说明？尚未执行的步骤将需要重新审批。'} disabled={busy} onConfirm={save}/></div><ErrorNotice message={error}/>
  </section>
}
function ProjectView({space,request,busy,setBusy}:{space:string;request:Request;busy:boolean;setBusy:(b:boolean)=>void}){
  const [offset,setOffset]=useState(0),[notice,setNotice]=useState('')
  const path='/api/admin/workspaces/'+encodeURIComponent(space)
  const action=useAction()
  const read=useResource<Project>(request,path+'?offset='+offset)
  const data=read.data
  const [reload,setReload]=useState(0)
  const submit=(url:string,method:string,value:unknown,message:string)=>void action.run(async()=>{
    setBusy(true);setNotice('')
    try{await request(url,method,value);setNotice(message);if(offset)setOffset(0);else await read.refresh();setReload(v=>v+1)}
    finally{setBusy(false)}
  })
  return <div className="grid gap-3"><div className="flex justify-between items-center"><div role="status" className="text-muted-foreground">{notice}</div><RefreshButton loading={read.loading||busy} onClick={()=>void read.refresh()}/></div><ErrorNotice message={read.error||action.error}/>
    {read.loading&&!data?<Loading/>:data&&<div className="workspace-layout grid gap-6 xl:grid-cols-2" aria-busy={busy}>
      <MemberEditor key={data.revision+':'+reload} data={data} busy={busy||read.loading} onSave={value=>submit(path,'PUT',value,'项目已保存')}/>
      <section className="grid content-start gap-3 min-w-0"><h3 className="font-semibold">工作流与交付</h3>{data.runs.length?data.runs.map(run=>{
        const step=run.steps[run.step],input=run.step===0?run.input:run.results[run.step-1]
        return <article className="rounded-md border p-3 grid gap-2 break-words" key={run.runId}><div className="flex items-center justify-between gap-2"><StatusBadge active={run.state==='completed'||run.state==='approved'}>{states[run.state]}</StatusBadge><span className="text-xs text-muted-foreground">第 {run.step+1} / {run.steps.length} 步</span></div><div className="text-xs text-muted-foreground break-all">工作流 {run.runId}</div><div className="font-medium">{[run.input.producer,...run.steps.map(s=>s.pluginId)].join(' → ')}</div>{input&&<div className="text-xs">输入 {input.artifactId} · v{input.revision} · {shortType(input.type)}</div>}{step&&<div className="text-xs">目标 {step.pluginId} @ {step.version} · {shortType(step.type)}</div>}{run.delivery&&<code className="text-xs">交付 {run.delivery.artifactId} · v{run.delivery.revision}</code>}{run.canReconcile&&<div className="text-xs text-muted-foreground">{run.inputRead?'创建人应核对已有结果，不会再次执行。':'输入交付未确认，请核实后结束该计划。'}</div>}{step&&(run.state==='pending'||run.state==='approved'&&run.needsApproval)&&<div><ConfirmButton label="批准此步骤" description={'允许 '+step.pluginId+' 读取这一版本的输入，并生成 '+shortType(step.type)+'？批准本身不会触发执行。'} disabled={busy||read.loading} onConfirm={()=>submit(path+'/runs/'+run.runId+'/approve','POST',{expectedRevision:run.revision},'已批准，等待创建人执行')}/></div>}</article>
      }):<EmptyState>暂无工作流</EmptyState>}<div className="flex gap-2">{offset>0&&<Button size="sm" variant="outline" disabled={busy||read.loading} onClick={()=>setOffset(o=>o-25)}>上一页</Button>}{data.runs.length===25&&<Button size="sm" variant="outline" disabled={busy||read.loading} onClick={()=>setOffset(o=>o+25)}>下一页</Button>}</div></section>
    </div>}
  </div>
}
function WorkspaceContent({request}:{request:Request}){
  const scope=useMemo(()=>new AbortController(),[])
  useEffect(()=>()=>scope.abort(),[scope])
  const scoped:Request=useCallback((path,method,payload,signal,headers)=>request(path,method,payload,signal?AbortSignal.any([scope.signal,signal]):scope.signal,headers),[request,scope])
  const spaces=useResource<Space[]>(scoped,'/api/admin/spaces')
  const [selected,setSelected]=useState(''),[busy,setBusy]=useState(false)
  const space=spaces.data?.find(s=>s.id===selected)?.id??spaces.data?.[0]?.id??''
  return <div className="grid gap-3 pt-3"><ErrorNotice message={spaces.error}/>{spaces.loading&&!spaces.data?<Loading/>:space?<><div className="flex flex-wrap items-center gap-2"><span className="font-medium">工作空间</span><SelectControl label="工作空间" disabled={busy} value={space} options={spaces.data!.map(s=>[s.id,s.name+' · '+s.id.slice(0,8)])} onChange={setSelected}/></div><ProjectView key={space} space={space} request={scoped} busy={busy} setBusy={setBusy}/></>:<EmptyState>请先创建 Space 或插件密钥。</EmptyState>}</div>
}
export function Workspace({request}:{request:Request}){
  const [open,setOpen]=useState(false)
  return <Panel><details id="collaboration" onToggle={e=>setOpen(e.currentTarget.open)}><summary className="font-semibold cursor-pointer">项目协作</summary><div id="workspace">{open&&<WorkspaceContent request={request}/>}</div></details></Panel>
}
