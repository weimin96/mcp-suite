import {Fault} from './model.js';
import {discard, MAX_RESPONSE_BYTES, mediaType} from './plugin-gateway-transport.js';

// Streamable HTTP versions supported by the P0 JSON tools gateway.
export const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26'] as const;
export const MAX_TOOLS = 512;
export const MAX_PAGES = 8;
export const APP_EXTENSION='io.modelcontextprotocol/ui';
export const TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;
export type RpcId = string | number;
export type Rpc = Record<string, unknown>;

export function object(value: unknown): Rpc | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Rpc : undefined;
}

export function rpcId(value: unknown): value is RpcId {
  return typeof value === 'string' || typeof value === 'number' && Number.isFinite(value);
}

export function isInitialize(body: unknown) {
  const request = object(body);
  return request?.jsonrpc === '2.0' && request.method === 'initialize' && rpcId(request.id);
}

export function supported(value: unknown): value is typeof PROTOCOLS[number] {
  return PROTOCOLS.some(version => version === value);
}

async function decodeRpc(text: string, id: RpcId,onNotification?:(message:Rpc)=>Promise<void>) {
  let value: Rpc | undefined;
  try { value = object(JSON.parse(text)); } catch { throw new Fault(502, '上游 MCP 响应包含无效 JSON'); }
  if (value?.jsonrpc !== '2.0') throw new Fault(502, '上游 MCP 响应无效');
  if (value.method !== undefined && value.id === undefined){await onNotification?.(value);return undefined;} // Upstream notifications only.
  if (value.id !== id || (!object(value.result) && !object(value.error))) {
    throw new Fault(502, '上游 MCP 返回不支持的消息');
  }
  return value;
}

export async function readRpc(response: globalThis.Response, id: RpcId,onNotification?:(message:Rpc)=>Promise<void>) {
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
          const reply = await decodeRpc(buffered, id,onNotification);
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
          const reply = await decodeRpc(data, id,onNotification);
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
