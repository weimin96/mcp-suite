import type {Request, Response} from 'express';
import {Fault} from './model.js';
import {
  discard, MAX_RESPONSE_BYTES, mediaType, PluginUnavailable, sameTarget, upstreamRequest, upstreamSession,
  type Channel, type GatewaySessions, type Target, type UpstreamBudget,
} from './plugin-gateway-transport.js';

// Streamable HTTP versions supported by the P0 JSON tools gateway.
export const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26'] as const;
const MAX_TOOLS = 512;
const MAX_PAGES = 8;
const UPSTREAM_TIMEOUT = 15_000;
const APP_MIME='text/html;profile=mcp-app';
const APP_EXTENSION='io.modelcontextprotocol/ui';
const uiUri=(value:unknown):value is string=>typeof value==='string'&&value.length<=1024&&/^ui:\/\/[^\s\u0000-\u001f]+$/.test(value);
const TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;
type RpcId = string | number;
type Rpc = Record<string, unknown>;
type TargetOf = (id: string) => Promise<Target>;
type Session = ReturnType<GatewaySessions['open']>;

function object(value: unknown): Rpc | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Rpc : undefined;
}

function rpcId(value: unknown): value is RpcId {
  return typeof value === 'string' || typeof value === 'number' && Number.isFinite(value);
}

export function isInitialize(body: unknown) {
  const request = object(body);
  return request?.jsonrpc === '2.0' && request.method === 'initialize' && rpcId(request.id);
}

export function supported(value: unknown): value is typeof PROTOCOLS[number] {
  return PROTOCOLS.some(version => version === value);
}

function decodeRpc(text: string, id: RpcId) {
  let value: Rpc | undefined;
  try { value = object(JSON.parse(text)); } catch { throw new Fault(502, '上游 MCP 响应包含无效 JSON'); }
  if (value?.jsonrpc !== '2.0') throw new Fault(502, '上游 MCP 响应无效');
  if (value.method !== undefined && value.id === undefined) return undefined; // Upstream notifications only.
  if (value.id !== id || (!object(value.result) && !object(value.error))) {
    throw new Fault(502, '上游 MCP 返回不支持的消息');
  }
  return value;
}

export async function readRpc(response: globalThis.Response, id: RpcId) {
  const type = mediaType(response);
  if (!response.ok || !response.body || (type !== 'application/json' && type !== 'text/event-stream')) {
    throw new Fault(502, '上游 MCP 请求失败');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffered = '';
  let bytes = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      bytes += chunk.value?.length ?? 0;
      if (bytes > MAX_RESPONSE_BYTES) throw new Fault(502, '上游 MCP 响应过大');
      buffered += decoder.decode(chunk.value, {stream: !chunk.done});
      if (type === 'application/json') {
        if (chunk.done) {
          const reply = decodeRpc(buffered, id);
          if (reply) return reply;
          break;
        }
        continue;
      }
      // Process complete SSE events, including multi-line data and arbitrary chunk boundaries.
      let boundary = /\r?\n\r?\n|\r\r/.exec(buffered);
      while (boundary) {
        const event = buffered.slice(0, boundary.index);
        buffered = buffered.slice(boundary.index + boundary[0].length);
        const data = event.split(/\r\n|\n|\r/).filter(line => line.startsWith('data:'))
          .map(line => line.slice(5).replace(/^ /, '')).join('\n');
        if (data) {
          const reply = decodeRpc(data, id);
          if (reply) return reply;
        }
        boundary = /\r?\n\r?\n|\r\r/.exec(buffered);
      }
      if (chunk.done) break;
    }
    throw new Fault(502, '上游 MCP 缺少请求响应');
  } finally {
    void reader.cancel().catch(() => {});
  }
}

export async function confirmsInitialization(response: globalThis.Response, request: unknown) {
  const id = object(request)?.id;
  if (response.status !== 200 || !rpcId(id)) return false;
  const copy = response.clone();
  try {
    const reply = await readRpc(copy, id);
    if (reply.error) return false;
    const result = object(reply.result);
    if (typeof result?.protocolVersion !== 'string' || !object(result.capabilities) || !object(result.serverInfo)) {
      throw new Fault(502, '上游 MCP 初始化响应无效');
    }
    return true;
  } finally {
    discard(copy);
  }
}

