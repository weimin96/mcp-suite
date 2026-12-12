import type {GatewayCredential} from './plugin-access.js';
import type {gatewayAccess} from './plugin-gateway-access.js';
import {channelClient} from './plugin-gateway-channel.js';
import {object, PROTOCOLS, TOOL_NAME} from './plugin-gateway-protocol.js';
import type {GatewayTraces} from './plugin-gateway-trace.js';
import {discard, REQUEST_TIMEOUT, sameTarget, upstreamRequest, type GatewaySessions, type UpstreamBudget} from './plugin-gateway-transport.js';
import {Fault} from './model.js';

type ToolSpec = {method: 'tools/list' | 'tools/call'; params?: Record<string, unknown>};

// A workspace gets a bounded, one-operation gateway session, not an unchecked
// HTTP transport. The access snapshot and its upstream credentials stay here.
export function workspaceTool(sessions: GatewaySessions, budget: UpstreamBudget,
  access: ReturnType<typeof gatewayAccess>, traces: GatewayTraces) {
  return async function runPluginTool(credential: GatewayCredential, id: string, spec: ToolSpec,
    cancelled: AbortSignal, beforeDispatch?: () => void): Promise<Record<string, unknown>> {
    const trace = traces.open('workspace');
    trace.method(spec.method);
    const signal = AbortSignal.any([cancelled, AbortSignal.timeout(REQUEST_TIMEOUT)]);
    let session: ReturnType<GatewaySessions['open']> | undefined;
    let release: (() => void) | undefined;
    try {
      if (credential.kind !== 'plugin' || credential.sourceId || !credential.spaceId) {
        throw new Fault(403, '工作空间工具需要普通插件访问密钥');
      }
      const {method, params = {}} = spec;
      if (method !== 'tools/list' && method !== 'tools/call') throw new Fault(400, '不支持的工作空间操作');
      if (method === 'tools/call' && (typeof params.name !== 'string' || !TOOL_NAME.test(params.name) ||
          params.arguments !== undefined && !object(params.arguments))) throw new Fault(400, '无效的工作空间工具参数');
      if (Buffer.byteLength(JSON.stringify(params)) > 1024 * 1024) throw new Fault(413, '工具请求过大');
      signal.throwIfAborted();
      session = sessions.open('plugin:' + credential.id, id);
      release = sessions.begin(session, 1);
      session.protocol = PROTOCOLS[0];
      const sessionId = session.id;
      const resolve = (pluginId: string) => access.targetFor(pluginId, credential, sessionId, undefined, trace);
      const client = channelClient(session, sessions, resolve, budget, signal, trace);
      const admitted = await client.channelFor(id);
      let result: Record<string, unknown>;
      if (method === 'tools/list') {
        const tools = await trace.measure('discovery', () => client.tools(admitted, beforeDispatch));
        result = {tools: tools.list};
      } else {
        if (!Object.hasOwn(admitted.channel.capabilities ?? {}, 'tools')) throw new Fault(409, '上游未声明工具能力');
        const reply = await client.rpc(id, method, {name: params.name, arguments: params.arguments ?? {}}, admitted, beforeDispatch);
        const payload = object(reply.result);
        if (reply.error || !payload) throw new Fault(502, '上游 MCP 工具调用失败');
        result = payload;
      }
      // Cleanup is optional and cannot turn a revoked result into a success.
      if (admitted.channel.upstreamId) {
        const current = await resolve(id);
        sameTarget(admitted.channel, current);
        try {
          discard(await upstreamRequest(current, 'DELETE', AbortSignal.any([signal, AbortSignal.timeout(1500)]), {
            upstreamId: admitted.channel.upstreamId, protocol: admitted.channel.protocol, traceId: trace.id,
          }));
        } catch { /* Caller cannot reuse this ephemeral session. */ }
        sameTarget(admitted.channel, await resolve(id));
      }
      signal.throwIfAborted();
      trace.responding();
      trace.finish(0);
      return result;
    } catch (error) {
      trace.finish(error instanceof Fault ? error.status : 500, signal.aborted);
      throw error;
    } finally {
      release?.();
      if (session) sessions.close(session);
    }
  };
}
