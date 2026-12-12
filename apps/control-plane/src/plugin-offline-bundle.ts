import {createHash,randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {open,mkdir,lstat,unlink,statfs,type FileHandle} from 'node:fs/promises';
import {isAbsolute,join} from 'node:path';
import type {IncomingMessage} from 'node:http';
import {MAX_OFFLINE_IMAGE_BYTES,type PluginRuntime} from '@mcp-suite/control-contracts/plugin-manifest';
import {parsePluginReleasePackage} from './plugin-release-package.js';
import {Fault} from './model.js';

const magic=Buffer.from('MCPBOX1\n');
const MAX_HEADER=256*1024;
export const MAX_OFFLINE_BUNDLE_BYTES=MAX_OFFLINE_IMAGE_BYTES+MAX_HEADER+12;
const slotPattern=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
type ContainerRuntime=Extract<PluginRuntime,{kind:'container'}>;
type OfflineRuntime=ContainerRuntime&{offlineImage:NonNullable<ContainerRuntime['offlineImage']>};
export type OfflineBundle={pkg:ReturnType<typeof parsePluginReleasePackage>;runtime:OfflineRuntime;offset:number;size:number};
let staging=false;

async function directory(root:string|undefined){
  if(!root||!isAbsolute(root))throw new Fault(503,'未配置离线插件暂存目录');
  await mkdir(root,{recursive:true,mode:0o700});
  const stat=await lstat(root);
  if(!stat.isDirectory()||(stat.mode&0o077)!==0||stat.uid!==process.getuid?.())throw new Fault(503,'离线插件暂存目录须为私有实际目录');
  return root;
}
async function exact(file:FileHandle,position:number,length:number){
  const data=Buffer.alloc(length);
  let read=0;
  while(read<length){
    const {bytesRead}=await file.read(data,read,length-read,position+read);
    if(!bytesRead)throw new Fault(400,'离线插件包不完整');
    read+=bytesRead;
  }
  return data;
}
export async function readOfflineBundle(file:FileHandle,trustedKeys?:string):Promise<OfflineBundle>{
  const stat=await file.stat();
  if(!stat.isFile()||stat.nlink!==1||stat.size<12||stat.size>MAX_OFFLINE_BUNDLE_BYTES)throw new Fault(400,'离线插件包大小或文件类型无效');
  const prefix=await exact(file,0,12);
  const length=prefix.readUInt32BE(8);
  if(!prefix.subarray(0,8).equals(magic)||length<2||length>MAX_HEADER||length+12>=stat.size)throw new Fault(400,'离线插件包头无效');
  let payload:unknown;
  try{payload=JSON.parse((await exact(file,12,length)).toString('utf8'));}catch{throw new Fault(400,'离线插件签名包头无效');}
  const pkg=parsePluginReleasePackage(payload,trustedKeys),runtime=pkg.manifest.runtime;
  if(runtime.kind!=='container'||!runtime.offlineImage)throw new Fault(400,'离线插件必须声明签名镜像合同');
  const offset=12+length,size=stat.size-offset;
  if(size!==runtime.offlineImage.bytes)throw new Fault(400,'离线镜像长度与签名合同不符');
  return {pkg,runtime:runtime as OfflineRuntime,offset,size};
}

export async function openOfflineBundle(root:string|undefined,slot:string){
  if(!slotPattern.test(slot))throw new Fault(400,'离线暂存编号无效');
  const dir=await directory(root);
  const file=await open(join(dir,slot+'.bundle'),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK).catch(()=>{throw new Fault(404,'离线暂存文件不存在');});
  try{const stat=await file.stat();if(!stat.isFile()||stat.nlink!==1||(stat.mode&0o077)!==0||stat.uid!==process.getuid?.())throw new Fault(400,'离线暂存文件权限无效');return file;}
  catch(error){await file.close();throw error;}
}

export async function stageOfflineBundle<T>(req:IncomingMessage,root:string|undefined,signal:AbortSignal,consume:(slot:string,file:FileHandle)=>Promise<T>){
  if(staging)throw new Fault(429,'另一个离线插件包正在导入');
  const contentLength=req.headers['content-length'];
  if(typeof contentLength!=='string'||!/^\d{1,10}$/.test(contentLength))throw new Fault(411,'离线插件上传需要 Content-Length');
  const length=Number(contentLength);
  if(length<12||length>MAX_OFFLINE_BUNDLE_BYTES)throw new Fault(413,'离线插件包超过大小限制');
  if(req.headers['content-encoding']!==undefined&&req.headers['content-encoding']!=='identity')throw new Fault(415,'不接受额外 HTTP 内容压缩');
  staging=true;
  let path:string|undefined,file:FileHandle|undefined;
  try{
    const dir=await directory(root),slot=randomUUID();
    const space=await statfs(dir,{bigint:true});
    if(space.bavail*space.bsize<BigInt(length+64*1024*1024))throw new Fault(503,'离线暂存目录可用磁盘空间不足');
    const candidate=join(dir,slot+'.bundle');
    file=await open(candidate,'wx+',0o600);path=candidate;
    let bytes=0;
    const abort=()=>req.destroy();
    const idle=()=>req.destroy(new Error('Offline upload idle timeout'));
    signal.throwIfAborted();
    const previousTimeout=req.socket.timeout??0;
    req.setTimeout(30_000,idle);
    signal.addEventListener('abort',abort,{once:true});
    try{
      for await(const chunk of req){
        signal.throwIfAborted();
        const buffer=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);
        if(bytes+buffer.length>length)throw new Fault(413,'离线插件上传超过声明长度');
        let written=0;
        while(written<buffer.length){
          const {bytesWritten}=await file.write(buffer,written,buffer.length-written,bytes+written);
          if(!bytesWritten)throw new Fault(503,'离线插件暂存写入中断');
          written+=bytesWritten;
        }
        bytes+=written;
      }
    }finally{signal.removeEventListener('abort',abort);req.off('timeout',idle);req.setTimeout(previousTimeout);}
    if(bytes!==length)throw new Fault(400,'离线插件上传长度不符');
    await file.sync();
    await file.chmod(0o400);
    return await consume(slot,file);
  }catch(error){
    if(error instanceof Fault)throw error;
    throw new Fault(503,signal.aborted?'离线插件上传或导入已取消':'离线插件暂存失败');
  }finally{
    await file?.close().catch(()=>{});
    if(path)await unlink(path).catch(()=>{});
    staging=false;
  }
}

