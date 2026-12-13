import type {Controller,Detail,Request} from './types'
import {latestRead} from './latest-read.js';
import {pluginClient} from './api.js';

export const isConflict=(error:unknown)=>!!error&&typeof error==='object'&&'status' in error&&(error.status===412||error.status===428);

// Transient reads belong to one page or one selected registration. Mutation
// ownership survives an A -> B -> A selection cycle until the first task settles.
export function pluginSession(request:Request):Controller{
  const controller=new AbortController();
  const pending=new Set<string>();
  const state:Controller={
    api:pluginClient(request,controller.signal),records:[],reads:new Map(),
    active:detail=>!controller.signal.aborted&&(!detail||state.detail===detail&&!detail.controller.signal.aborted),
    read(name,detail){
      const slots=(detail??state).reads;
      if(!slots.has(name))slots.set(name,{});
      return latestRead(slots.get(name)!,()=>state.active(detail));
    },
    cancelRead(name,detail){
      const slots=(detail??state).reads;const slot=slots.get(name);slot?.read?.abort();slots.delete(name);
    },
    select(record,fields={}){
      state.clear();
      const controller=new AbortController();
      const detail:Detail={...fields,id:record.manifest.id,record,controller,reads:new Map(),
        grantTargets:new Map(state.records.map(item=>[item.manifest.id,item])),
        api:state.api.plugin(record,controller.signal)};
      state.detail=detail;
      return detail;
    },
    dirty:()=>!!state.detail?.dirty?.(),
    canLeave:()=>!state.dirty()||confirm('配置尚未保存，放弃修改？'),
    clear(){
      const detail=state.detail;
      state.detail=undefined;
      detail?.controller.abort();
    },
    conflict(detail){
      if(!state.active(detail))return;
      detail.stale=true;
      detail.controller.abort();
      detail.showConflict?.();
    },
    async transaction<T>(detail:Detail,task:()=>Promise<T>){
      if(!state.active(detail))return;
      if(pending.has(detail.id))throw Error('该插件有操作正在执行，请稍后再试');
      pending.add(detail.id);
      detail.busy?.(true);
      try{return await task();}
      catch(error){
        if(isConflict(error))state.conflict(detail);
        throw error;
      }finally{
        pending.delete(detail.id);
        if(state.detail?.id===detail.id)state.detail.busy?.(false);
      }
    },
    close(){
      controller.abort();
      state.clear();
    },
  };
  return state;
}
