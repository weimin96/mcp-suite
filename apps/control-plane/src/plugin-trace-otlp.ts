import {LoopbackOtlp} from '@mcp-suite/control-contracts/plugin-otlp';
import type {TraceEntry} from './plugin-gateway-trace.js';

type Event={entry:TraceEntry;spanId:string};

function attributes(values:Record<string,string|number>){
  return Object.entries(values).map(([key,value])=>({key,value:typeof value==='string'
    ?{stringValue:value}:key.endsWith('.duration_ms')?{doubleValue:value}:{intValue:String(value)}}));
}

// Export one real gateway SERVER span. Cumulative timings can overlap; they
// aren't child spans. Plugin IDs, versions and fingerprints stay on the host.
function span({entry,spanId}:Event){
  const start=BigInt(Date.parse(entry.startedAt))*1_000_000n;
  const values:Record<string,string|number>={
    'mcp.gateway.route':entry.route,'mcp.gateway.method':entry.method,'mcp.gateway.outcome':entry.status,
    'mcp.gateway.plugin_count':entry.plugins.length,
    'mcp.gateway.dispatches':entry.plugins.reduce((count,p)=>count+p.toolDispatches,0),
  };
  if(entry.httpStatus)values['http.response.status_code']=entry.httpStatus;
  for(const stage of entry.stages){
    const prefix='mcp.gateway.'+stage.stage;
    values[prefix+'.duration_ms']=stage.durationMs;
    values[prefix+'.count']=stage.count;
    values[prefix+'.failures']=stage.failures;
  }
  return {traceId:entry.traceId.replaceAll('-',''),spanId,flags:1,kind:2,name:'mcp.gateway.'+entry.route,
    startTimeUnixNano:String(start),endTimeUnixNano:String(start+BigInt(Math.round(entry.durationMs*1e6))),
    attributes:attributes(values),status:{code:['failed','upstream_error','tool_error'].includes(entry.status)?2:0}};
}

export class TraceExporter {
  private readonly sink:LoopbackOtlp<Event>;
  constructor(value:string){this.sink=new LoopbackOtlp(value,'gateway',span);}
  get enabled(){return this.sink.enabled;}
  append(entry:TraceEntry,spanId:string){this.sink.append({entry,spanId});}
  status(){return this.sink.status();}
  close(){return this.sink.close();}
}