// Only accept the single-image, tagless OCI archive emitted by Docker save
// --platform <platform> <image-id>. Never extract files onto the host.
const blobPath=/^blobs\/sha256\/[a-f0-9]{64}$/;
const digestPattern=/^sha256:[a-f0-9]{64}$/;
const obj=(v:unknown):Record<string,any>=>{
  if(!v||typeof v!=='object'||Array.isArray(v))throw new Fault(400,'离线镜像元数据无效');
  return v as Record<string,any>;
};
const invalid=()=>new Fault(400,'离线镜像必须为单镜像、无标签的 Docker OCI 归档');
export async function* offlineImageChunks(file:FileHandle,bundle:OfflineBundle,signal:AbortSignal){
  for(let position=bundle.offset;position<bundle.offset+bundle.size;){
    signal.throwIfAborted();
    const chunk=await exact(file,position,Math.min(256*1024,bundle.offset+bundle.size-position));
    position+=chunk.length;yield chunk;
  }
}
export async function verifyOfflineImage(file:FileHandle,bundle:OfflineBundle,signal:AbortSignal){
  const before=await file.stat({bigint:true}),end=bundle.offset+bundle.size;
  const hash=createHash('sha256');
  for await(const chunk of offlineImageChunks(file,bundle,signal))hash.update(chunk);
  if(hash.digest('hex')!==bundle.runtime.offlineImage.sha256)throw new Fault(400,'离线镜像 SHA-256 摘要不符');
  let pos=bundle.offset,ended=false;
  const entries=new Map<string,{position:number;size:number}>();
  const seen=new Set<string>();
  while(pos+512<=end){
    signal.throwIfAborted();
    const h=await exact(file,pos,512);pos+=512;
    if(h.every(n=>n===0)){
      if(end-pos<512||!(await exact(file,pos,512)).every(n=>n===0))throw invalid();
      // Only zero padding after the two end blocks (no hidden second archive).
      for(let p=pos;p<end;p+=65536)if(!(await exact(file,p,Math.min(65536,end-p))).every(n=>n===0))throw invalid();
      ended=true;break;
    }
    if(seen.size>=4096)throw invalid();
    const str=(a:number,b:number)=>h.subarray(a,b).toString('utf8').split('\0')[0]!;
    const name=str(0,100),prefix=str(345,500),sizeText=str(124,136).trim(),checkText=str(148,156).trim(),kind=h[156];
    if(prefix||!/^[0-7]+$/.test(sizeText)||!/^[0-7]+$/.test(checkText)||h.reduce((sum,n,i)=>sum+(i>=148&&i<156?32:n),0)!==parseInt(checkText,8)||seen.has(name))throw invalid();
    seen.add(name);
    const size=parseInt(sizeText,8);
    if(!Number.isSafeInteger(size)||size<0||pos+Math.ceil(size/512)*512>end)throw invalid();
    if(kind===53){
      if(size!==0||!['blobs/','blobs/sha256/'].includes(name))throw invalid();
    }else{
      if(kind!==0&&kind!==48||!['index.json','manifest.json','oci-layout'].includes(name)&&!blobPath.test(name))throw invalid();
      entries.set(name,{position:pos,size});
    }
    pos+=Math.ceil(size/512)*512;
  }
  if(!ended)throw invalid();
  const readJson=async(path:string,expected?:string)=>{
    const entry=entries.get(path);
    if(!entry||entry.size>1024*1024)throw invalid();
    const data=await exact(file,entry.position,entry.size);
    if(expected&&'sha256:'+createHash('sha256').update(data).digest('hex')!==expected)throw invalid();
    try{return JSON.parse(data.toString('utf8'));}catch{throw invalid();}
  };
  const legacy=await readJson('manifest.json');
  if(!Array.isArray(legacy)||legacy.length!==1)throw invalid();
  const item=obj(legacy[0]),index=obj(await readJson('index.json'));
  if(item.RepoTags!==null&&(!Array.isArray(item.RepoTags)||item.RepoTags.length!==0)||!Array.isArray(item.Layers)||!Array.isArray(index.manifests)||index.manifests.length!==1||index.schemaVersion!==2||index.annotations!==undefined)throw invalid();
  const descriptor=obj(index.manifests[0]);
  if(typeof descriptor.digest!=='string'||!digestPattern.test(descriptor.digest)||descriptor.urls!==undefined||descriptor.annotations!==undefined||descriptor.mediaType!=='application/vnd.oci.image.manifest.v1+json'&&descriptor.mediaType!=='application/vnd.docker.distribution.manifest.v2+json')throw invalid();
  const blob=(d:string)=>'blobs/sha256/'+d.slice(7);
  const manifest=obj(await readJson(blob(descriptor.digest),descriptor.digest)),config=obj(manifest.config);
  const imageId=bundle.runtime.offlineImage.configId;
  if(descriptor.digest!==bundle.runtime.image||entries.get(blob(descriptor.digest))?.size!==descriptor.size)throw invalid();
  if(manifest.schemaVersion!==2||config.urls!==undefined||config.digest!==imageId||entries.get(blob(imageId))?.size!==config.size||item.Config!==blob(imageId)||!Array.isArray(manifest.layers)||manifest.layers.length!==item.Layers.length||manifest.layers.length>1024)throw invalid();
  const platform=obj(await readJson(blob(imageId),imageId));
  if(platform.os+'/'+platform.architecture!==bundle.runtime.offlineImage.platform||descriptor.platform?.os+'/'+descriptor.platform?.architecture!==bundle.runtime.offlineImage.platform)throw invalid();
  const allowed=new Set(['index.json','manifest.json','oci-layout',blob(imageId),blob(descriptor.digest)]);
  for(let i=0;i<manifest.layers.length;i++){
    const layer=obj(manifest.layers[i]);
    if(typeof layer.digest!=='string'||!digestPattern.test(layer.digest)||layer.urls!==undefined||
      !['application/vnd.oci.image.layer.v1.tar','application/vnd.oci.image.layer.v1.tar+gzip','application/vnd.oci.image.layer.v1.tar+zstd','application/vnd.docker.image.rootfs.diff.tar.gzip'].includes(layer.mediaType))throw invalid();
    const path=blob(layer.digest),entry=entries.get(path);
    if(item.Layers[i]!==path||!entry||entry.size!==layer.size)throw invalid();
    if(!allowed.has(path)){
      const content=createHash('sha256');
      for(let offset=0;offset<entry.size;){
        signal.throwIfAborted();
        const chunk=await exact(file,entry.position+offset,Math.min(256*1024,entry.size-offset));
        offset+=chunk.length;content.update(chunk);
      }
      if('sha256:'+content.digest('hex')!==layer.digest)throw invalid();
    }
    allowed.add(path);
  }
  if([...entries.keys()].some(path=>!allowed.has(path))||obj(await readJson('oci-layout')).imageLayoutVersion!=='1.0.0')throw invalid();
  const after=await file.stat({bigint:true});
  if(before.size!==after.size||before.mtimeNs!==after.mtimeNs||before.ctimeNs!==after.ctimeNs)throw new Fault(409,'离线暂存文件在校验中变化');
}
