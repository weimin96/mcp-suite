import type {Request, Response} from 'express';
import {bindTask,pruneTasks,publicTask,MAX_TASKS} from './plugin-task-bindings.js';
import {bindResourceTemplate,resolveResourceTemplate,type ResourceTemplateBinding} from './plugin-resource-templates.js';
import {Fault} from './model.js';
import {MAX_RESPONSE_BYTES, sameTarget, type Channel, type GatewaySessions, type UpstreamBudget} from './plugin-gateway-transport.js';
import {APP_EXTENSION, MAX_TOOLS, object, PROTOCOLS, rpcId, TOOL_NAME, supported, isInitialize, type Rpc} from './plugin-gateway-protocol.js';
import {channelClient, type Session, type TargetOf} from './plugin-gateway-channel.js';
import {discovery} from './plugin-gateway-discovery.js';
import type {GatewayTrace} from './plugin-gateway-trace.js';
export {confirmsInitialization, isInitialize, readRpc, supported, PROTOCOLS} from './plugin-gateway-protocol.js';

const APP_MIME='text/html;profile=mcp-app';
const uiUri=(value:unknown):value is string=>typeof value==='string'&&value.length<=1024&&/^ui:\/\/[^\s\u0000-\u001f]+$/.test(value);

export async function aggregateMcp(
  req: Request, res: Response, session: Session, sessions: GatewaySessions,
  targetOf: TargetOf, candidates: () => Promise<string[]>, signal: AbortSignal,budget:UpstreamBudget,trace:GatewayTrace,
) {
  const request = object(req.body);
  if (!request || request.jsonrpc !== '2.0' || typeof request.method !== 'string' ||
      (request.id !== undefined && !rpcId(request.id))) {
    return res.status(400).json({jsonrpc: '2.0', id: null, error: {code: -32600, message: '无效的 JSON-RPC 请求'}});
  }
  const {method, id} = request;
  const params = object(request.params);
  let streamed=false;
  const emit=async(value:Rpc)=>{
    if(signal.aborted||res.destroyed)throw new Fault(504,'MCP 请求已取消');
    if(!streamed){res.set({'Content-Type':'text/event-stream','Cache-Control':'no-store','X-Accel-Buffering':'no'});streamed=true;}
    const data='event: message\ndata: '+JSON.stringify(value)+'\n\n';
    if(!res.write(data))await new Promise<void>((resolve,reject)=>{
      const cleanup=()=>{res.off('drain',drain);signal.removeEventListener('abort',abort);};
      const drain=()=>{cleanup();resolve();},abort=()=>{cleanup();reject(new Fault(504,'MCP 请求已取消'));};
      res.once('drain',drain);signal.addEventListener('abort',abort,{once:true});if(signal.aborted)abort();
    });
  };
  const final=(message:Rpc)=>{
    if(message.error)trace.markIfUnset('failed');
    trace.responding();
    return streamed?res.end('event: message\ndata: '+JSON.stringify(message)+'\n\n'):res.json(message);
  };
  const result=(value:unknown)=>final({jsonrpc:'2.0',id,result:value});
  const error=(code:number,message:string)=>final({jsonrpc:'2.0',id,error:{code,message}});
  const token=object(params?._meta)?.progressToken;
  const taskProtocol=()=>session.protocol==='2025-11-25';
  const supportsTasks=(channel:Channel)=>channel.protocol==='2025-11-25'&&Boolean(object(object(object(object(channel.capabilities?.tasks)?.requests)?.tools)?.call));
  const validToken=(typeof token==='string'&&token.length<=256||typeof token==='number'&&Number.isFinite(token));
  let progress=-Infinity,events=0;
  const forwardProgress=async(pluginId:string,channel:Channel,message:Rpc)=>{
    if(!validToken||message.method!=='notifications/progress')return;
    const p=object(message.params);
    if(!p||p.progressToken!==token||typeof p.progress!=='number'||!Number.isFinite(p.progress)||p.progress<=progress||p.progress<0||events>=128)return;
    if(p.total!==undefined&&(typeof p.total!=='number'||!Number.isFinite(p.total)||p.total<p.progress))return;
    sameTarget(channel,await targetOf(pluginId));progress=p.progress;events++;
    await emit({jsonrpc:'2.0',method:'notifications/progress',params:{progressToken:token,progress:p.progress,...(p.total!==undefined&&{total:p.total}),...(typeof p.message==='string'&&{message:p.message.slice(0,1024)})}});
  };

  const client = channelClient(session, sessions, targetOf, budget, signal, trace, validToken ? forwardProgress : undefined);
  const {channelFor, rpc} = client;
  const discoverCapability = discovery(session, client, targetOf, candidates, budget, trace);

  if (method === 'initialize' && isInitialize(request)) {
    if (session.initialized) return error(-32600, '会话已初始化');
    if (typeof params?.protocolVersion !== 'string' || !object(params.capabilities) || !object(params.clientInfo)) {
      return error(-32602, '无效的初始化参数');
    }
    session.protocol = supported(params.protocolVersion) ? params.protocolVersion : PROTOCOLS[0];
    session.initialized = true;
    const extension=object(object(params.capabilities)?.extensions)?.[APP_EXTENSION];
    if(object(extension))session.uiCapability=object(extension);
    res.set('Mcp-Session-Id', session.id);
    return result({
      protocolVersion: session.protocol, capabilities: {tools: {},resources:{},prompts:{},...(taskProtocol()&&{tasks:{list:{},cancel:{},requests:{tools:{call:{}}}}})},
      serverInfo: {name: 'mcp-suite-gateway', version: '1.0.0'},
      instructions: '支持工具、同请求进度通知、静态资源、简单变量资源模板、MCP Apps UI 资源、提示词及 ping。Tasks 仅限 2025-11-25 及支持任务的上游；聚合接口不支持批处理、独立服务端推送或客户端能力回调。',
    });
  }
  const header = req.get('mcp-protocol-version');
  if (header && header !== session.protocol) {
    return res.status(400).json({jsonrpc: '2.0', id: id ?? null, error: {code: -32600, message: 'MCP 协议版本与会话不符'}});
  }
  if (id === undefined) {
    if (method === 'notifications/initialized') session.ready = true;
    return res.status(202).end();
  }
  if (method === 'ping') return result({});
  if (!session.ready) return error(-32600, '会话尚未完成初始化');
  try {
    if(method.startsWith('tasks/')){
      if(!taskProtocol())return error(-32601,'当前 MCP 协议不支持旧版 Tasks');
      const tasks=session.tasks??=new Map();pruneTasks(tasks);
      if(method==='tasks/list'){
        if(params?.cursor!==undefined)return error(-32602,'会话任务列表不接受游标');
        const visible:Rpc[]=[];
        const generations=new Map<string,string|null>();
        for(const [id,binding] of tasks){
          if(!generations.has(binding.pluginId)){
            try{generations.set(binding.pluginId,(await targetOf(binding.pluginId)).identity);}
            catch(failure){if(!(failure instanceof Fault))throw failure;generations.set(binding.pluginId,null);}
          }
          const identity=generations.get(binding.pluginId);
          if(identity===null)continue;
          if(identity!==binding.identity){tasks.delete(id);continue;}
          visible.push(binding.task);
        }
        return result({tasks:visible});
      }
      if(!['tasks/get','tasks/result','tasks/cancel'].includes(method))return error(-32601,'不支持的任务方法');
      const taskId=params?.taskId;
      if(typeof taskId!=='string')return error(-32602,'需要任务 ID');
      const binding=tasks.get(taskId);
      if(!binding)return error(-32602,'任务不存在或已过期');
      const target=await targetOf(binding.pluginId);
      if(target.identity!==binding.identity){tasks.delete(taskId);return error(-32000,'任务运行代际已变更');}
      const admitted=await channelFor(binding.pluginId,false,target);
      const {channel}=admitted;
      if(method==='tasks/cancel'&&!object(object(channel.capabilities?.tasks)?.cancel))return error(-32601,'上游不支持任务取消');
      const reply=await rpc(binding.pluginId,method,{taskId:binding.upstreamId},admitted);
      if(reply.error)return error(-32000,'上游任务请求失败');
      if(method==='tasks/result'){
        const payload=object(reply.result);
        if(!payload)return error(-32000,'上游任务结果无效');
        const meta=object(payload._meta);
        // Related task metadata must not reveal an upstream task ID.
        if(meta&&Object.hasOwn(meta,'io.modelcontextprotocol/related-task'))return result({...payload,_meta:{...meta,'io.modelcontextprotocol/related-task':{taskId}}});
        return result(payload);
      }
      const task=publicTask(reply.result,taskId,binding.upstreamId);
      const bounded={...task,ttl:Math.max(0,Math.min(binding.expiresAt-Date.parse(String(task.createdAt)),typeof task.ttl==='number'?task.ttl:Infinity))};
      binding.task=bounded;
      return result(bounded);
    }
    if(method==='prompts/list'){
      if(params?.cursor!==undefined)return error(-32602,'聚合提示词列表不接受游标');
      const {entries,failures}=await discoverCapability('prompts');
      const names=new Set<string>(),prompts:Rpc[]=[];
      for(const {pluginId,entry} of entries){
        const name=pluginId+'--'+entry.name;
        if(names.has(name))throw new Fault(502,'上游提示词名称重复');
        names.add(name);prompts.push({...entry,name});
      }
      return result({prompts,...(failures.length&&{_meta:{'mcp-suite/discoveryFailures':failures}})});
    }
    if(method==='prompts/get'){
      const name=params?.name;
      if(typeof name!=='string'||!TOOL_NAME.test(name)||!name.includes('--'))return error(-32602,'无效的聚合提示词名称');
      const separator=name.indexOf('--'),pluginId=name.slice(0,separator),local=name.slice(separator+2);
      if(!pluginId||!local||(params?.arguments!==undefined&&(!object(params.arguments)||Object.values(params.arguments as Rpc).some(v=>typeof v!=='string'))))return error(-32602,'无效的提示词参数');
      const admitted=await channelFor(pluginId);
      if(!Object.hasOwn(admitted.channel.capabilities??{},'prompts'))return error(-32601,'上游未声明提示词能力');
      const reply=await rpc(pluginId,method,{name:local,...(params?.arguments!==undefined&&{arguments:params.arguments})},admitted);
      return reply.error?error(-32000,'上游提示词读取失败'):result(reply.result);
    }
    if(method==='resources/templates/list'){
      if(params?.cursor!==undefined)return error(-32602,'聚合资源模板列表不接受游标');
      const {entries,failures}=await discoverCapability('resourceTemplates');
      const mapping=new Map<string,ResourceTemplateBinding>(),resourceTemplates:Rpc[]=[];
      for(const {pluginId,identity,entry} of entries){
        const mapped=bindResourceTemplate(pluginId,identity,entry.uriTemplate);
        if(!mapped){failures.push({pluginId,reason:'不支持的资源模板表达式'});continue;}
        if(mapping.has(mapped.binding.prefix))throw new Fault(502,'上游资源模板重复');
        mapping.set(mapped.binding.prefix,mapped.binding);
        resourceTemplates.push({...entry,uriTemplate:mapped.uriTemplate});
      }
      if(Buffer.byteLength(JSON.stringify(resourceTemplates))>MAX_RESPONSE_BYTES)throw new Fault(413,'聚合资源模板超过上限');
      if(failures.length)trace.mark('partial');
      session.templates=mapping;
      return result({resourceTemplates,...(failures.length&&{_meta:{'mcp-suite/discoveryFailures':failures}})});
    }
    if(method==='resources/list'){
      if(params?.cursor!==undefined)return error(-32602,'聚合资源列表不接受游标');
      const {entries,failures,eligible}=await discoverCapability('resources');
      const mapping=new Map<string,{pluginId:string;uri:string}>();
      const resources=new Map<string,Rpc>();
      const checked=new Map<string,boolean>();
      for(const [uri,v] of session.uiResources??[]){
        if(!eligible.has(v.pluginId))continue;
        if(!checked.has(v.pluginId)){
          try{await channelFor(v.pluginId);checked.set(v.pluginId,true);}
          catch(failure){
            if(!(failure instanceof Fault)||![404,429,502,503,504].includes(failure.status))throw failure;
            checked.set(v.pluginId,false);
          }
        }
        if(checked.get(v.pluginId))resources.set(uri,{uri,name:v.name,mimeType:APP_MIME});
      }
      for(const {pluginId,entry} of entries){
        const source=String(entry.uri),isUi=uiUri(source);
        const uri=(isUi?'ui://mcp-suite/':'mcp-suite://resource/')+pluginId+'/'+Buffer.from(source).toString('base64url');
        if(mapping.has(uri))throw new Fault(502,'上游资源 URI 重复');
        mapping.set(uri,{pluginId,uri:source});
        resources.set(uri,{...entry,uri});
      }
      if(resources.size>MAX_TOOLS||Buffer.byteLength(JSON.stringify([...resources.values()]))>MAX_RESPONSE_BYTES)throw new Fault(413,'聚合资源列表超过上限');
      session.resources=mapping;
      return result({resources:[...resources.values()],...(failures.length&&{_meta:{'mcp-suite/discoveryFailures':failures}})});
    }
    if (method === 'tools/list') {
      if (params?.cursor !== undefined) return error(-32602, '聚合工具列表不接受游标');
      const tools:Rpc[]=[];
      const names=new Set<string>();
      let toolBytes=0;
      const uiResources=new Map<string,{pluginId:string;uri:string;name:string}>();
      const {entries,failures}=await discoverCapability('tools');
      for(const {pluginId,entry:tool} of entries){
        const name=pluginId+'--'+tool.name;
        if(names.has(name))throw new Fault(502,'上游工具名称重复');
        const namespaced:Rpc={...tool,name};
        const execution=object(tool.execution);
        if(execution?.taskSupport&&(!taskProtocol()||!supportsTasks(session.channels.get(pluginId)!))){
          if(execution.taskSupport==='required')continue;
          namespaced.execution={...execution,taskSupport:'forbidden'};
        }
        const meta=object(tool._meta),ui=object(meta?.ui),uri=ui?.resourceUri??meta?.['ui/resourceUri'];
        if(uri!==undefined){
          if(!uiUri(uri))throw new Fault(502,'上游 MCP Apps 资源 URI 无效');
          const mapped='ui://mcp-suite/'+pluginId+'/'+Buffer.from(uri).toString('base64url');
          uiResources.set(mapped,{pluginId,uri,name:String(tool.title??tool.name)});
          namespaced._meta={...meta,ui:{...ui,resourceUri:mapped},'ui/resourceUri':mapped};
        }
        toolBytes+=Buffer.byteLength(JSON.stringify(namespaced))+1;
        if(toolBytes>MAX_RESPONSE_BYTES)throw new Fault(502,'聚合工具列表过大');
        names.add(name);tools.push(namespaced);
      }
      const diagnostic=failures.length?{_meta:{'mcp-suite/discoveryFailures':failures}}:{};
      session.uiResources=uiResources;
      return result({tools,...diagnostic});
    }
    if(method==='resources/read'){
      const uri=params?.uri;
      if(typeof uri!=='string')return error(-32602,'需要资源 URI');
      const template=resolveResourceTemplate(session.templates?.values()??[],uri);
      const templateTarget=template?await targetOf(template.pluginId):undefined;
      if(template&&template.identity!==templateTarget?.identity)return error(-32000,'资源模板运行代际已变更');
      const mapped=session.uiResources?.get(uri)??session.resources?.get(uri)??template;
      if(!mapped)return error(-32602,'资源未通过当前会话发现');
      const admitted=templateTarget&&mapped===template?await channelFor(mapped.pluginId,false,templateTarget):undefined;
      const reply=await rpc(mapped.pluginId,method,{uri:mapped.uri},admitted);
      const payload=object(reply.result),ui=uiUri(mapped.uri);
      if(reply.error||!Array.isArray(payload?.contents)||!payload.contents.length||(ui&&payload.contents.length!==1))return error(-32000,'上游资源读取失败');
      const contents:Rpc[]=[];
      for(const item of payload.contents){
        const content=object(item);
        if(!content||content.uri!==mapped.uri||(ui&&content.mimeType!==APP_MIME)||
          (typeof content.text==='string')===(typeof content.blob==='string'))return error(-32000,'上游资源格式无效');
        contents.push({...content,uri});
      }
      return result({...payload,contents});
    }
    if (method === 'tools/call') {
      const name = typeof params?.name === 'string' ? params.name : '';
      const separator = name.indexOf('--');
      if (separator <= 0 || !TOOL_NAME.test(name) || separator + 2 === name.length ||
          (params?.arguments !== undefined && !object(params.arguments))) {
        return error(-32602, '无效的聚合工具名称或参数');
      }
      const pluginId=name.slice(0,separator),taskRequest=params?.task;
      let ttl=0,taskChannel:Awaited<ReturnType<typeof channelFor>>|undefined;
      if(taskRequest!==undefined){
        if(!taskProtocol())return error(-32602,'当前 MCP 协议不支持旧版 Tasks');
        const metadata=object(taskRequest);
        if(!metadata||Object.keys(metadata).some(k=>k!=='ttl')||metadata.ttl!==undefined&&!(typeof metadata.ttl==='number'&&Number.isSafeInteger(metadata.ttl)&&metadata.ttl>=1000&&metadata.ttl<=30*60_000))return error(-32602,'无效任务有效期');
        const tasks=session.tasks??=new Map();pruneTasks(tasks);
        if(tasks.size>=MAX_TASKS)return error(-32000,'当前会话任务数量已达上限');
        taskChannel=await channelFor(pluginId);
        if(!supportsTasks(taskChannel.channel))return error(-32601,'上游未声明任务调用能力');
        ttl=Math.min(typeof metadata.ttl==='number'?metadata.ttl:30*60_000,session.deadline-Date.now());
        if(ttl<1000)return error(-32000,'会话即将到期');
      }
      const reply = await rpc(pluginId, method, {
        name: name.slice(separator + 2), ...(params?.arguments !== undefined && {arguments: params.arguments}),
        ...(validToken&&{_meta:{progressToken:token}}),
        ...(taskRequest!==undefined&&{task:{ttl}}),
      },taskChannel);
      if(reply.error)return error(-32000,'上游 MCP 工具调用失败');
      if(taskRequest!==undefined){
        const {target}=taskChannel!;
        return result({task:bindTask(session.tasks!,pluginId,target.identity,object(reply.result)?.task,session.deadline,ttl)});
      }
      return result(reply.result);
    }
    return error(-32601, '聚合接口不支持该方法');
  } catch (failure) {
    if (signal.aborted && res.destroyed) return;
    if (!(failure instanceof Fault)) throw failure;
    trace.markIfUnset(failure.status < 500 ? 'rejected' : 'failed');
    return error(-32000, failure.message);
  }
}