export async function aggregateMcp(
  req: Request, res: Response, session: Session, sessions: GatewaySessions,
  targetOf: TargetOf, candidates: () => Promise<string[]>, signal: AbortSignal,budget:UpstreamBudget,
) {
  const request = object(req.body);
  if (!request || request.jsonrpc !== '2.0' || typeof request.method !== 'string' ||
      (request.id !== undefined && !rpcId(request.id))) {
    return res.status(400).json({jsonrpc: '2.0', id: null, error: {code: -32600, message: '无效的 JSON-RPC 请求'}});
  }
  const {method, id} = request;
  const params = object(request.params);
  const result = (value: unknown) => res.json({jsonrpc: '2.0', id, result: value});
  const error = (code: number, message: string) => res.json({jsonrpc: '2.0', id, error: {code, message}});

  async function post(pluginId:string,target: Target, channel: Channel, body: Rpc) {
    const release=budget.acquire(pluginId);
    try{
    const response = await upstreamRequest(target, 'POST',
      AbortSignal.any([signal, AbortSignal.timeout(UPSTREAM_TIMEOUT)]), {
        body: {jsonrpc: '2.0', ...body}, upstreamId: channel.upstreamId, protocol: channel.protocol,
      });
    try {
      if (!rpcId(body.id)) {
        if (response.status !== 202 && response.status !== 204) throw new Fault(502, '上游 MCP 拒绝初始化通知');
        return;
      }
      const upstreamId = upstreamSession(response);
      if (upstreamId !== undefined && body.method !== 'initialize' && upstreamId !== channel.upstreamId) {
        throw new Fault(502, '上游 MCP 会话 ID 意外变更');
      }
      const reply = await readRpc(response, body.id);
      if (body.method === 'initialize') channel.upstreamId = upstreamId;
      return reply;
    } finally {
      discard(response);
    }
    }finally{release();}
  }

  async function channelFor(pluginId: string,refresh=false) {
    const target = await targetOf(pluginId);
    const existing = session.channels.get(pluginId);
    if (existing) {
      if(existing.target.identity===target.identity)return existing;
      if(!refresh)sameTarget(existing,target);
      session.channels.delete(pluginId);
      session.discovery?.delete(pluginId);
      for(const map of [session.uiResources,session.resources])if(map)for(const [uri,entry] of map)if(entry.pluginId===pluginId)map.delete(uri);
    }
    const channel: Channel = {target: {url: target.url, identity: target.identity}};
    const reply = await post(pluginId,target, channel, {id: 1, method: 'initialize', params: {
      protocolVersion: session.protocol, capabilities: session.uiCapability?{extensions:{[APP_EXTENSION]:session.uiCapability}}:{}, clientInfo: {name: 'mcp-suite-gateway', version: '1.0.0'},
    }});
    const version = object(reply?.result)?.protocolVersion;
    if (!supported(version)) throw new Fault(502, '上游 MCP 初始化失败或协议版本不兼容');
    channel.protocol = version;
    channel.capabilities=object(object(reply?.result)?.capabilities)??{};
    // Recheck revocation/state after the upstream handshake before sending its next request.
    const admitted = await targetOf(pluginId);
    sameTarget(channel, admitted);
    sessions.bind(session, pluginId, channel);
    try {
      await post(pluginId,admitted, channel, {method: 'notifications/initialized'});
    } catch (failure) {
      session.channels.delete(pluginId);
      throw failure;
    }
    return channel;
  }

  const rpc = async (pluginId: string, method: string, params: Rpc = {}) => {
    const channel = await channelFor(pluginId,method.endsWith('/list'));
    const target = await targetOf(pluginId);
    sameTarget(channel, target);
    const response = await post(pluginId,target, channel, {id: 2, method, params});
    if (!response) throw new Fault(502, '上游 MCP 缺少工具响应');
    sameTarget(channel,await targetOf(pluginId));
    return response;
  };

  async function discoverCapability(kind:'resources'|'prompts'){
    const ids=await candidates(),lists=new Map<string,Rpc[]>();
    const failures:{pluginId:string;reason:string}[]=[];
    let next=0,count=0,bytes=0;
    const worker=async()=>{
      while(next<ids.length){
        const pluginId=ids[next++]!;
        try{
          const channel=await channelFor(pluginId,true);
          if(!Object.hasOwn(channel.capabilities??{},kind))continue;
          const entries:Rpc[]=[];let cursor:string|undefined;
          for(let page=0;page<MAX_PAGES;page++){
            const reply=await rpc(pluginId,kind+'/list',cursor?{cursor}:{});
            const payload=object(reply.result);
            if(!Array.isArray(payload?.[kind]))throw new Fault(502,'上游 '+kind+' 列表无效');
            for(const item of payload[kind] as unknown[]){
              const entry=object(item);
              if(!entry||typeof entry.name!=='string'||!entry.name||entry.name.length>512)throw new Fault(502,'上游 '+kind+' 定义无效');
              if(kind==='resources'&&(typeof entry.uri!=='string'||!entry.uri||entry.uri.length>2048||!URL.canParse(entry.uri)))throw new Fault(502,'上游资源 URI 无效');
              if(kind==='prompts'&&!TOOL_NAME.test(pluginId+'--'+entry.name))throw new Fault(502,'上游提示词名称无效');
              if(++count>MAX_TOOLS||(bytes+=Buffer.byteLength(JSON.stringify(entry))+1)>MAX_RESPONSE_BYTES)throw new Fault(413,'聚合 '+kind+' 超过上限');
              entries.push(entry);
            }
            if(payload.nextCursor===undefined)break;
            if(typeof payload.nextCursor!=='string'||!payload.nextCursor||payload.nextCursor===cursor||payload.nextCursor.length>2048||page===MAX_PAGES-1)throw new Fault(502,'上游列表分页无效');
            cursor=payload.nextCursor;
          }
          sameTarget(channel,await targetOf(pluginId));
          lists.set(pluginId,entries);
        }catch(failure){
          if(!(failure instanceof Fault)||![429,502,503,504].includes(failure.status))throw failure;
          failures.push({pluginId,reason:failure instanceof PluginUnavailable?'未就绪':'发现失败'});
        }
      }
    };
    const outcomes=await Promise.allSettled(Array.from({length:Math.min(4,ids.length)},worker));
    const rejected=outcomes.find(o=>o.status==='rejected');
    if(rejected?.status==='rejected')throw rejected.reason;
    const entries:{pluginId:string;entry:Rpc}[]=[];
    for(const pluginId of ids)for(const entry of lists.get(pluginId)??[])entries.push({pluginId,entry});
    return {entries,failures};
  }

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
      protocolVersion: session.protocol, capabilities: {tools: {},resources:{},prompts:{}},
      serverInfo: {name: 'mcp-suite-gateway', version: '1.0.0'},
      instructions: '支持工具、静态资源、MCP Apps UI 资源、提示词及 ping。聚合接口不支持资源模板、批处理、服务端推送、进度、任务或客户端能力回调。',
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
      const channel=await channelFor(pluginId);
      if(!Object.hasOwn(channel.capabilities??{},'prompts'))return error(-32601,'上游未声明提示词能力');
      const reply=await rpc(pluginId,method,{name:local,...(params?.arguments!==undefined&&{arguments:params.arguments})});
      return reply.error?error(-32000,'上游提示词读取失败'):result(reply.result);
    }
    if(method==='resources/list'){
      if(params?.cursor!==undefined)return error(-32602,'聚合资源列表不接受游标');
      const {entries,failures}=await discoverCapability('resources');
      const mapping=new Map<string,{pluginId:string;uri:string}>();
      const resources=new Map<string,Rpc>();
      const eligible=new Set(await candidates());
      for(const [uri,v] of session.uiResources??[]){
        if(!eligible.has(v.pluginId))continue;
        try{await channelFor(v.pluginId);resources.set(uri,{uri,name:v.name,mimeType:APP_MIME});}
        catch(failure){if(!(failure instanceof Fault)||![404,429,502,503,504].includes(failure.status))throw failure;}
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
      const ids=await candidates();
      const eligible=new Set(ids);
      const cache=session.discovery??=new Map();
      for(const id of cache.keys())if(!eligible.has(id))cache.delete(id);
      const lists=new Map<string,{tools:Rpc[];identity:string}>();
      const failures:{pluginId:string;reason:string}[]=[];
      let next=0,discoveredBytes=0,discoveredCount=0;
      async function discover(pluginId:string){
        const target=await targetOf(pluginId);
        const hit=cache.get(pluginId);
        if(hit&&hit.identity===target.identity&&hit.expiresAt>Date.now())return {tools:hit.tools,identity:target.identity};
        cache.delete(pluginId);
        const finish=budget.discovery(target.identity);
        try{
        const channel=await channelFor(pluginId,true);
        if(!Object.hasOwn(channel.capabilities??{},'tools')){finish(true);return {tools:[],identity:target.identity};}
        const list:Rpc[]=[];let cursor:string|undefined,bytes=0;
        for(let page=0;page<MAX_PAGES;page++){
          const reply=await rpc(pluginId,'tools/list',cursor?{cursor}:{});
          const payload=object(reply.result);
          if(!Array.isArray(payload?.tools))throw new Fault(502,'上游工具列表无效');
          for(const entry of payload.tools){
            const tool=object(entry);
            if(!tool||typeof tool.name!=='string'||!TOOL_NAME.test(pluginId+'--'+tool.name)||!object(tool.inputSchema))throw new Fault(502,'上游工具名称或定义不兼容');
            list.push(tool);bytes+=Buffer.byteLength(JSON.stringify(tool))+1;
            if(list.length>MAX_TOOLS||bytes>MAX_RESPONSE_BYTES)throw new Fault(502,'单插件工具列表超过上限');
          }
          if(payload.nextCursor===undefined)break;
          if(typeof payload.nextCursor!=='string'||!payload.nextCursor||payload.nextCursor===cursor||payload.nextCursor.length>2048||page===MAX_PAGES-1)throw new Fault(502,'上游工具列表分页无效或超过上限');
          cursor=payload.nextCursor;
        }
        if((await targetOf(pluginId)).identity!==target.identity)throw new Fault(503,'插件运行状态已变更');
        // Small session-local cache, never shared across authorization scopes.
        const used=[...cache.values()].reduce((n,v)=>n+v.bytes,0);
        if(used+bytes<=256*1024)cache.set(pluginId,{identity:target.identity,expiresAt:Date.now()+5000,tools:list,bytes});
        finish(true);return {tools:list,identity:target.identity};
        }catch(error){finish(false);throw error;}
      }
      const worker=async()=>{
        while(next<ids.length){
          const pluginId=ids[next++]!;
          try{
            const list=await discover(pluginId);
            discoveredCount+=list.tools.length;
            discoveredBytes+=Buffer.byteLength(JSON.stringify(list.tools));
            if(discoveredCount>MAX_TOOLS||discoveredBytes>MAX_RESPONSE_BYTES)throw new Fault(413,'聚合工具列表超过上限');
            lists.set(pluginId,list);
          }catch(failure){
            if(!(failure instanceof Fault)||![429,502,503,504].includes(failure.status))throw failure;
            failures.push({pluginId,reason:failure instanceof PluginUnavailable?'未就绪':failure.message==='插件工具发现暂时熔断'?'熔断冷却':'发现失败'});
            cache.delete(pluginId);
          }
        }
      };
      const outcomes=await Promise.allSettled(Array.from({length:Math.min(4,ids.length)},worker));
      const rejected=outcomes.find(o=>o.status==='rejected');
      if(rejected?.status==='rejected')throw rejected.reason;
      if(ids.length&&!lists.size&&failures.some(f=>f.reason!=='未就绪'))throw new Fault(502,'全部插件工具发现失败');
      // Keep deterministic ordering independent of upstream completion order.
      for(const pluginId of ids){
        const list=lists.get(pluginId);if(!list)continue;
        // Revalidate permission/state even when reading cached metadata.
        const target=await targetOf(pluginId);
        if(list.identity!==target.identity)throw new Fault(503,'插件运行状态已变更');
        for(const tool of list.tools){
          const name=pluginId+'--'+tool.name;
          if(names.has(name))throw new Fault(502,'上游工具名称重复');
          const namespaced:Rpc={...tool,name};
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
      }
      const diagnostic=failures.length?{_meta:{'mcp-suite/discoveryFailures':failures.sort((a,b)=>a.pluginId.localeCompare(b.pluginId))}}:{};
      session.uiResources=uiResources;
      return result({tools,...diagnostic});
    }
    if(method==='resources/read'){
      const uri=params?.uri;
      if(typeof uri!=='string')return error(-32602,'需要资源 URI');
      const mapped=session.uiResources?.get(uri)??session.resources?.get(uri);
      if(!mapped)return error(-32602,'资源未通过当前会话发现');
      const reply=await rpc(mapped.pluginId,method,{uri:mapped.uri});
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
      const reply = await rpc(name.slice(0, separator), method, {
        name: name.slice(separator + 2), ...(params?.arguments !== undefined && {arguments: params.arguments}),
      });
      return reply.error ? error(-32000, '上游 MCP 工具调用失败') : result(reply.result);
    }
    return error(-32601, '聚合接口不支持该方法');
  } catch (failure) {
    if (signal.aborted && res.destroyed) return;
    if (!(failure instanceof Fault)) throw failure;
    return error(-32000, failure.message);
  }
}
