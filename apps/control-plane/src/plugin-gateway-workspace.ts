import type {GatewayCredential} from './plugin-access.js';
import type {gatewayAccess} from './plugin-gateway-access.js';
import {transientMcp} from './plugin-gateway-transient.js';
import {object, TOOL_NAME} from './plugin-gateway-protocol.js';
import type {GatewayTrace, GatewayTraces} from './plugin-gateway-trace.js';
import {REQUEST_TIMEOUT, type GatewaySessions, type UpstreamBudget} from './plugin-gateway-transport.js';
import {Fault} from './model.js';

type ToolSpec = {method: 'tools/list' | 'tools/call'; params?: Record<string, unknown>};

// A workspace gets a bounded, one-operation gateway session, not an unchecked
// HTTP transport. The access snapshot and its upstream credentials stay here.
export function workspaceTool(sessions: GatewaySessions, budget: UpstreamBudget,
  access: ReturnType<typeof gatewayAccess>, traces: GatewayTraces, requestTrace?: GatewayTrace) {
  return async function runPluginTool(credential: GatewayCredential, id: string, spec: ToolSpec,
    cancelled: AbortSignal, beforeDispatch?: () => void): Promise<Record<string, unknown>> {
    const trace = requestTrace ?? traces.open('workspace');
    if (!requestTrace) trace.method(spec.method);
    const signal = AbortSignal.any([cancelled, AbortSignal.timeout(REQUEST_TIMEOUT)]);
    try {
      if (credential.kind !== 'plugin' || credential.sourceId || !credential.spaceId) {
        throw new Fault(403, '工作空间工具需要普通插件访问密钥');
      }
      const principal = {keyId: credential.id, spaceId: credential.spaceId};
      const {method, params = {}} = spec;
      if (method !== 'tools/list' && method !== 'tools/call') throw new Fault(400, '不支持的工作空间操作');
      if (method === 'tools/call' && (typeof params.name !== 'string' || !TOOL_NAME.test(params.name) ||
          params.arguments !== undefined && !object(params.arguments))) throw new Fault(400, '无效的工作空间工具参数');
      if (Buffer.byteLength(JSON.stringify(params)) > 1024 * 1024) throw new Fault(413, '工具请求过大');
      const result = await transientMcp(sessions, budget, 'plugin:' + credential.id, id,
        sessionId => access.targetFor(id, credential, sessionId, undefined, trace), signal, trace,
        async (client, admitted) => {
          if (method === 'tools/list') {
            const tools = await trace.measure('discovery', () => client.tools(admitted, beforeDispatch));
            return {tools: tools.list};
          }
          if (!Object.hasOwn(admitted.channel.capabilities ?? {}, 'tools')) throw new Fault(409, '上游未声明工具能力');
          if (!admitted.target.token) throw new Fault(403, '工作空间调用需要已认证的上游工具');
          const reply = await client.rpc(id, method, {name: params.name, arguments: params.arguments ?? {}},
            admitted, beforeDispatch, principal);
          const payload = object(reply.result);
          if (reply.error || !payload) throw new Fault(502, '上游 MCP 工具调用失败');
          return payload;
        });
      if (!requestTrace) { trace.responding(); trace.finish(0); }
      return result;
    } catch (error) {
      if (!requestTrace) trace.finish(error instanceof Fault ? error.status : 500, signal.aborted);
      throw error;
    }
  };
}
