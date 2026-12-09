import {randomUUID} from 'node:crypto';

export type ActivityKind='http'|'connection'|'tool';
export type ActiveActivity={id:string;kind:ActivityKind;label:string;projectId?:string;startedAt:string};
export type ModelPreviewRef={projectId:string;previewId:string;baseRevision:number;createdAt:string};
export type MonitorSnapshot={
  lastSeenAt:string|null;totalRequests:number;completedRequests:number;failedRequests:number;
  averageRequestMs:number|null;totalToolCalls:number;completedToolCalls:number;
  failedToolCalls:number;averageToolMs:number|null;
  activeRequests:ActiveActivity[];activeConnections:ActiveActivity[];previews:ModelPreviewRef[];
};
type Counters={lastSeenAt:string|null;totalRequests:number;completedRequests:number;
  failedRequests:number;requestDurationMs:number;totalToolCalls:number;
  completedToolCalls:number;failedToolCalls:number;toolDurationMs:number;
  active:Map<string,ActiveActivity>;previews:Map<string,ModelPreviewRef>};
const emptyCounters=():Counters=>({lastSeenAt:null,totalRequests:0,completedRequests:0,
  failedRequests:0,requestDurationMs:0,totalToolCalls:0,completedToolCalls:0,
  failedToolCalls:0,toolDurationMs:0,active:new Map(),previews:new Map()});

/** Process-local telemetry. Prompts, tool arguments and model contents are never retained. */
export class RuntimeMonitor{
  readonly startedAt=new Date().toISOString();
  private readonly spaces=new Map<string,Counters>();
  private state(spaceId:string){
    let state=this.spaces.get(spaceId);
    if(!state){state=emptyCounters();this.spaces.set(spaceId,state);}
    return state;
  }
  private touch(state:Counters){state.lastSeenAt=new Date().toISOString();}
  beginProtocol(spaceId:string){
    const state=this.state(spaceId);state.totalRequests++;this.touch(state);
    const started=Date.now();let finished=false;
    return (success:boolean)=>{
      if(finished)return;finished=true;
      state.completedRequests++;
      state.requestDurationMs+=Math.max(0,Date.now()-started);
      if(!success)state.failedRequests++;
    };
  }
  beginHttp(spaceId:string,input:{kind:'http'|'connection';label:string;projectId?:string}){
    const state=this.state(spaceId);this.touch(state);
    if(input.kind==='http')state.totalRequests++;
    return this.begin(state,{...input,id:randomUUID(),startedAt:state.lastSeenAt!},
      input.kind==='connection'?'connection':'request');
  }
  beginTool(spaceId:string,input:{label:string;projectId?:string}){
    const state=this.state(spaceId);state.totalToolCalls++;this.touch(state);
    return this.begin(state,{...input,kind:'tool',id:randomUUID(),startedAt:state.lastSeenAt!},'tool');
  }
  recordPreview(spaceId:string,projectId:string,previewId:string,baseRevision:number){
    const state=this.state(spaceId);
    state.previews.set(projectId,{projectId,previewId,baseRevision,createdAt:new Date().toISOString()});
  }
  clearPreview(spaceId:string,projectId:string,previewId?:string){
    const state=this.spaces.get(spaceId);
    const current=state?.previews.get(projectId);
    if(current&&(!previewId||current.previewId===previewId))state!.previews.delete(projectId);
  }
  private begin(state:Counters,activity:ActiveActivity,metric:'request'|'tool'|'connection'){
    state.active.set(activity.id,activity);const started=Date.now();let finished=false;
    return (success:boolean)=>{
      if(finished)return;finished=true;state.active.delete(activity.id);
      const duration=Math.max(0,Date.now()-started);
      if(metric==='connection')return;
      if(metric==='request'){
        state.completedRequests++;state.requestDurationMs+=duration;
        if(!success)state.failedRequests++;
      }else{
        state.completedToolCalls++;state.toolDurationMs+=duration;
        if(!success)state.failedToolCalls++;
      }
    };
  }
  snapshot(spaceId:string):MonitorSnapshot{
    const state=this.spaces.get(spaceId);
    if(!state)return {lastSeenAt:null,totalRequests:0,completedRequests:0,failedRequests:0,
      averageRequestMs:null,totalToolCalls:0,completedToolCalls:0,failedToolCalls:0,
      averageToolMs:null,activeRequests:[],activeConnections:[],previews:[]};
    const active=[...state.active.values()];
    const previews=[...state.previews.values()].filter(preview=>
      Date.now()-Date.parse(preview.createdAt)<=20*60*1000);
    for(const [projectId,preview] of state.previews){
      if(Date.now()-Date.parse(preview.createdAt)>20*60*1000)state.previews.delete(projectId);
    }
    return {lastSeenAt:state.lastSeenAt,totalRequests:state.totalRequests,
      completedRequests:state.completedRequests,failedRequests:state.failedRequests,
      averageRequestMs:state.completedRequests?Math.round(state.requestDurationMs/state.completedRequests):null,
      totalToolCalls:state.totalToolCalls,completedToolCalls:state.completedToolCalls,
      failedToolCalls:state.failedToolCalls,
      averageToolMs:state.completedToolCalls?Math.round(state.toolDurationMs/state.completedToolCalls):null,
      activeRequests:active.filter(item=>item.kind!=='connection'),
      activeConnections:active.filter(item=>item.kind==='connection'),previews};
  }
}
