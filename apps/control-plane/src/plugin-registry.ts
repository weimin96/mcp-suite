import {isPluginId} from '@mcp-suite/control-contracts/plugin-manifest';
import {Fault} from './model.js';

export const registryVersion=(value:unknown):value is string=>typeof value==='string'&&/^[0-9][0-9A-Za-z.+-]{0,127}$/.test(value);
export type PluginCatalogEntry={id:string;version:string;name?:string;capabilities:('mcp'|'app')[];digest:string};
export function registryConfigured(env=process.env){return Boolean(env.MCP_CONTROL_PLUGIN_REGISTRY_URL);}
function registryBase(env:NodeJS.ProcessEnv){
  const configured=env.MCP_CONTROL_PLUGIN_REGISTRY_URL;
  if(!configured)throw new Fault(503,'未配置私有插件仓库地址');
  let registry:URL;
  try{registry=new URL(configured);}catch{throw new Fault(503,'私有插件仓库地址无效');}
  const localHttp=registry.protocol==='http:'&&['127.0.0.1','[::1]'].includes(registry.hostname)&&!env.MCP_CONTROL_PLUGIN_REGISTRY_TOKEN;
  if((registry.protocol!=='https:'&&!localHttp)||registry.username||registry.password||registry.search||registry.hash)throw new Fault(503,'仓库须使用 HTTPS（无令牌的回环 HTTP 可用于本地开发）');
  return registry.href.endsWith('/')?registry.href:registry.href+'/';
}
export async function readRegistryJson(path:string,maxBytes:number,env=process.env):Promise<unknown>{
  // Callers only construct paths from validated IDs and versions, never from arbitrary catalog URLs.
  const base=registryBase(env),target=new URL(path,base);
  if(target.origin!==new URL(base).origin||!target.href.startsWith(base))throw new Fault(400,'仓库请求路径无效');
  let response:Response;
  try{
    const token=env.MCP_CONTROL_PLUGIN_REGISTRY_TOKEN;
    response=await fetch(target,{redirect:'error',signal:AbortSignal.timeout(10_000),headers:{accept:'application/json',...(token?{authorization:'Bearer '+token}:{})}});
  }catch{throw new Fault(503,'无法连接私有插件仓库或发生重定向');}
  if(!response.ok){void response.body?.cancel();throw new Fault(502,'私有插件仓库返回 HTTP '+response.status);}
  if(Number(response.headers.get('content-length'))>maxBytes){void response.body?.cancel();throw new Fault(413,'仓库响应超过大小限制');}
  const reader=response.body?.getReader();
  if(!reader)throw new Fault(502,'私有插件仓库响应为空');
  const chunks:Uint8Array[]=[];let total=0;
  try{for(;;){const {done,value}=await reader.read();if(done)break;total+=value.byteLength;if(total>maxBytes){await reader.cancel();throw new Fault(413,'仓库响应超过大小限制');}chunks.push(value);}}
  catch(e){if(e instanceof Fault)throw e;throw new Fault(502,'读取私有插件仓库响应失败');}
  try{return JSON.parse(Buffer.concat(chunks).toString('utf8'));}
  catch{throw new Fault(502,'私有插件仓库返回无效 JSON');}
}
export function catalogEntries(input:unknown):PluginCatalogEntry[]{
  if(!input||typeof input!=='object'||Array.isArray(input))throw new Fault(502,'仓库目录格式无效');
  const {schemaVersion,entries}=input as Record<string,unknown>;
  if(schemaVersion!==1||!Array.isArray(entries)||entries.length>2000)throw new Fault(502,'仓库目录格式无效');
  const seen=new Set<string>();
  return entries.map(entry=>{
    if(!entry||typeof entry!=='object'||Array.isArray(entry))throw new Fault(502,'仓库目录条目无效');
    const {id,version,name,capabilities,digest}=entry as Record<string,unknown>;
    if(!isPluginId(id)||!registryVersion(version)||(name!==undefined&&(typeof name!=='string'||name.length>80||/[\u0000-\u001f\u007f]/.test(name)))||!Array.isArray(capabilities)||!capabilities.length||capabilities.length>2||capabilities.some(c=>c!=='mcp'&&c!=='app')||new Set(capabilities).size!==capabilities.length||typeof digest!=='string'||!(/^[a-f0-9]{64}$/.test(digest)))throw new Fault(502,'仓库目录条目无效');
    const key=id+'@'+version;
    if(seen.has(key))throw new Fault(502,'仓库目录包含重复版本');
    seen.add(key);
    return {id,version,...(name===undefined?{}:{name:name as string}),capabilities:capabilities as PluginCatalogEntry['capabilities'],digest};
  });
}
