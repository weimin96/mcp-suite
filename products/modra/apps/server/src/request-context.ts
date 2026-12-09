import {AsyncLocalStorage} from 'node:async_hooks';

export const DEFAULT_SPACE_ID='default';

const spaceContext=new AsyncLocalStorage<string>();

export function currentSpaceId(){
  return spaceContext.getStore()??DEFAULT_SPACE_ID;
}

export function runInSpace<T>(spaceId:string,callback:()=>T):T{
  return spaceContext.run(spaceId,callback);
}

export function scopedEventName(spaceId:string,event:string){
  return spaceId===DEFAULT_SPACE_ID?event:`${spaceId}:${event}`;
}
