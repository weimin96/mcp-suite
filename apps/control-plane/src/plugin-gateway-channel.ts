import {Fault} from './model.js';
import {APP_EXTENSION, MAX_PAGES, MAX_TOOLS, object, readRpc, rpcId, supported, TOOL_NAME, type Rpc} from './plugin-gateway-protocol.js';
import type {GatewayTrace} from './plugin-gateway-trace.js';
import {
  discard, MAX_RESPONSE_BYTES, sameTarget, upstreamRequest, upstreamSession,
  type Channel, type GatewaySessions, type Target, type UpstreamBudget, type WorkspacePrincipal,
} from './plugin-gateway-transport.js';

export type Session = ReturnType<GatewaySessions['open']>;
export type TargetOf = (id: string) => Promise<Target>;
type Progress = (pluginId: string, channel: Channel, message: Rpc) => Promise<void>;
// Valid only for immediate dispatch. The target holds a request credential;
// the channel kept on the session never contains it.
type Admission = {pluginId: string; target: Target; channel: Channel};
const UPSTREAM_TIMEOUT = 15_000;

export function channelClient(session: Session, sessions: GatewaySessions, targetOf: TargetOf,
  budget: UpstreamBudget, signal: AbortSignal, trace: GatewayTrace, progress?: Progress) {

  async function post({pluginId, target, channel}: Admission, body: Rpc, beforeDispatch?: () => void, workspace?: WorkspacePrincipal) {
    const release = budget.acquire(pluginId);
    try {
      signal.throwIfAborted();
      sessions.assertOpen(session);
      beforeDispatch?.();
      const end = trace.begin('upstream', pluginId);
      let response: globalThis.Response | undefined;
      try {
        const pending = upstreamRequest(target, 'POST', AbortSignal.any([signal, AbortSignal.timeout(UPSTREAM_TIMEOUT)]), {
          body: {jsonrpc: '2.0', ...body}, upstreamId: channel.upstreamId, protocol: channel.protocol, traceId: trace.id, workspace,
        });
        if (body.method === 'tools/call') trace.dispatched(pluginId, object(body.params)?.name);
        response = await pending;
        if (!rpcId(body.id)) {
          if (response.status !== 202 && response.status !== 204) throw new Fault(502, '上游 MCP 拒绝初始化通知');
          end();
          return;
        }
        const upstreamId = upstreamSession(response);
        if (upstreamId !== undefined && body.method !== 'initialize' && upstreamId !== channel.upstreamId) {
          throw new Fault(502, '上游 MCP 会话 ID 意外变更');
        }
        const reply = await readRpc(response, body.id,
          body.method === 'tools/call' && progress ? message => progress(pluginId, channel, message) : undefined);
        if (body.method === 'initialize') channel.upstreamId = upstreamId;
        const businessError = body.method === 'tools/call' && object(reply.result)?.isError === true;
        if (reply.error) trace.mark('upstream_error');
        else if (businessError) trace.mark('tool_error');
        end(Boolean(reply.error) || businessError);
        return reply;
      } catch (error) {
        end(true);
        trace.mark(signal.aborted ? 'cancelled' : 'upstream_error');
        throw error;
      } finally {
        if (response) discard(response);
      }
    } finally { release(); }
  }

  async function fresh(pluginId: string, channel: Channel): Promise<Admission> {
    const target = await targetOf(pluginId);
    sessions.assertOpen(session);
    sameTarget(channel, target);
    return {pluginId, target, channel};
  }

  async function channelFor(pluginId: string, refresh = false, current?: Target): Promise<Admission> {
    const target = current ?? await targetOf(pluginId);
    const existing = session.channels.get(pluginId);
    if (existing) {
      if (existing.target.identity === target.identity) return {pluginId, target, channel: existing};
      if (!refresh) sameTarget(existing, target);
      session.channels.delete(pluginId);
      session.discovery?.delete(pluginId);
      for (const map of [session.uiResources, session.resources, session.templates, session.tasks]) {
        if (map) for (const [uri, entry] of map) if (entry.pluginId === pluginId) map.delete(uri);
      }
    }
    const channel: Channel = {target: {url: target.url, identity: target.identity}};
    const reply = await post({pluginId, channel, target}, {id: 1, method: 'initialize', params: {
      protocolVersion: session.protocol, capabilities: session.uiCapability ? {extensions: {[APP_EXTENSION]: session.uiCapability}} : {},
      clientInfo: {name: 'mcp-suite-gateway', version: '1.0.0'},
    }});
    const version = object(reply?.result)?.protocolVersion;
    if (!supported(version)) throw new Fault(502, '上游 MCP 初始化失败或协议版本不兼容');
    channel.protocol = version;
    channel.capabilities = object(object(reply?.result)?.capabilities) ?? {};
    const admitted = await fresh(pluginId, channel);
    sessions.bind(session, pluginId, channel);
    try {
      await post(admitted, {method: 'notifications/initialized'});
      return await fresh(pluginId, channel);
    } catch (failure) {
      session.channels.delete(pluginId);
      throw failure;
    }
  }

  async function rpc(pluginId: string, method: string, params: Rpc = {}, current?: Admission,
    beforeDispatch?: () => void, workspace?: WorkspacePrincipal) {
    const admitted = current ?? await channelFor(pluginId, method.endsWith('/list'));
    if (admitted.pluginId !== pluginId) throw new Fault(403, '插件授权未通过');
    const response = await post(admitted, {id: 2, method, params}, beforeDispatch, workspace);
    if (!response) throw new Fault(502, '上游 MCP 缺少工具响应');
    await fresh(pluginId, admitted.channel);
    return response;
  }

  async function tools(admitted: Admission, beforeDispatch?: () => void) {
    const {pluginId, channel} = admitted;
    const prefix = session.route ? '' : pluginId + '--';
    const list: Rpc[] = [];
    let cursor: string | undefined, bytes = 0;
    if (!Object.hasOwn(channel.capabilities ?? {}, 'tools')) return {list, bytes};
    for (let page = 0; page < MAX_PAGES; page++) {
      const current = page === 0 ? admitted : await fresh(pluginId, channel);
      const reply = await rpc(pluginId, 'tools/list', cursor ? {cursor} : {}, current, beforeDispatch);
      const payload = object(reply.result);
      if (!Array.isArray(payload?.tools)) throw new Fault(502, '上游工具列表无效');
      for (const entry of payload.tools) {
        const tool = object(entry);
        if (!tool || typeof tool.name !== 'string' || !TOOL_NAME.test(prefix + tool.name) ||
            !object(tool.inputSchema)) throw new Fault(502, '上游工具名称或定义不兼容');
        list.push(tool);
        bytes += Buffer.byteLength(JSON.stringify(tool)) + 1;
        if (list.length > MAX_TOOLS || bytes > MAX_RESPONSE_BYTES) throw new Fault(502, '单插件工具列表超过上限');
      }
      if (payload.nextCursor === undefined) break;
      if (typeof payload.nextCursor !== 'string' || !payload.nextCursor || payload.nextCursor === cursor ||
          payload.nextCursor.length > 2048 || page === MAX_PAGES - 1) throw new Fault(502, '上游工具列表分页无效或超过上限');
      cursor = payload.nextCursor;
    }
    return {list, bytes};
  }

  return {channelFor, rpc, tools};
}
