import {useCallback,useEffect,useRef,useState} from 'react'
import {errorMessage,type Request} from '@/lib/api'
/** One active read per view. A cancelled or superseded response cannot replace newer data. */
export function useResource<T>(request:Request,path:string,interval=0){
  const active=useRef<AbortController|null>(null)
  const mounted=useRef(false)
  const timer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined)
  const [state,setState]=useState<{data?:T;error?:string;loading:boolean;sampledAt?:Date}>({loading:true})
  const refresh=useCallback(async()=>{
    clearTimeout(timer.current)
    active.current?.abort()
    const attempt=new AbortController();active.current=attempt
    const current=()=>mounted.current&&active.current===attempt&&!attempt.signal.aborted
    if(!mounted.current)return
    setState(s=>({...s,loading:true,error:undefined}))
    try{
      const signal=interval?AbortSignal.any([attempt.signal,AbortSignal.timeout(10000)]):attempt.signal
      const data=await request<T>(path,'GET',undefined,signal)
      signal.throwIfAborted()
      if(current())setState({data,loading:false,sampledAt:new Date()})
    }catch(error){
      if(current())setState(s=>({...s,loading:false,error:errorMessage(error)}))
    }finally{
      if(current()&&interval)timer.current=setTimeout(()=>void refresh(),interval)
    }
  },[request,path,interval])
  useEffect(()=>{mounted.current=true;setState({loading:true});void refresh();return()=>{mounted.current=false;active.current?.abort();clearTimeout(timer.current)}},[refresh])
  return {...state,refresh}
}
export function useAction(){
  const locked=useRef(false)
  const mounted=useRef(true)
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState('')
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false}},[])
  async function run(task:()=>Promise<void>){
    if(locked.current||!mounted.current)return
    locked.current=true;setBusy(true);setError('')
    try{await task()}catch(error){if(mounted.current)setError(errorMessage(error))}
    finally{locked.current=false;if(mounted.current)setBusy(false)}
  }
  return {busy,error,run}
}
