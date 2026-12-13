// Node-only, opt-in OTLP/HTTP transport. No global instrumentation, global
// exporters or ambient URLs. The independent SDK compiles this same source.
import {request} from 'node:http';
import {createHmac,randomBytes,timingSafeEqual} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {TraceQueue} from './plugin-otlp-queue.js';
export {TraceQueue};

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

const profiles={
  gateway:['mcp-suite-control-plane','mcp-suite.gateway'],
  client:['mcp-suite-control-plane','mcp-suite.runner-client'],
  runner:['mcp-suite-runner','mcp-suite.runner'],
  product:['mcp-suite-product','mcp-suite.product'],
} as const;

export class LoopbackOtlp<Event> {
  private readonly endpoint?:URL;
  private readonly configured:boolean;
  private readonly queue=new TraceQueue<Event>(batch=>this.send(batch));
  constructor(value:string|undefined,private readonly profile:keyof typeof profiles,
    private readonly encode:(event:Event)=>object){
    this.configured=!!value;
    // Only an explicitly configured numeric loopback collector is eligible.
    if(typeof value==='string'&&/^http:\/\/(?:127\.0\.0\.1|\[::1\]):[1-9]\d{0,4}\/v1\/traces$/.test(value)&&URL.canParse(value))this.endpoint=new URL(value);
  }
  get enabled(){return Boolean(this.endpoint);}
  append(event:Event){if(this.enabled)this.queue.push(event);}
  status(){
    const counters=this.queue.status();
    return {...counters,mode:this.enabled?'loopback':this.configured?'invalid':'off',degraded:(this.configured&&!this.enabled)||counters.degraded};
  }
  close(){return this.queue.close();}

  private async send(batch:Event[]){
    if(!this.endpoint)return 0;
    const [service,name]=profiles[this.profile];
    const body=JSON.stringify({resourceSpans:[{resource:{attributes:[{key:'service.name',value:{stringValue:service}}]},
      scopeSpans:[{scope:{name},spans:batch.map(this.encode)}]}]});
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

const methods=new Set(['daemon','apply','stop','sample','logs','volumes','checkpoint','importOffline']);
const nonzero=(s:string)=>!/^0+$/.test(s);
function randomHex(bytes:number){
  let value:string;
  do{value=randomBytes(bytes).toString('hex');}while(!nonzero(value));
  return value;
}

// These services speak only version 00 with the sampled bit set. Do not
// promote arbitrary incoming payload fields, tracestate or baggage to OTLP.
function parseParent(header:unknown){
  if(typeof header!=='string'||header.length!==55)return;
  const parts=/^00-([0-9a-f]{32})-([0-9a-f]{16})-01$/.exec(header);
  if(parts&&nonzero(parts[1])&&nonzero(parts[2]))return {traceId:parts[1],parentSpanId:parts[2]};
}
type Boundary='runner'|'client'|'product';
type Operation={traceId:string;spanId:string;parentSpanId?:string;kind:2|3;name:string;start:bigint;elapsed:bigint;failed:boolean};
function encode({traceId,spanId,parentSpanId,kind,name,start,elapsed,failed}:Operation){
  return {traceId,spanId,parentSpanId,flags:1,kind,name,startTimeUnixNano:String(start),
    endTimeUnixNano:String(start+elapsed),status:{code:failed?2:0}};
}

/** A fixed-cardinality span. Neither arguments, HTTP headers nor business
 * errors can be attached. The consumer authenticates its own boundary first. */
export class BoundaryTraces {
  private readonly sink:LoopbackOtlp<Operation>;
  constructor(endpoint:string|undefined,private readonly boundary:Boundary){
    this.sink=new LoopbackOtlp(endpoint,boundary,encode);
  }
  get enabled(){return this.sink.enabled;}
  status(){return this.sink.status();}
  close(){return this.sink.close();}
  start(method:unknown,header?:unknown,requestId?:unknown){
    if(!this.enabled)return;
    const client=this.boundary==='client',product=this.boundary==='product';
    if(!product&&(typeof method!=='string'||!methods.has(method)))return;
    const parent=client?undefined:parseParent(header);
    if(!client&&!parent)return;
    if(product&&(typeof requestId!=='string'||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(requestId)||
      requestId.replaceAll('-','')!==parent?.traceId))return;
    const traceId=parent?.traceId??randomHex(16),spanId=randomHex(8);
    const start=BigInt(Date.now())*1_000_000n,clock=process.hrtime.bigint();
    const name=product?'mcp.product.request':'mcp.runner.'+method;
    let finished=false;
    return {
      traceparent:'00-'+traceId+'-'+spanId+'-01',
      finish:(failed=false)=>{
        if(finished)return;
        finished=true;
        this.sink.append({traceId,spanId,parentSpanId:parent?.parentSpanId,kind:client?3:2,
          name,start,elapsed:process.hrtime.bigint()-clock,failed});
      },
    };
  }
}

// Detached MAC: bind telemetry to this exact, already signed scoped request.
// This proof never authorizes a request and cannot be used as a bearer.
export function scopedTraceBinding(secret:string,bearer:string,parent:string){
  return createHmac('sha256',Buffer.from(secret,'hex')).update('mcp-suite/trace-v1\0')
    .update(bearer).update('\0').update(parent).digest('hex');
}
export function validTraceBinding(secret:string,bearer:string,parent:unknown,proof:unknown){
  return typeof parent==='string'&&Boolean(parseParent(parent))&&typeof proof==='string'&&
    /^[a-f0-9]{64}$/.test(proof)&&timingSafeEqual(Buffer.from(proof),Buffer.from(scopedTraceBinding(secret,bearer,parent)));
}
