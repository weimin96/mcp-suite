import {useState} from 'react'
import {Button} from '@/components/ui/button'
import {Input} from '@/components/ui/input'
import {Checkbox} from '@/components/ui/checkbox'
import {Table,TableBody,TableCell,TableHead,TableHeader,TableRow} from '@/components/ui/table'
import {ConfirmButton,EmptyState,ErrorNotice,Field,IssuedValue,Loading,PageHeader,Panel,RefreshButton,StatusBadge} from '@/components/common'
import {type Request,type ControlProduct,type KeyRecord,productNames,formatDate} from '@/lib/api'
import {useAction,useResource} from '@/hooks/use-resource'
import {Workspace} from './workspace'
function Grants({products,values,onChange,disabled}:{products:ControlProduct[];values:ControlProduct[];onChange:(v:ControlProduct[])=>void;disabled?:boolean}){
  return <div className="flex flex-wrap gap-3">{products.map(p=><label key={p} className="flex items-center gap-2 text-sm"><Checkbox checked={values.includes(p)} disabled={disabled} onCheckedChange={checked=>onChange(checked===true?[...values,p]:values.filter(v=>v!==p))}/>{productNames[p]}</label>)}</div>
}
function KeyRow({record,products,request,refresh,reveal}:{record:KeyRecord;products:ControlProduct[];request:Request;refresh:()=>Promise<void>;reveal:(key:string)=>void}){
  const [grants,setGrants]=useState(record.grants)
  const action=useAction()
  const path='/api/admin/keys/'+encodeURIComponent(record.id)
  return <TableRow><TableCell className="min-w-40"><div className="font-medium">{record.name}</div><div className="font-mono text-xs text-muted-foreground">{record.keyHint}</div><div className="text-xs text-muted-foreground">{formatDate(record.createdAt)}</div></TableCell>
    <TableCell><StatusBadge active={record.enabled}>{record.enabled?'已启用':'已禁用'}</StatusBadge></TableCell>
    <TableCell className="max-w-52 break-all font-mono text-xs">{record.spaceId}</TableCell>
    <TableCell><Grants products={products} values={grants} onChange={setGrants} disabled={!record.enabled||action.busy}/><ErrorNotice message={action.error}/></TableCell>
    <TableCell>{record.enabled&&<div className="flex flex-wrap gap-1.5">
      <Button type="button" size="sm" variant="outline" disabled={action.busy||!grants.length||grants.length===record.grants.length&&grants.every(p=>record.grants.includes(p))} onClick={()=>void action.run(async()=>{await request(path+'/grants','PATCH',{grants});await refresh()})}>保存授权</Button>
      <ConfirmButton label="轮换" description="轮换后原 Key 将失效，Space 保留。" disabled={action.busy} onConfirm={()=>void action.run(async()=>{const {key}=await request<{key:string}>(path+'/rotate','POST');reveal(key);await refresh()})}/>
      <ConfirmButton label="禁用" description="禁用后该 Key 将无法访问产品。" destructive disabled={action.busy} onConfirm={()=>void action.run(async()=>{await request(path,'DELETE');await refresh()})}/>
    </div>}</TableCell></TableRow>
}
export function KeysPage({request,products}:{request:Request;products:ControlProduct[]}){
  const resource=useResource<KeyRecord[]>(request,'/api/admin/keys')
  const [name,setName]=useState(''),[grants,setGrants]=useState(products.slice(0,1)),[issued,setIssued]=useState('')
  const action=useAction()
  return <div className="space-y-4" id="keys"><PageHeader title="API Key" actions={<RefreshButton loading={resource.loading} onClick={()=>void resource.refresh()}/>}/>
    <Workspace request={request}/>
    <Panel title="创建 Key"><form id="create" className="grid gap-4 md:grid-cols-[minmax(12rem,1fr)_minmax(12rem,1fr)_auto] md:items-end" onSubmit={e=>{e.preventDefault();void action.run(async()=>{const {key}=await request<{key:string}>('/api/admin/keys','POST',{name,grants});setIssued(key);setName('');await resource.refresh()})}}>
      <Field label="平台名称">{id=><Input id={id} required maxLength={80} value={name} onChange={e=>setName(e.target.value)}/>}</Field>
      <fieldset className="grid gap-2"><legend className="mb-1 font-medium">产品授权</legend><Grants products={products} values={grants} onChange={setGrants}/></fieldset>
      <Button type="submit" disabled={action.busy||!products.length||!name.trim()||!grants.length}>创建 Key</Button>
    </form><ErrorNotice message={action.error}/></Panel>
    {issued&&<div id="issued"><IssuedValue key={issued} label="新密钥（仅显示一次）" value={issued} inputId="plain" dismissId="dismiss" onDismiss={()=>setIssued('')}/></div>}
    <ErrorNotice message={resource.error}/>
    <Panel title="密钥列表">{resource.loading&&!resource.data?<Loading/>:resource.data?.length?<Table><TableHeader><TableRow>{['名称','状态','Space','产品授权','操作'].map(h=><TableHead key={h}>{h}</TableHead>)}</TableRow></TableHeader><TableBody id="records">{[...resource.data].reverse().map(r=><KeyRow key={r.id+':'+r.grants.join(',')+':'+r.enabled} record={r} products={products} request={request} refresh={resource.refresh} reveal={setIssued}/>)}</TableBody></Table>:<EmptyState>暂无 API Key</EmptyState>}</Panel>
  </div>
}
