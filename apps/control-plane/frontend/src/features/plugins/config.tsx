import {useEffect,useRef,useState} from 'react'
import type {PluginConfigField} from '@mcp-suite/control-contracts/plugin-manifest'
import {Button} from '@/components/ui/button'
import {Input} from '@/components/ui/input'
import {Checkbox} from '@/components/ui/checkbox'
import {Field,Panel,SelectControl,ErrorNotice,Loading} from '@/components/common'
import type {Controller,Detail,Config,PluginConfigValue} from './types'
import {usePluginRead,useDetailAction} from './hooks'
type Draft={value:string;clear:boolean}
function choices(field:PluginConfigField){return field.options??(field.type==='boolean'?[true,false]:undefined)}
function initial(field:PluginConfigField,data:Config):Draft{
 const value=field.type==='secret'?undefined:Object.hasOwn(data.values,field.key)?data.values[field.key]:field.default
 const options=choices(field),index=options?.findIndex(v=>v===value)
 return {value:options?index===undefined||index<0?'':String(index):String(value??''),clear:false}
}
function Editor({state,detail,data,afterWrite}:{state:Controller;detail:Detail;data:Config;afterWrite:(detail:Detail,notice?:string)=>Promise<void>}){
 const fields=detail.record.manifest.config??[]
 const baseline=useRef(Object.fromEntries(fields.map(f=>[f.key,initial(f,data)])))
 const [draft,setDraft]=useState(baseline.current)
 const dirty=useRef(false);dirty.current=fields.some(f=>draft[f.key].clear||draft[f.key].value!==baseline.current[f.key].value)
 useEffect(()=>{detail.dirty=()=>dirty.current;const clear=()=>setDraft(old=>Object.fromEntries(Object.entries(old).map(([key,value])=>[key,detail.record.manifest.config?.some(f=>f.key===key&&f.type==='secret')?{value:'',clear:false}:value])));detail.controller.signal.addEventListener('abort',clear,{once:true});return()=>{detail.controller.signal.removeEventListener('abort',clear);detail.dirty=undefined}},[detail])
 const action=useDetailAction(state,detail,true)
 const [notice,setNotice]=useState('')
 const change=(key:string,patch:Partial<Draft>)=>{setDraft(d=>({...d,[key]:{...d[key],...patch}}));setNotice('')}
 async function save(){
  const values:Record<string,PluginConfigValue|null>={}
  for(const field of fields){
   const d=draft[field.key]
   if(d.clear){values[field.key]=null;continue}
   if(d.value===baseline.current[field.key].value)continue
   const options=choices(field)
   if((options||field.type==='number'||field.required)&&d.value==='')throw Error('请填写'+(field.label??field.key)+(field.required?'':'，或选择清除'))
   values[field.key]=options?options[Number(d.value)]:field.type==='number'?Number(d.value):d.value
  }
  if(!Object.keys(values).length){setNotice('没有修改');return}
  await detail.api.configure(values)
  if(!state.active(detail))return
  dirty.current=false
  await afterWrite(detail,'配置已保存')
 }
 return <form className="space-y-3" onSubmit={e=>{e.preventDefault();void action.run(save)}}><fieldset disabled={action.busy} className="grid gap-3">
 {fields.map(field=>{
   const key=field.key,label=field.label??key,d=draft[key],options=choices(field),secret=field.type==='secret',stored=secret?data.secrets.includes(key):Object.hasOwn(data.values,key)
   return <div className="plugin-setting grid gap-2" key={key}>
   <Field label={label+(field.required?'（必填）':'')}>{id=>options?<SelectControl id={id} label={label} value={d.value} options={[['','请选择'],...options.map((value,i)=>[String(i),typeof value==='boolean'?value?'是':'否':String(value)] as const)]} disabled={d.clear} onChange={value=>change(key,{value})}/>:<Input id={id} type={secret?'password':field.type==='number'?'number':'text'} autoComplete={secret?'new-password':'off'} value={d.value} disabled={d.clear} step={field.type==='number'?'any':undefined} min={field.min} max={field.max} maxLength={field.type==='number'?undefined:4096} placeholder={secret&&stored?'留空不修改':undefined} onChange={e=>change(key,{value:e.target.value})}/>}</Field>
   {secret&&<span className="text-xs text-muted-foreground">{stored?'已配置':'未配置'}</span>}
   {!field.required&&stored&&<label className="flex items-center gap-2"><Checkbox aria-label={'清除'+label} checked={d.clear} onCheckedChange={v=>change(key,{clear:v===true})}/>清除</label>}
   </div>
 })}
 <div><Button type="submit" disabled={action.busy}>保存配置</Button></div></fieldset><ErrorNotice message={action.error}/><p role="status">{notice}</p></form>
}
export function PluginConfig({state,detail,afterWrite}:{state:Controller;detail:Detail;afterWrite:(detail:Detail,notice?:string)=>Promise<void>}){
 const read=usePluginRead(state,'config',signal=>detail.api.config(signal),detail)
 return <Panel title="配置"><ErrorNotice message={read.error}/>{read.data?<Editor data={read.data} state={state} detail={detail} afterWrite={afterWrite}/>:read.loading?<Loading/>:<Button variant="outline" onClick={()=>void read.refresh()}>重试</Button>}</Panel>
}
