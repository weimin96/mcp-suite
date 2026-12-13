import {request} from 'node:http';

const BATCH=64,MAX_UNIQUE=1024,MAX_RESPONSE=8*1024*1024;
type Failure='disabled'|'invalid_config'|'capacity'|'busy'|'timeout'|'unavailable'|'invalid_response'|'scope_changed';
export type Retrieval={similarities:number[];minimum:number}|{reason:Failure};

function vectors(value:unknown,model:string,count:number){
  const result=value as {model?:unknown;data?:{index:number;embedding:number[]}[]};
  if(!result||result.model!==undefined&&result.model!==model||!Array.isArray(result.data)||result.data.length!==count)return;
  const rows:number[][]=[];
  for(const row of result.data){
    if(!row||!Number.isInteger(row.index)||row.index<0||row.index>=count||rows[row.index])return;
    const vector=row.embedding;
    if(!Array.isArray(vector)||vector.length<2||vector.length>4096||!vector.every(Number.isFinite))return;
    let norm=0;
    for(const v of vector)norm+=v*v;
    norm=Math.sqrt(norm);
    if(!Number.isFinite(norm)||norm===0)return;
    rows[row.index]=vector.map(v=>v/norm);
  }
  return rows;
}

// Fixed local HTTP transport: no redirects, inherited authorization, ambient
// proxies or per-user endpoint overrides. Only search text and visible labels.
async function embed(endpoint:URL,model:string,input:string[],signal:AbortSignal){
  const body=JSON.stringify({input,model,encoding_format:'float'});
  return new Promise<number[][]|undefined>((resolve,reject)=>{
    const req=request(endpoint,{method:'POST',signal,agent:false,headers:{
      'content-type':'application/json','content-length':Buffer.byteLength(body),accept:'application/json',
    }},res=>{
      res.on('error',reject);
      if(res.statusCode!==200){reject(Error());res.destroy();return;}
      if(res.headers['content-type']?.split(';')[0].trim().toLowerCase()!=='application/json'){
        resolve(undefined);res.destroy();return;
      }
      const chunks:Buffer[]=[];
      let bytes=0;
      res.on('data',(chunk:Buffer)=>{
        bytes+=chunk.length;
        if(bytes>MAX_RESPONSE){resolve(undefined);res.destroy();return;}
        chunks.push(chunk);
      });
      res.on('end',()=>{
        try{resolve(vectors(JSON.parse(Buffer.concat(chunks).toString('utf8')),model,input.length));}
        catch{resolve(undefined);}
      });
    });
    req.on('error',reject);
    req.end(body);
  });
}

export function discoveryModel(env:NodeJS.ProcessEnv){
  const raw=env.MCP_CONTROL_DISCOVERY_EMBEDDINGS;
  const model=env.MCP_CONTROL_DISCOVERY_MODEL;
  const minimum=env.MCP_CONTROL_DISCOVERY_MIN_COSINE??'0.60';
  if(!raw&&!model&&env.MCP_CONTROL_DISCOVERY_MIN_COSINE===undefined)return;
  if(!raw||!/^http:\/\/(?:127\.0\.0\.1|\[::1\]):[1-9]\d{0,4}\/v1\/embeddings$/.test(raw)||!URL.canParse(raw)||
    !model||!/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,127}$/.test(model)||!/^0\.\d{1,4}$/.test(minimum)||Number(minimum)<=0)
    return async():Promise<Retrieval>=>({reason:'invalid_config'});
  const endpoint=new URL(raw);
  let active=0;
  return async(query:string,documents:string[],signal:AbortSignal,stillAllowed:()=>Promise<boolean>):Promise<Retrieval>=>{
    const unique=[...new Set(documents)];
    if(unique.length>MAX_UNIQUE)return {reason:'capacity'};
    if(active>=2)return {reason:'busy'};
    active++;
    try{
      const deadline=AbortSignal.any([signal,AbortSignal.timeout(6000)]);
      const input=[query,...unique],scores=new Map<string,number>();
      let queryVector:number[]|undefined;
      for(let i=0;i<input.length;i+=BATCH){
        // Authorization errors must escape. Only model failures may fall back.
        if(!await stillAllowed())return {reason:'scope_changed'};
        if(deadline.aborted)return {reason:'timeout'};
        let rows;
        try{rows=await embed(endpoint,model,input.slice(i,i+BATCH),deadline);}
        catch{return {reason:deadline.aborted?'timeout':'unavailable'};}
        if(!rows)return {reason:'invalid_response'};
        queryVector??=rows[0];
        for(const [j,vector] of rows.entries()){
          if(i+j===0)continue;
          if(vector.length!==queryVector.length)return {reason:'invalid_response'};
          let score=0;
          for(let k=0;k<vector.length;k++)score+=vector[k]*queryVector[k];
          scores.set(input[i+j],Math.max(-1,Math.min(1,score)));
        }
      }
      if(deadline.aborted)return {reason:'timeout'};
      return {similarities:documents.map(text=>scores.get(text)!),minimum:Number(minimum)};
    }finally{active--;}
  };
}
export type DiscoveryModel=ReturnType<typeof discoveryModel>;
