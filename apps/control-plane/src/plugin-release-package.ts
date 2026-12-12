import {createHash,createPublicKey,verify} from 'node:crypto';
import {gunzipSync} from 'node:zlib';
import {validatePluginManifest,isImmutablePluginImage,type PluginManifest} from '@mcp-suite/control-contracts/plugin-manifest';
import {Fault} from './model.js';
import {canonical} from './plugin-trust.js';

const MAX_PACKAGE=16*1024*1024;
export const MAX_ENVELOPE=Math.ceil(MAX_PACKAGE*4/3)+16384;

export function unpackPluginArchive(input:Buffer){
  let tar:Buffer;
  try{tar=gunzipSync(input,{maxOutputLength:MAX_PACKAGE});}catch{throw new Fault(400,'插件包不是有效的 gzip tar 或超过大小限制');}
  const files=new Map<string,Buffer>();let pos=0,ended=false;
  while(pos+512<=tar.length){const h=tar.subarray(pos,pos+512);if(h.every(x=>x===0)){if(pos+1024>tar.length||!tar.subarray(pos,pos+1024).every(x=>x===0))throw new Fault(400,'插件包 tar 结束标记无效');ended=true;break;}
    const text=(b:Buffer)=>b.toString('utf8').replace(/\0.*$/s,'');const name=text(h.subarray(0,100));const prefix=text(h.subarray(345,500));const path=(prefix?prefix+'/':'')+name;
    const size=parseInt(text(h.subarray(124,136)).trim()||'0',8);const type=h[156];const directory=type===53;const normalized=directory?path.replace(/\/$/,''):path;
    const expected=parseInt(text(h.subarray(148,156)).trim(),8);let checksum=0;for(let i=0;i<512;i++)checksum+=i>=148&&i<156?32:h[i]!;
    if(!Number.isFinite(expected)||checksum!==expected||!Number.isSafeInteger(size))throw new Fault(400,'插件包 tar 校验和或大小无效');
    if(!normalized||normalized.startsWith('/')||normalized.split('/').some(p=>p==='..'||p==='.'||p==='')||type!==0&&type!==48&&!directory)throw new Fault(400,'插件包包含不安全或不支持的归档条目');
    const start=pos+512,end=start+size;if(!Number.isSafeInteger(size)||size<0||end>tar.length)throw new Fault(400,'插件包归档损坏');
    if(!directory){if(files.has(normalized))throw new Fault(400,'插件包包含重复路径');files.set(normalized,tar.subarray(start,end));}pos=start+Math.ceil(size/512)*512;
  }
  if(!ended||!tar.subarray(pos).every(x=>x===0)||files.size===0)throw new Fault(400,'插件包归档为空或损坏');return files;
}
export function digest(b:Buffer){return createHash('sha256').update(b).digest('hex');}
export function parsePluginReleasePackage(body:any,trustedRaw=process.env.MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS??'[]'){
  if(!body||typeof body!=='object'||typeof body.package!=='string'||typeof body.signature!=='string'||typeof body.publicKey!=='string'||body.package.length>MAX_ENVELOPE||body.publicKey.length>4096||body.signature.length>256)throw new Fault(400,'需要 package、signature 与 publicKey');
  const archive=Buffer.from(body.package,'base64');if(!archive.length||archive.length>MAX_PACKAGE)throw new Fault(413,'插件包超过大小限制');
  let manifest:PluginManifest;try{manifest=validatePluginManifest(JSON.parse(unpackPluginArchive(archive).get('package/plugin-manifest.json')?.toString('utf8')??''));}catch(e){if(e instanceof Fault)throw e;throw new Fault(400,'插件包缺少有效的 package/plugin-manifest.json');}
  if(manifest.runtime.kind==='container'&&!isImmutablePluginImage(manifest.runtime.image))throw new Fault(400,'签名容器版本必须固定镜像 SHA-256 摘要');
  const sha=digest(archive);let key;
  try{key=createPublicKey(body.publicKey);}catch{throw new Fault(400,'Ed25519 公钥无效');}
  if(key.asymmetricKeyType!=='ed25519')throw new Fault(400,'插件签名密钥须为 Ed25519');
  let trusted:unknown;try{trusted=JSON.parse(trustedRaw);}catch{throw new Fault(503,'MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS 格式无效');}
  if(!Array.isArray(trusted)||!trusted.every(item=>typeof item==='string'))throw new Fault(503,'MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS 须为公钥数组');
  const publicDer=key.export({type:'spki',format:'der'}).toString('base64');if(!trusted.includes(publicDer))throw new Fault(403,'插件签名者不在受信任公钥列表中');
  if(!verify(null,Buffer.from(canonical({manifest,digest:sha})),key,Buffer.from(body.signature,'base64')))throw new Fault(400,'插件包签名校验失败');
  return {archive,manifest,digest:sha,signer:digest(key.export({type:'spki',format:'der'})),signature:body.signature as string,publicKey:publicDer};
}
