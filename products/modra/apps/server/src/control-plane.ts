import {createHash,timingSafeEqual} from 'node:crypto';
import type {MapProduct,RuntimeSummary} from '@mcp-suite/control-contracts';
import type {ApiKeyRepository} from './api-keys.js';

const mapProducts=['cesium','openlayers'] as const;
const digest=(text:string)=>createHash('sha256').update(text).digest();
type Adapter={token?:string;statusUrl?:URL};
export class ControlPlane{
  private readonly adapters:Record<MapProduct,Adapter>;
  private readonly lastActivity:Partial<Record<MapProduct,string>>={};
  readonly configured:boolean;

  constructor(env:NodeJS.ProcessEnv,private readonly keys:ApiKeyRepository){
    const reserved=[env.MODRA_ADMIN_TOKEN,env.MODRA_API_TOKEN,env.MODRA_SESSION_SECRET].filter(Boolean) as string[];
    const read=(product:MapProduct):Adapter=>{
      const prefix='MCP_CONTROL_'+product.toUpperCase();
      const token=env[prefix+'_TOKEN']||undefined;
      if(token){
        if(!/^[!-~]{24,4096}$/.test(token)||reserved.includes(token))throw new Error(prefix+'_TOKEN 必须是独立的强凭据');
        reserved.push(token);
      }
      const raw=env[prefix+'_URL'];
      if(!raw)return {token};
      let url:URL;
      try{url=new URL(raw);}catch{throw new Error(prefix+'_URL 不是有效的 Runtime 地址');}
      if(!['https:','http:'].includes(url.protocol)||url.username||url.password||url.search||url.hash)
        throw new Error(prefix+'_URL 必须是无凭据的 HTTP(S) Runtime 地址');
      url.pathname=url.pathname.replace(/\/$/,'')+'/api/control/v1/status';
      return {token,statusUrl:url};
    };
    this.adapters={cesium:read('cesium'),openlayers:read('openlayers')};
    this.configured=Object.values(this.adapters).some(a=>Boolean(a.token||a.statusUrl));
    if(this.configured&&(!env.MODRA_ADMIN_TOKEN||env.MODRA_ADMIN_TOKEN===env.MODRA_API_TOKEN))
      throw new Error('统一管理必须设置独立的 MODRA_ADMIN_TOKEN');
  }

  authorize(product:MapProduct,authorization:string|undefined,apiKey:unknown):
    {status:200;spaceId:string}|{status:401|403|503}{
    const expected=this.adapters[product].token;
    if(!expected)return {status:503};
    if(!authorization||!timingSafeEqual(digest(authorization),digest('Bearer '+expected)))return {status:401};
    if(typeof apiKey!=='string'||!apiKey.startsWith('mcpctl_'))return {status:403};
    const key=this.keys.authenticate(apiKey,product);
    if(!key)return {status:403};
    this.lastActivity[product]=new Date().toISOString();
    return {status:200,spaceId:key.spaceId};
  }

  async summaries(lastModraActivity:string|null):Promise<RuntimeSummary[]>{
    const maps=await Promise.all(mapProducts.map(async(product):Promise<RuntimeSummary>=>{
      const {token,statusUrl}=this.adapters[product];
      const base={product,lastApiActivityAt:this.lastActivity[product]??null,viewerReady:null,viewerConnected:null};
      if(!token||!statusUrl)return {...base,state:'unconfigured'};
      try{
        const response=await fetch(statusUrl,{headers:{Authorization:'Bearer '+token},
          redirect:'error',signal:AbortSignal.timeout(2000)});
        if(!response.ok){await response.body?.cancel();return {...base,state:'unavailable'};}
        // Never expose a downstream body or raw session list to the admin UI.
        const data=await readSummary(response);
        const connected=data.viewerConnected,ready=data.viewerReady;
        if(data.product!==product||typeof connected!=='number'||typeof ready!=='number'||
          !Number.isSafeInteger(connected)||!Number.isSafeInteger(ready)||ready<0||connected<ready)
          return {...base,state:'unavailable'};
        return {...base,state:'reachable',viewerConnected:connected,viewerReady:ready};
      }catch{return {...base,state:'unavailable'};}
    }));
    return [{product:'modra',state:'reachable',lastApiActivityAt:lastModraActivity,
      viewerConnected:null,viewerReady:null},...maps];
  }
}


// A status endpoint only needs three fields. Bound both declared and streamed
// sizes; do not parse or log arbitrary bodies returned by a misrouted service.
async function readSummary(response:Response):Promise<Record<string,unknown>>{
  const limit=4096;
  if(!response.body||Number(response.headers.get('content-length'))>limit){
    await response.body?.cancel();throw new Error('Invalid runtime summary');
  }
  const reader=response.body.getReader(),chunks:Uint8Array[]=[];
  let size=0;
  try{
    for(;;){
      const {done,value}=await reader.read();if(done)break;
      if((size+=value.length)>limit){await reader.cancel();throw new Error('Invalid runtime summary');}
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }finally{reader.releaseLock();}
}
