import {useEffect,useRef,useState,type MutableRefObject} from 'react'
import {errorMessage,type Request,type ControlProduct} from '@/lib/api'
import {ErrorNotice} from '@/components/common'
import pluginTemplate from '../plugin-template.html?raw'
type LegacyView={open:(...args:never[])=>unknown;close:()=>void;canLeave?:()=>boolean;isDirty?:()=>boolean}
export type LeaveGuard=MutableRefObject<LegacyView|null>
const importLegacy=(path:string)=>import(/* @vite-ignore */ path)
export function LegacyPage({kind,request,products,guard}:{kind:'plugins';request:Request;products:ControlProduct[];guard:LeaveGuard}){
  const root=useRef<HTMLElement>(null)
  const [error,setError]=useState('')
  useEffect(()=>{
    let alive=true,view:LegacyView|undefined
    const mount=root.current!
    const fail=(e:unknown)=>{if(alive)setError(errorMessage(e))}
    void (async()=>{
      try{
        const mod=await importLegacy('/assets/plugins.js')
        if(!alive)return
        view=mod.pluginAdmin(mount)
        guard.current=view!
        await (view!.open as (r:Request)=>unknown)(request)
      }catch(e){fail(e)}
    })()
    return()=>{alive=false;view?.close();if(guard.current===view)guard.current=null}
  },[kind,request,products,guard])
  return <><ErrorNotice message={error}/>{kind==='plugins'&&<template id="plugin-admin-template" dangerouslySetInnerHTML={{__html:pluginTemplate}}/>}<section id={kind} aria-label={kind==='plugins'?'插件管理':'默认图层树'} className="legacy-admin" ref={root}/></>
}
