import {useId,useState,type ReactNode,type ChangeEvent} from 'react'
import {Upload,Copy,Check,ChevronLeft,ChevronRight} from 'lucide-react'
import {Button} from '@/components/ui/button'
import {Input} from '@/components/ui/input'
import {Table,TableBody,TableCell,TableHead,TableHeader,TableRow} from '@/components/ui/table'
import {EmptyState,ErrorNotice} from './common'
export function Pagination({page,pages,onChange,count}:{page:number;pages:number;onChange:(page:number)=>void;count?:number}){
 return <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground"><span>{count!==undefined?count+' 项 · ':''}{page+1} / {Math.max(1,pages)} 页</span><div className="flex gap-1"><Button type="button" size="icon" variant="outline" aria-label="上一页" disabled={page<=0} onClick={()=>onChange(page-1)}><ChevronLeft/></Button><Button type="button" size="icon" variant="outline" aria-label="下一页" disabled={page+1>=pages} onClick={()=>onChange(page+1)}><ChevronRight/></Button></div></div>
}
export function DataTable<T>({rows,columns,rowKey,empty}:{rows:T[];columns:{label:string;render:(row:T)=>ReactNode}[];rowKey:(row:T)=>string;empty?:string}){
 return rows.length?<Table><TableHeader><TableRow>{columns.map(c=><TableHead key={c.label}>{c.label}</TableHead>)}</TableRow></TableHeader><TableBody>{rows.map(row=><TableRow key={rowKey(row)}>{columns.map(c=><TableCell key={c.label}>{c.render(row)}</TableCell>)}</TableRow>)}</TableBody></Table>:<EmptyState>{empty}</EmptyState>
}
export function FileUpload({label,accept,part,onFile,disabled,required=false}:{label:string;accept:string;part?:string;onFile:(file:File|undefined)=>void;disabled?:boolean;required?:boolean}){
 const id=useId(),[name,setName]=useState('')
 const choose=(e:ChangeEvent<HTMLInputElement>)=>{const file=e.currentTarget.files?.[0];setName(file?.name??'');onFile(file)}
 return <div className="grid gap-1.5 min-w-0"><label htmlFor={id} className="font-medium">{label}</label><div className="flex gap-2 items-center rounded-md border border-dashed p-2 min-w-0"><Upload className="size-4 shrink-0 text-muted-foreground"/><Input id={id} type="file" data-part={part} accept={accept} required={required} disabled={disabled} onChange={choose} className="min-w-0 flex-1 border-0 shadow-none p-0 text-xs"/></div>{name&&<span className="text-xs text-muted-foreground break-all">{name}</span>}</div>
}
export function CopyField({label,value}:{label:string;value:string}){
 const [copied,setCopied]=useState(false),[error,setError]=useState('')
 return <div className="grid gap-1.5 min-w-0"><label className="font-medium">{label}</label><div className="flex items-center gap-2"><Input aria-label={label} value={value} readOnly className="min-w-0 font-mono text-xs" onFocus={e=>e.currentTarget.select()}/><Button size="icon" variant="outline" aria-label={'复制'+label} onClick={async()=>{try{await navigator.clipboard.writeText(value);setCopied(true);setError('')}catch{setError('请手动复制地址')}}}>{copied?<Check/>:<Copy/>}</Button></div><ErrorNotice message={error}/></div>
}
export function Facts({items,className=''}:{items:[string,ReactNode][];className?:string}){
 return <dl className={'grid grid-cols-[minmax(5rem,auto)_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-sm '+className}>{items.map(([label,value])=><div key={label} className="contents"><dt className="text-muted-foreground">{label}</dt><dd className="break-all">{value}</dd></div>)}</dl>
}
