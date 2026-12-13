import {useCallback,useEffect,useRef,useState} from 'react'
import {errorMessage} from '@/lib/api'
import type {Controller,Detail} from './types'
import {isConflict} from './state.js'
export function usePluginRead<T>(state:Controller,name:string,load:(signal:AbortSignal)=>Promise<T>,detail?:Detail,enabled=true){
 const fn=useRef(load);fn.current=load
 const [data,setData]=useState<T>()
 const [error,setError]=useState('')
 const [loading,setLoading]=useState(enabled)
 const refresh=useCallback(async()=>{
   if(!state.active(detail))return
   const read=state.read(name,detail)
   setLoading(true);setError('')
   try{const value=await fn.current(read.signal);if(read.active())setData(value)}
   catch(e){if(read.active()){setError(errorMessage(e));if(detail&&isConflict(e))state.conflict(detail)}}
   finally{if(read.active())setLoading(false);read.finish()}
 },[state,name,detail])
 useEffect(()=>{setData(undefined);setError('');if(enabled)void refresh();return()=>state.cancelRead(name,detail)},[refresh,enabled,state,name,detail])
 return {data,error,loading,refresh}
}
export function useDetailAction(state:Controller,detail:Detail,allowDirty=false){
 const [error,setError]=useState(''),[busy,setBusy]=useState(false)
 const lock=useRef(false)
 async function run(task:()=>Promise<void>){
  if(lock.current||!state.active(detail))return
  lock.current=true;setBusy(true);setError('')
  try{if(!allowDirty&&state.dirty())throw Error('请先保存配置或放弃修改');await state.transaction(detail,task)}
  catch(e){if(state.active(detail))setError(errorMessage(e))}
  finally{lock.current=false;if(state.active(detail))setBusy(false)}
 }
 return {error,busy,run}
}
