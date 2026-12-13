import {useId,useState,type ReactNode} from 'react'
import {AlertCircle,RefreshCw,Copy,Check,LoaderCircle} from 'lucide-react'
import {Button} from '@/components/ui/button'
import {Card,CardContent,CardHeader,CardTitle} from '@/components/ui/card'
import {Input} from '@/components/ui/input'
import {Dialog,DialogContent,DialogDescription,DialogFooter,DialogHeader,DialogTitle,DialogTrigger} from '@/components/ui/dialog'
import {Tooltip,TooltipContent,TooltipTrigger} from '@/components/ui/tooltip'
import {Badge} from '@/components/ui/badge'
import {NativeSelect,NativeSelectOption} from '@/components/ui/native-select'
import {cn} from '@/lib/utils'
export function PageHeader({title,actions}:{title:string;actions?:ReactNode}){
  return <div className="flex flex-wrap items-center justify-between gap-3 mb-5"><h1 className="text-xl font-semibold tracking-tight">{title}</h1><div className="flex items-center gap-2">{actions}</div></div>
}
export function Panel({title,actions,children,className}:{title?:ReactNode;actions?:ReactNode;children:ReactNode;className?:string}){
  return <Card className={cn('gap-4 py-4 shadow-none min-w-0',className)}>{(title||actions)&&<CardHeader className="flex flex-row items-center justify-between gap-2 px-4"><CardTitle className="text-base">{title}</CardTitle>{actions}</CardHeader>}<CardContent className="px-4">{children}</CardContent></Card>
}
export function Field({label,children}:{label:string;children:(id:string)=>ReactNode}){
  const id=useId()
  return <div className="grid gap-1.5"><label htmlFor={id} className="font-medium text-sm">{label}</label>{children(id)}</div>
}
export function ErrorNotice({message}:{message?:string}){
  return message?<div role="alert" className="flex items-start gap-2 rounded-md border border-destructive/25 bg-destructive/5 px-3 py-2 text-destructive break-words"><AlertCircle className="mt-0.5 size-4 shrink-0"/><span>{message}</span></div>:null
}
export function EmptyState({children='暂无记录'}:{children?:ReactNode}){
  return <div className="py-12 text-center text-sm text-muted-foreground">{children}</div>
}
export function Loading(){return <div role="status" className="flex items-center justify-center gap-2 p-8 text-muted-foreground"><LoaderCircle className="size-4 animate-spin"/>加载中</div>}
export function RefreshButton({onClick,loading=false}:{onClick:()=>void;loading?:boolean}){
  return <Tooltip><TooltipTrigger asChild><Button type="button" size="icon" variant="outline" aria-label="刷新" disabled={loading} onClick={onClick}><RefreshCw className={cn('size-4',loading&&'animate-spin')}/></Button></TooltipTrigger><TooltipContent>刷新</TooltipContent></Tooltip>
}
export function StatusBadge({active,children}:{active:boolean;children:ReactNode}){
  return <Badge variant="outline" className={active?'border-emerald-200 bg-emerald-50 text-emerald-800':'bg-muted text-muted-foreground'}>{children}</Badge>
}
export function ConfirmButton({label,description,disabled,onConfirm,destructive=false}:{label:string;description:string;disabled?:boolean;onConfirm:()=>void;destructive?:boolean}){
  const [open,setOpen]=useState(false)
  return <Dialog open={open} onOpenChange={setOpen}><DialogTrigger asChild><Button type="button" size="sm" variant="outline" disabled={disabled}>{label}</Button></DialogTrigger><DialogContent><DialogHeader><DialogTitle>{label}</DialogTitle><DialogDescription>{description}</DialogDescription></DialogHeader><DialogFooter><Button type="button" variant="outline" onClick={()=>setOpen(false)}>取消</Button><Button type="button" variant={destructive?'destructive':'default'} disabled={disabled} onClick={()=>{setOpen(false);onConfirm()}}>确认</Button></DialogFooter></DialogContent></Dialog>
}
export function IssuedValue({label,value,onDismiss,inputId,dismissId}:{label:string;value:string;onDismiss:()=>void;inputId?:string;dismissId?:string}){
  const [copied,setCopied]=useState(false)
  const [copyError,setCopyError]=useState('')
  return <Panel title={label}><div className="flex flex-wrap gap-2"><Input id={inputId} aria-label={label} readOnly value={value} autoComplete="off" className="flex-1 min-w-48 font-mono" onFocus={e=>e.currentTarget.select()}/><Button type="button" variant="outline" onClick={async()=>{try{await navigator.clipboard.writeText(value);setCopied(true);setCopyError('')}catch{setCopyError('请选中并手动复制')}}}>{copied?<Check/>:<Copy/>}{copied?'已复制':'复制'}</Button><Button id={dismissId} type="button" variant="secondary" onClick={onDismiss}>已保存，隐藏</Button></div><ErrorNotice message={copyError}/></Panel>
}

export function SelectControl<T extends string>({value,options,onChange,label,disabled,id,part}:{value:T;options:readonly (readonly [T,string])[];onChange:(value:T)=>void;label:string;disabled?:boolean;id?:string;part?:string}){
  return <NativeSelect className="max-w-full" id={id} data-part={part} aria-label={label} value={value} disabled={disabled} onChange={e=>onChange(e.target.value as T)}>{options.map(([v,l])=><NativeSelectOption key={v} value={v}>{l}</NativeSelectOption>)}</NativeSelect>
}
