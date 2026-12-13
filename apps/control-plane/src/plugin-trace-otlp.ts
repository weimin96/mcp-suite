import {request} from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';
import type {TraceEntry} from './plugin-gateway-trace.js';
import {TraceQueue} from './plugin-trace-queue.js';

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

type Reply={accepted:number}|{retryAfterMs:number};
function post(endpoint:URL,body:string,count:number,signal:AbortSignal){
  return new Promise<Reply>((resolve,reject)=>{
    // No redirects, ambient proxy or inherited application headers.
    const req=request(endpoint,{method:'POST',agent:false,signal,headers:{'Content-Type':'application/json',
      'Content-Length':Buffer.byteLength(body)}},res=>{
      res.on('error',reject);
      const status=res.statusCode??0;
      if(status!==200){
        const after=res.headers['retry-after'];
        const retryAfterMs=after===undefined?0:/^\d+$/.test(after)?Number(after)*1000:Date.parse(after)-Date.now();
        resolve([429,502,503,504].includes(status)?{retryAfterMs}:{accepted:0});
        res.destroy();
        return;
      }
      const parts:Buffer[]=[];
      let bytes=0;
      res.on('data',(part:Buffer)=>{
        bytes+=part.length;
        if(bytes>8192){resolve({accepted:0});res.destroy();return;}
        parts.push(part);
      });
      res.once('end',()=>{
        try{
          if(res.headers['content-type']?.split(';')[0].trim().toLowerCase()!=='application/json')throw Error();
          const data=JSON.parse(Buffer.concat(parts).toString('utf8'));
          const partial=data?.partialSuccess;
          if(!data||typeof data!=='object'||Array.isArray(data)||
            partial!==undefined&&(!partial||typeof partial!=='object'||Array.isArray(partial)))throw Error();
          const rejected=partial?.rejectedSpans??'0';
          if((typeof rejected!=='string'&&typeof rejected!=='number')||
            !/^[0-9]+$/.test(String(rejected))||Number(rejected)>count)throw Error();
          resolve({accepted:count-Number(rejected)});
        }catch{resolve({accepted:0});}
      });
    });
    req.once('error',reject);
    req.end(body);
  });
}

export class TraceExporter {
  private readonly endpoint?:URL;
  private readonly queue=new TraceQueue<Event>(batch=>this.send(batch));
  constructor(value:string){
    // Only an explicitly configured numeric loopback collector is eligible.
    if(/^http:\/\/(?:127\.0\.0\.1|\[::1\]):[1-9]\d{0,4}\/v1\/traces$/.test(value)&&URL.canParse(value))this.endpoint=new URL(value);
  }
  get enabled(){return Boolean(this.endpoint);}
  append(entry:TraceEntry,spanId:string){this.queue.push({entry,spanId});}
  status(){
    const counters=this.queue.status();
    return {...counters,mode:this.enabled?'loopback':'invalid',degraded:!this.enabled||counters.degraded};
  }
  close(){return this.queue.close();}

  private async send(batch:Event[]){
    if(!this.endpoint)return 0;
    const body=JSON.stringify({resourceSpans:[{resource:{attributes:attributes({'service.name':'mcp-suite-control-plane'})},
      scopeSpans:[{scope:{name:'mcp-suite.gateway'},spans:batch.map(span)}]}]});
    const signal=AbortSignal.timeout(1200);
    for(let attempt=0;attempt<2;attempt++){
      const reply=await post(this.endpoint,body,batch.length,signal).catch(()=>({retryAfterMs:0}));
      if('accepted' in reply)return reply.accepted;
      if(attempt||signal.aborted||!Number.isFinite(reply.retryAfterMs)||reply.retryAfterMs>800)break;
      await delay(Math.max(reply.retryAfterMs,150+Math.random()*100),undefined,{signal});
    }
    return 0;
  }
}
