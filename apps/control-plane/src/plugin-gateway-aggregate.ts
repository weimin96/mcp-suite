import type {Request, Response} from 'express';
import {Fault} from './model.js';
import {
  discard, MAX_RESPONSE_BYTES, mediaType, PluginUnavailable, sameTarget, upstreamRequest, upstreamSession,
  type Channel, type GatewaySessions, type Target,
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
  targetOf: TargetOf, candidates: () => Promise<string[]>, signal: AbortSignal,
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

  async function post(target: Target, channel: Channel, body: Rpc) {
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
  }

  async function channelFor(pluginId: string) {
    const target = await targetOf(pluginId);
    const existing = session.channels.get(pluginId);
    if (existing) {
      sameTarget(existing, target);
      return existing;
    }
    const channel: Channel = {target: {url: target.url, identity: target.identity}};
    const reply = await post(target, channel, {id: 1, method: 'initialize', params: {
      protocolVersion: session.protocol, capabilities: session.uiCapability?{extensions:{[APP_EXTENSION]:session.uiCapability}}:{}, clientInfo: {name: 'mcp-suite-gateway', version: '1.0.0'},
    }});
    const version = object(reply?.result)?.protocolVersion;
    if (!supported(version)) throw new Fault(502, '上游 MCP 初始化失败或协议版本不兼容');
    channel.protocol = version;
    // Recheck revocation/state after the upstream handshake before sending its next request.
    const admitted = await targetOf(pluginId);
    sameTarget(channel, admitted);
    sessions.bind(session, pluginId, channel);
    try {
      await post(admitted, channel, {method: 'notifications/initialized'});
    } catch (failure) {
      session.channels.delete(pluginId);
      throw failure;
    }
    return channel;
  }

  const rpc = async (pluginId: string, method: string, params: Rpc = {}) => {
    const channel = await channelFor(pluginId);
    const target = await targetOf(pluginId);
    sameTarget(channel, target);
    const response = await post(target, channel, {id: 2, method, params});
    if (!response) throw new Fault(502, '上游 MCP 缺少工具响应');
    return response;
  };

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
      protocolVersion: session.protocol, capabilities: {tools: {},...(session.uiCapability&&{resources:{}})},
      serverInfo: {name: 'mcp-suite-gateway', version: '1.0.0'},
      instructions: '支持 tools/list、tools/call、MCP Apps UI 资源和 ping。聚合接口不支持批处理、服务端推送、进度、任务或客户端能力回调。',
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
    if (method === 'tools/list'||method==='resources/list') {
      if (params?.cursor !== undefined) return error(-32602, '聚合工具列表不接受游标');
      const tools: Rpc[] = [];
      const names = new Set<string>();
      let toolBytes = 0;
      const uiResources=new Map<string,{pluginId:string;uri:string;name:string}>();
      for (const pluginId of await candidates()) {
        let cursor: string | undefined;
        for (let page = 0; page < MAX_PAGES; page++) {
          let reply: Rpc;
          try { reply = await rpc(pluginId, 'tools/list', cursor ? {cursor} : {}); } catch (failure) {
            if (page === 0 && failure instanceof PluginUnavailable) break;
            throw failure;
          }
          const list = object(reply.result);
          if (!Array.isArray(list?.tools)) throw new Fault(502, '上游工具列表无效');
          for (const entry of list.tools) {
            const tool = object(entry);
            const name = typeof tool?.name === 'string' ? pluginId + '--' + tool.name : '';
            if (!tool || !tool.name || !TOOL_NAME.test(name) || names.has(name) || !object(tool.inputSchema)) {
              throw new Fault(502, '上游工具名称或定义不兼容');
            }
            if (tools.length >= MAX_TOOLS) throw new Fault(502, '聚合工具列表超过上限');
            const namespaced:Rpc = {...tool, name};
            const meta=object(tool._meta),ui=object(meta?.ui);
            const uri=ui?.resourceUri??meta?.['ui/resourceUri'];
            if(uri!==undefined){
              if(!uiUri(uri))throw new Fault(502,'上游 MCP Apps 资源 URI 无效');
              // A session-local mapping is both collision-free and capability-scoped.
              const mapped='ui://mcp-suite/'+pluginId+'/'+Buffer.from(uri).toString('base64url');
              uiResources.set(mapped,{pluginId,uri,name:String(tool.title??tool.name)});
              namespaced._meta={...meta,ui:{...ui,resourceUri:mapped},'ui/resourceUri':mapped};
            }
            toolBytes += Buffer.byteLength(JSON.stringify(namespaced)) + 1;
            if (toolBytes > MAX_RESPONSE_BYTES) throw new Fault(502, '聚合工具列表过大');
            names.add(name);
            tools.push(namespaced);
          }
          if (list.nextCursor === undefined) break;
          if (typeof list.nextCursor !== 'string' || !list.nextCursor || list.nextCursor === cursor ||
              list.nextCursor.length > 2048 || page === MAX_PAGES - 1) {
            throw new Fault(502, '上游工具列表分页无效或超过上限');
          }
          cursor = list.nextCursor;
        }
      }
      session.uiResources=uiResources;
      if(method==='resources/list')return result({resources:[...uiResources].map(([uri,v])=>({uri,name:v.name,mimeType:APP_MIME}))});
      return result({tools});
    }
    if(method==='resources/read'){
      const uri=params?.uri;
      if(typeof uri!=='string')return error(-32602,'需要资源 URI');
      const mapped=session.uiResources?.get(uri);
      if(!mapped)return error(-32602,'资源未通过当前会话工具发现');
      const reply=await rpc(mapped.pluginId,method,{uri:mapped.uri});
      const payload=object(reply.result);
      if(reply.error||!Array.isArray(payload?.contents)||payload.contents.length!==1)return error(-32000,'上游 UI 资源读取失败');
      const content=object(payload.contents[0]);
      if(!content||content.uri!==mapped.uri||content.mimeType!==APP_MIME||
        (typeof content.text==='string')===(typeof content.blob==='string'))return error(-32000,'上游 UI 资源格式无效');
      return result({...payload,contents:[{...content,uri}]});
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
