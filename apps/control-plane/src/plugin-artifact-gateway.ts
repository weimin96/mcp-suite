import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import type {Request,Response} from 'express';
import type {PluginManifest} from '@mcp-suite/control-contracts/plugin-manifest';
import {Fault} from './model.js';
import {discard,type Target} from './plugin-gateway-transport.js';

const MAX_BYTES=64*1024*1024;
const mimeTypes=new Set([
  'application/pdf','application/zip','application/octet-stream','application/json','text/plain','text/csv',
  'image/png','image/jpeg','image/webp','model/gltf-binary',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
]);
export async function downloadArtifact(req:Request,res:Response,contract:NonNullable<PluginManifest['artifacts']>,target:Target,check:()=>Promise<Target>){
  const file=req.params.file,key=req.get('x-mcp-artifact-key');
  if(typeof file!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,159}$/.test(file)||file.includes('..')||!key||!/^[A-Za-z0-9_-]{24,128}$/.test(key))throw new Fault(400,'无效的制品名称或取件凭据');
  if(Object.keys(req.query).length)throw new Fault(400,'制品下载不接受查询参数');
  const url=new URL(contract.path+'/'+encodeURIComponent(file),target.url);
  const headers=new Headers({accept:'application/octet-stream'});
  headers.set(contract.keyHeader??'x-mcp-artifact-key',key);
  if(target.token)headers.set('authorization','Bearer '+target.token);
  const abort=new AbortController(),onClose=()=>{if(!res.writableFinished)abort.abort();};
  res.once('close',onClose);
  const signal=AbortSignal.any([abort.signal,AbortSignal.timeout(60000)]);
  let response:globalThis.Response|undefined;
  try{
    try{response=await fetch(url,{headers,redirect:'error',signal});}
    catch{throw new Fault(signal.aborted?504:502,'无法读取插件制品');}
    if(response.status===404||response.status===401||response.status===403)throw new Fault(404,'制品不存在或取件凭据无效');
    if(response.status!==200||!response.body)throw new Fault(502,'上游制品响应无效');
    if(response.headers.has('content-length')&&Number(response.headers.get('content-length'))>MAX_BYTES)throw new Fault(413,'制品超过下载大小限制');
    if((await check()).identity!==target.identity)throw new Fault(503,'插件运行状态已变更');
    const mime=response.headers.get('content-type')?.split(';')[0].toLowerCase()??'';
    res.set({'Content-Type':mimeTypes.has(mime)?mime:'application/octet-stream','Content-Disposition':'attachment; filename="'+file+'"','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'; sandbox; frame-ancestors 'none'"});
    const stream=Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]);
    await pipeline(stream,async function*(chunks){
      let bytes=0;
      for await(const chunk of chunks){bytes+=chunk.length;if(bytes>MAX_BYTES)throw new Fault(413,'制品超过下载大小限制');yield chunk;}
    },res,{signal});
  }finally{res.off('close',onClose);if(response)discard(response);}
}
