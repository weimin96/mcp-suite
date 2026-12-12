import {randomUUID} from 'node:crypto';
import type {PluginManifest} from '@mcp-suite/control-contracts/plugin-manifest';
import {isScopedPluginSecret,signScopedPluginIdentity} from '@mcp-suite/control-contracts/plugin-identity';
import {digest,Fault} from './model.js';
import {canonical} from './plugin-trust.js';
import {PROTOCOLS,readRpc,supported} from './plugin-gateway-aggregate.js';
import {discard,MAX_RESPONSE_BYTES,mediaType,upstreamRequest,upstreamSession} from './plugin-gateway-transport.js';
import type {PluginTarget} from './plugin-runtime.js';

type Item = Record<string,unknown>;
type Scope = {owner:string;revision:number;appOrigin?:string};
export type ReadinessSummary = {runtimeRevision:number;version:string;checks:string[];tools:number;resources:number;uiResources:number;protocol?:string};
type ToolShape = {hash:string;rest:string;properties:Map<string,string>;required:Set<string>};
export type ReadinessProof = {summary:ReadinessSummary;tools:Map<string,ToolShape>};
const object=(value:unknown):Item|undefined=>value&&typeof value==='object'&&!Array.isArray(value)?value as Item:undefined;
const invalid=(check:string):never=>{throw new Fault(503,'插件就绪验证失败：'+check);};
const appMime='text/html;profile=mcp-app';
const maxTools=512, maxPages=8, maxUI=16;
const toolName=/^[A-Za-z0-9_.-]{1,128}$/;

// Keep only fingerprints. Never persist tool descriptions, defaults, sample
// values, plugin responses, credentials, scope IDs or business content.
function fingerprint(schema:unknown,output:unknown):ToolShape {
  const value=object(schema)??invalid('工具输入合同');
  if(value.type!=='object'||(value.properties!==undefined&&!object(value.properties))||
    (value.required!==undefined&&(!Array.isArray(value.required)||!value.required.every(k=>typeof k==='string')))||
    (output!==undefined&&object(output)?.type!=='object'))invalid('工具参数合同');
  const {properties={},required=[],...rest}=value;
  if(Object.keys(properties as Item).length>512||(required as unknown[]).length>512)invalid('工具参数数量超限');
  return {
    hash:digest(canonical([value,output??null])),rest:digest(canonical([rest,output??null])),
    properties:new Map(Object.entries(properties as Item).map(([key,child])=>[digest(key),digest(canonical(child))])),
    required:new Set((required as string[]).map(key=>digest(key))),
  };
}

export function toolDiff(before:ReadinessProof,after:ReadinessProof){
  const added=[...after.tools.keys()].filter(key=>!before.tools.has(key)).sort();
  const removed=[...before.tools.keys()].filter(key=>!after.tools.has(key)).sort();
  const changed:string[]=[],incompatible:string[]=[];
  for(const [name,previous] of before.tools){
    const next=after.tools.get(name);
    if(!next||next.hash===previous.hash)continue;
    changed.push(name);
    // Conservative: only added optional parameters and relaxed required lists
    // are automatically compatible. Unknown schema rewrites require review.
    if(previous.rest!==next.rest||[...next.required].some(key=>!previous.required.has(key))||
      [...previous.properties].some(([key,hash])=>next.properties.get(key)!==hash))incompatible.push(name);
  }
  return {added,removed,changed:changed.sort(),incompatible:incompatible.sort()};
}

/** A short-lived, isolated session, with no user key or real Space. Only
 * allow discovery and reads of UI resources, never tools/call or prompts/get. */
