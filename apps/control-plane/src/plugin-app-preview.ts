import type {GatewaySessions,Target,Channel} from './plugin-gateway-transport.js';
import {upstreamRequest,upstreamSession,discard,sameTarget} from './plugin-gateway-transport.js';
import {readRpc,supported,PROTOCOLS} from './plugin-gateway-aggregate.js';
import {Fault} from './model.js';

const MIME='text/html;profile=mcp-app';
const TOOL=/^[A-Za-z0-9_.-]{1,128}$/;
const obj=(v:unknown):Record<string,unknown>|undefined=>v&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,unknown>:undefined;
type PreviewAction={action:'discover'|'read'|'call';tool?:string;arguments?:Record<string,unknown>};

export function previewInput(input:unknown):PreviewAction&{key:string}{
 const body=obj(input);
 if(!body||Object.keys(body).some(k=>!['action','tool','arguments','key'].includes(k))||typeof body.key!=='string'||!/^mcpplug_[A-Za-z0-9_-]{43}$/.test(body.key))throw new Fault(400,'需要独立插件访问密钥');
 const action=body.action;
 if(action!=='discover'&&action!=='read'&&action!=='call')throw new Fault(400,'无效预览操作');
 if(action==='discover'){
  if(body.tool!==undefined||body.arguments!==undefined)throw new Fault(400,'无效发现参数');
  return {action,key:body.key};
 }
 if(typeof body.tool!=='string'||!TOOL.test(body.tool))throw new Fault(400,'无效工具名称');
 const args=body.arguments===undefined?{}:obj(body.arguments);
 if(!args||action==='read'&&body.arguments!==undefined)throw new Fault(400,'无效工具参数');
 return {action,key:body.key,tool:body.tool,arguments:args};
}

/** One bounded preview interaction uses a normal scoped gateway credential.
 *  No credentials or upstream endpoints are returned to the browser frame.
 *  Production stateful hosts use the regular MCP session transport. */
export async function previewMcp(sessions:GatewaySessions,owner:string,pluginId:string,resolve:(sessionId:string)=>Promise<Target>,input:PreviewAction,signal:AbortSignal){
 const session=sessions.open(owner,pluginId);
 let release:(()=>void)|undefined,channel:Channel|undefined;
 try{
  release=sessions.begin(session,1);
  const target=await resolve(session.id);
  channel={target:{url:target.url,identity:target.identity}};
  let seq=0;
  const post=async(method:string,params:Record<string,unknown>,notification=false)=>{
   const fresh=await resolve(session.id);
   sameTarget(channel!,fresh);
   const id=++seq;
   const response=await upstreamRequest(fresh,'POST',signal,{body:{jsonrpc:'2.0',...(notification?{}:{id}),method,params},upstreamId:channel!.upstreamId,protocol:channel!.protocol});
   try{
    if(notification){if(response.status!==202&&response.status!==204)throw new Fault(502,'上游拒绝初始化通知');return;}
    const reply=await readRpc(response,id);
    if(reply.error)throw new Fault(502,'上游 MCP 预览请求失败');
    const upstreamId=upstreamSession(response);
    if(method==='initialize')channel!.upstreamId=upstreamId;
    else if(upstreamId!==undefined&&upstreamId!==channel!.upstreamId)throw new Fault(502,'上游会话身份变更');
    return obj(reply.result);
   }finally{discard(response);}
  };
  const initialized=await post('initialize',{protocolVersion:PROTOCOLS[0],capabilities:{extensions:{'io.modelcontextprotocol/ui':{mimeTypes:[MIME]}}},clientInfo:{name:'mcp-suite-preview',version:'1.0.0'}});
  if(!supported(initialized?.protocolVersion))throw new Fault(502,'上游 MCP 协议不兼容');
  channel.protocol=initialized.protocolVersion;
  sessions.bind(session,pluginId,channel);
  session.initialized=true;
  await post('notifications/initialized',{},true);
  const views:{name:string;title:string;uri:string;inputSchema:Record<string,unknown>}[]=[];
  let cursor:string|undefined;
  for(let page=0;page<8;page++){
   const result=await post('tools/list',cursor?{cursor}:{});
   if(!Array.isArray(result?.tools))throw new Fault(502,'上游工具列表无效');
   for(const item of result.tools){
    const tool=obj(item),meta=obj(tool?._meta),ui=obj(meta?.ui),uri=ui?.resourceUri??meta?.['ui/resourceUri'];
    if(!tool||typeof tool.name!=='string'||!TOOL.test(tool.name)||typeof uri!=='string'||uri.length>1024||!/^ui:\/\/[^\s\u0000-\u001f]+$/.test(uri)||!obj(tool.inputSchema))continue;
    if(views.some(v=>v.name===tool.name)||views.length>=128)throw new Fault(502,'UI 工具列表重复或超过上限');
    views.push({name:tool.name,title:typeof tool.title==='string'?tool.title.slice(0,128):tool.name,uri,inputSchema:obj(tool.inputSchema)!});
   }
   if(result.nextCursor===undefined)break;
   if(typeof result.nextCursor!=='string'||!result.nextCursor||result.nextCursor===cursor||result.nextCursor.length>2048||page===7)throw new Fault(502,'工具分页无效');
   cursor=result.nextCursor;
  }
  if(input.action==='discover')return {tools:views.map(({uri,...view})=>view)};
  const view=views.find(v=>v.name===input.tool);
  if(!view)throw new Fault(404,'此工具未声明 MCP Apps 界面');
  if(input.action==='call'){
   const result=await post('tools/call',{name:view.name,arguments:input.arguments??{}});
   if(!result||Buffer.byteLength(JSON.stringify(result))>512*1024)throw new Fault(502,'工具结果过大或无效');
   return {result};
  }
  const resource=await post('resources/read',{uri:view.uri});
  if(!Array.isArray(resource?.contents)||resource.contents.length!==1)throw new Fault(502,'MCP Apps 资源无效');
  const content=obj(resource.contents[0]);
  if(!content||content.uri!==view.uri||content.mimeType!==MIME||
     (typeof content.text==='string')===(typeof content.blob==='string'))throw new Fault(502,'MCP Apps MIME 或内容无效');
  let html:string;
  if(typeof content.text==='string')html=content.text;
  else try{html=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.from(String(content.blob),'base64'));}catch{throw new Fault(502,'MCP Apps HTML 编码无效');}
  if(!html||Buffer.byteLength(html)>256*1024)throw new Fault(502,'MCP Apps HTML 超过预览限制');
  return {html,tool:view.name};
 }finally{
  // Best-effort upstream session release never grants access to a revoked target.
  if(channel?.upstreamId)try{
   const fresh=await resolve(session.id);sameTarget(channel,fresh);
   discard(await upstreamRequest(fresh,'DELETE',AbortSignal.timeout(1500),{upstreamId:channel.upstreamId,protocol:channel.protocol}));
  }catch{}
  release?.();sessions.close(session);
 }
}
