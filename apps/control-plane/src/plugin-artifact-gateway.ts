import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import type {Request,Response} from 'express';
import type {PluginManifest} from '@mcp-suite/control-contracts/plugin-manifest';
import {Fault} from './model.js';
import {discard,setTraceHeaders,type Target} from './plugin-gateway-transport.js';
import type {GatewayTrace} from './plugin-gateway-trace.js';

const MAX_BYTES=64*1024*1024;
const mimeTypes=new Set([
  'application/pdf','application/zip','application/octet-stream','application/json','application/geo+json','text/plain','text/csv',
  'image/png','image/jpeg','image/webp','model/gltf-binary',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
]);
export function artifactHeaders(file:string,mime:string) {
  return {'Content-Type':mimeTypes.has(mime)?mime:'application/octet-stream','Content-Disposition':'attachment; filename="'+file+'"','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'; sandbox; frame-ancestors 'none'"};
}
export function pickup(file:unknown,key:unknown){
  if(typeof file!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,159}$/.test(file)||file.includes('..')||typeof key!=='string'||!/^[A-Za-z0-9_-]{24,128}$/.test(key))
    throw new Fault(400,'无效的制品名称或取件凭据');
  return {file,key};
}
// Bound how much data can flow between two permission/generation checks,
// including across a slow or back-pressured connection. The initial admission
// is checked separately so short downloads require no per-chunk database calls.
export async function* revalidateChunks(chunks:AsyncIterable<Buffer>|Buffer[],check:()=>Promise<void>){
  let next=performance.now()+1_000,bytes=0;
  for await(const chunk of chunks){
    bytes+=chunk.length;
    if(bytes>=1024*1024||performance.now()>=next){
      await check();
      bytes=0;next=performance.now()+1_000;
    }
    yield chunk;
  }
}
type Source = {contract:NonNullable<PluginManifest['artifacts']>; target:Target; check:()=>Promise<Target>;
  file:string; key:string; signal:AbortSignal; spaceId?:string;traceId?:string};

// A v1 reference requires the actual producer to attest its Space. The original
// download path keeps its streaming semantics and does not require this opt-in.
export async function withArtifact<T>({contract,target,check,file,key,signal,spaceId,traceId}:Source,
                                     consume:(mime:string,chunks:AsyncIterable<Buffer>)=>Promise<T>){
  pickup(file,key);
  const url=new URL(contract.path+'/'+encodeURIComponent(file),target.url);
  const headers=new Headers({accept:'application/octet-stream'});
  setTraceHeaders(headers,target,traceId);
  headers.set(contract.keyHeader??'x-mcp-artifact-key',key);
  if(target.token)headers.set('authorization','Bearer '+target.token);
  let response:globalThis.Response|undefined;
  try{
    try{response=await fetch(url,{headers,redirect:'error',signal});}
    catch{throw new Fault(signal.aborted?504:502,'无法读取插件制品');}
    if(response.status===404||response.status===401||response.status===403)throw new Fault(404,'制品不存在或取件凭据无效');
    if(response.status!==200||!response.body)throw new Fault(502,'上游制品响应无效');
    if(spaceId!==undefined&&response.headers.get('x-mcp-artifact-space')!==spaceId)throw new Fault(403,'制品所属空间未通过验证');
    if(response.headers.has('content-length')&&Number(response.headers.get('content-length'))>MAX_BYTES)throw new Fault(413,'制品超过下载大小限制');
    const current=async()=>{if((await check()).identity!==target.identity)throw new Fault(503,'插件运行状态已变更');};
    await current();
    const mime=response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()??'';
    const stream=Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]);
    async function* bounded(){
      let bytes=0;
      for await(const chunk of stream){bytes+=chunk.length;if(bytes>MAX_BYTES)throw new Fault(413,'制品超过下载大小限制');yield chunk as Buffer;}
    }
    try{return await consume(mime,revalidateChunks(bounded(),current));}finally{stream.destroy();}
  }finally{if(response)discard(response);}
}
export async function downloadArtifact(req:Request,res:Response,contract:NonNullable<PluginManifest['artifacts']>,target:Target,check:()=>Promise<Target>,trace?:GatewayTrace){
  const {file,key}=pickup(req.params.file,req.get('x-mcp-artifact-key'));
  if(Object.keys(req.query).length)throw new Fault(400,'制品下载不接受查询参数');
  const abort=new AbortController(),onClose=()=>{if(!res.writableFinished)abort.abort();};
  res.once('close',onClose);
  const signal=AbortSignal.any([abort.signal,AbortSignal.timeout(60000)]);
  try{
    await withArtifact({contract,target,check,file,key,signal,traceId:trace?.id},async(mime,chunks)=>{
      res.set(artifactHeaders(file,mime));
      trace?.responding();
      await pipeline(chunks,res,{signal});
    });
  }catch(error){
    if(!res.headersSent&&!res.destroyed)throw error;
    // A partial download cannot be turned into a JSON error response.
    res.destroy();
  }finally{res.off('close',onClose);}
}