export async function verifyPluginReadiness(manifest:PluginManifest,target:PluginTarget,scope:Scope,
  signal:AbortSignal,assertCurrent:()=>void):Promise<ReadinessProof> {
  const summary:ReadinessSummary={version:manifest.version,runtimeRevision:scope.revision,checks:[],tools:0,resources:0,uiResources:0};
  const tools=new Map<string,ToolShape>();
  const ui=new Set<string>();
  const scoped=manifest.runtime.kind==='container'&&manifest.runtime.identity==='scoped-v2';
  const identity={pluginId:manifest.id,keyId:randomUUID(),spaceId:randomUUID(),sessionId:'check-'+randomUUID(),
    instance:digest(JSON.stringify([scope.owner,scope.revision])),appOrigin:scope.appOrigin??''};
  if(scoped&&(!scope.appOrigin||!isScopedPluginSecret(target.upstreamToken)))invalid('缺少应用网关或实例身份');
  const token=()=>scoped?signScopedPluginIdentity(target.upstreamToken!,{...identity,kind:'request'}):target.upstreamToken;
  const viewer=()=>scoped?{'x-mcp-suite-viewer-scope':signScopedPluginIdentity(target.upstreamToken!,{...identity,kind:'viewer-request'})}:undefined;
  let stage='初始化',session:string|undefined,protocol:string|undefined,id=0,totalBytes=0;
  const check=()=>{signal.throwIfAborted();assertCurrent();};
  const addUI=(uri:unknown)=>{
    if(typeof uri!=='string'||uri.length>1024||!/^ui:\/\/[^\s\u0000-\u001f\u007f]+$/.test(uri))return invalid('MCP Apps 资源标识');
    ui.add(uri);
    if(ui.size>maxUI)invalid('MCP Apps 资源数量超限');
  };
  async function rpc(method:'initialize'|'notifications/initialized'|'tools/list'|'resources/list'|'resources/read'|'prompts/list',params?:Item):Promise<Item>{
    stage=method;
    check();
    const notification=method==='notifications/initialized';
    const body={jsonrpc:'2.0',method,...(!notification&&{id:++id}),...(params&&{params})};
    const response=await upstreamRequest({url:target.mcpUrl!,token:token(),identity:identity.instance},'POST',signal,
      {upstreamId:session,protocol,body});
    try{
      if(!response.ok)return invalid(method+' HTTP '+response.status);
      const incoming=upstreamSession(response);
      if(method==='initialize')session=incoming;
      else if(incoming&&incoming!==session)return invalid('MCP 会话标识变化');
      if(notification){
        if(![202,204].includes(response.status))return invalid('notifications/initialized 未确认');
        return {};
      }
      if(response.status!==200)return invalid(method+' HTTP '+response.status);
      const reply=await readRpc(response,id);
      if(reply.error!==undefined||!object(reply.result))return invalid(method+' 响应合同');
      totalBytes+=Buffer.byteLength(JSON.stringify(reply.result));
      if(totalBytes>MAX_RESPONSE_BYTES)invalid('合同总量超限');
      check();
      return reply.result as Item;
    } finally {discard(response);}
  }
  async function discover(key:'tools'|'resources'|'prompts',visit:(item:Item)=>void) {
    const seen=new Set<string>();
    let cursor:string|undefined,count=0;
    for(let page=0;page<maxPages;page++){
      const result=await rpc((key+'/list') as 'tools/list'|'resources/list'|'prompts/list',cursor?{cursor}:{});
      const list=result[key];
      if(!Array.isArray(list))return invalid(key+'/list 列表');
      for(const item of list){
        if(++count>maxTools)invalid(key+'/list 数量超限');
        visit(object(item)??invalid(key+'/list 条目'));
      }
      if(result.nextCursor===undefined){summary.checks.push(key+'/list');return;}
      if(typeof result.nextCursor!=='string'||!result.nextCursor||result.nextCursor.length>2048||seen.has(result.nextCursor))
        return invalid(key+'/list 游标');
      cursor=result.nextCursor;seen.add(cursor);
    }
    invalid(key+'/list 页数超限');
  }

  try {
    if(manifest.capabilities.includes('mcp')){
      if(!target.mcpUrl)invalid('缺少 MCP 地址');
      const initialized=await rpc('initialize',{protocolVersion:PROTOCOLS[0],
        clientInfo:{name:'mcp-suite-readiness',version:'1.0.0'},capabilities:{extensions:{'io.modelcontextprotocol/ui':{mimeTypes:[appMime]}}}});
      const info=object(initialized.serverInfo),caps=object(initialized.capabilities);
      if(!supported(initialized.protocolVersion)||!info||typeof info.name!=='string'||!info.name||typeof info.version!=='string'||!info.version||!caps)
        return invalid('initialize 协议或服务身份');
      for(const key of ['tools','resources','prompts'])if(key in caps&&!object(caps[key]))invalid('initialize 能力合同');
      summary.protocol=protocol=initialized.protocolVersion;
      summary.checks.push('initialize');
      await rpc('notifications/initialized');
      summary.checks.push('notifications/initialized');
      if(!caps.tools&&!caps.resources&&!caps.prompts)invalid('未声明可用的 MCP 能力');
      if(caps.tools)await discover('tools',item=>{
        const name=item.name;
        if(typeof name!=='string'||!toolName.test(manifest.id+'--'+name)||!toolName.test(name)||tools.has(name))
          return invalid('工具名无效或重复');
        tools.set(name,fingerprint(item.inputSchema,item.outputSchema));
        const meta=object(item._meta),uri=object(meta?.ui)?.resourceUri??meta?.['ui/resourceUri'];
        if(uri!==undefined)addUI(uri);
      });
      for(const tool of manifest.readiness?.requiredTools??[])if(!tools.has(tool))invalid('缺少清单要求的工具');
      summary.tools=tools.size;
      if(caps.prompts)await discover('prompts',item=>{
        if(typeof item.name!=='string'||!item.name)invalid('提示词名称');
      });
      if(caps.resources)await discover('resources',item=>{
        if(typeof item.uri!=='string'||!item.uri||typeof item.name!=='string'||!item.name)return invalid('资源发现合同');
        if(item.uri.startsWith('ui://'))addUI(item.uri);
        summary.resources++;
      });
      for(const uri of manifest.readiness?.uiResources??[])addUI(uri);
      if(ui.size&&!caps.resources)invalid('缺少 MCP Apps 资源能力');
      for(const uri of ui){
        const {contents}=await rpc('resources/read',{uri});
        const item=Array.isArray(contents)&&contents.length===1?object(contents[0]):undefined;
        if(item?.uri!==uri||item.mimeType!==appMime||
          ((typeof item.text==='string')===(typeof item.blob==='string'))||!(item.text||item.blob))invalid('MCP Apps 资源内容');
      }
      summary.uiResources=ui.size;
      if(ui.size)summary.checks.push('resources/read');
    }
    if(manifest.capabilities.includes('app')){
      stage='Web 应用入口';check();
      const url=target.appUrl??invalid('缺少 Web 应用入口');
      const response=await fetch(url,{signal,redirect:'manual',headers:viewer()});
      try{
        if(!response.ok||!['text/html','application/xhtml+xml'].includes(mediaType(response)??'')||!response.body)
          return invalid(stage+' HTTP '+response.status+' 或文档类型错误');
        const reader=response.body.getReader();
        try{if((await reader.read()).done)invalid(stage+' 内容为空');}
        finally{void reader.cancel().catch(()=>{});}
      }finally{discard(response);}
      summary.checks.push('app');
      if(scoped)summary.checks.push('scoped-v2');
    }
    const selfTest=manifest.readiness?.selfTest;
    if(selfTest){
      stage='只读自检';check();
      const origin=new URL(target.mcpUrl??target.appUrl!).origin;
      const url=new URL(selfTest.path,origin);
      if(selfTest.method!=='GET'||selfTest.readOnly!==true||url.origin!==origin||url.username||url.password||
        url.pathname!==selfTest.path||url.search||url.hash)invalid('只读自检路径');
      const secret=target.mcpUrl?token():undefined;
      const res=await fetch(url,{signal,redirect:'manual',method:'GET',headers:secret?{authorization:'Bearer '+secret}:undefined});
      discard(res);
      if(!res.ok)invalid(stage+' HTTP '+res.status);
      summary.checks.push('selfTest');
    }
    check();
    return {summary,tools};
  } catch(error) {
    if(error instanceof Fault&&(error.status===409||error.status===503))throw error;
    return invalid(stage+(signal.aborted?' 超时或已取消':' 合同不兼容'));
  } finally {
    if(session&&target.mcpUrl&&!signal.aborted){
      // Only release the short-lived session returned by our own initialize.
      try{
        check();
        discard(await upstreamRequest({url:target.mcpUrl,token:token(),identity:identity.instance},'DELETE',
          AbortSignal.any([signal,AbortSignal.timeout(750)]),{upstreamId:session,protocol}));
      }catch{/* Stateless or DELETE-unsupported servers may return 405. */}
    }
  }
}
