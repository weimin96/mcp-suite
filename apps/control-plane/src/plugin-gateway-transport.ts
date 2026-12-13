import {randomUUID} from 'node:crypto';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import type {Response as ExpressResponse} from 'express';
import type {GatewayTrace} from './plugin-gateway-trace.js';
import type {TaskBinding} from './plugin-task-bindings.js';
import type {ResourceTemplateBinding} from './plugin-resource-templates.js';
import {digest, Fault} from './model.js';

export const REQUEST_TIMEOUT = 60_000;
export const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_SESSIONS = 256;
const MAX_KEY_SESSIONS = 8;
const MAX_ACTIVE = 128;
const MAX_UPSTREAM_IDS = 8192;
const IDLE_TTL = 10 * 60_000;
const MAX_TTL = 30 * 60_000;
const SESSION_ID = /^[!-~]{1,256}$/;

export type Target = {url: string; token?: string; identity: string; traceparent?:string; traceProof?:string};
export type WorkspacePrincipal = Readonly<{spaceId: string; keyId: string}>;
export type Channel = {target: Pick<Target, 'url'|'identity'>; upstreamId?: string; protocol?: string;capabilities?:Record<string,unknown>};
export class PluginUnavailable extends Fault {
  constructor() { super(503, '插件 MCP 未就绪'); }
}
type Session = {
  id: string;
  owner: string;
  route: string;
  expiresAt: number;
  deadline: number;
  active: number;
  initialized: boolean;
  channels: Map<string, Channel>;
  protocol?: string;
  uiCapability?: Record<string,unknown>;
  uiResources?:Map<string,{pluginId:string;uri:string;name:string}>;
  resources?:Map<string,{pluginId:string;uri:string}>;
  templates?:Map<string,ResourceTemplateBinding>;
  tasks?:Map<string,TaskBinding>;
  ready?: boolean;
  discovery?:Map<string,{identity:string;expiresAt:number;tools:Record<string,unknown>[];bytes:number}>;
};

export class GatewaySessions {
  private readonly sessions = new Map<string, Session>();
  private readonly upstreamIds = new Map<string, number>();
  private active = 0;

  private prune(now: number) {
    for (const [id, session] of this.sessions) {
      if (!session.active && session.expiresAt <= now) this.sessions.delete(id);
    }
  }

  open(owner: string, route: string) {
    const now = Date.now();
    this.prune(now);
    if (this.sessions.size >= MAX_SESSIONS ||
        [...this.sessions.values()].filter(session => session.owner === owner).length >= MAX_KEY_SESSIONS) {
      throw new Fault(429, 'MCP 会话数量已达上限');
    }
    const session: Session = {
      id: randomUUID(), owner, route, expiresAt: now + IDLE_TTL, deadline: now + MAX_TTL,
      active: 0, initialized: false, channels: new Map(),
    };
    this.sessions.set(session.id, session);
    return session;
  }

  get(owner: string, route: string, id: string) {
    this.prune(Date.now());
    const session = this.sessions.get(id);
    if (!session?.initialized || session.owner !== owner || session.route !== route || session.expiresAt <= Date.now()) {
      throw new Fault(404, 'MCP 会话不存在或已过期');
    }
    return session;
  }

  begin(session: Session, limit: number) {
    if (this.active >= MAX_ACTIVE || session.active >= limit) throw new Fault(429, '并发 MCP 请求过多');
    this.active++;
    session.active++;
    session.expiresAt = Math.min(session.deadline, Date.now() + IDLE_TTL);
    return () => {
      this.active--;
      session.active--;
      this.prune(Date.now());
    };
  }

  close(session: Session) {
    this.sessions.delete(session.id);
  }

  assertOpen(session: Session) {
    if (this.sessions.get(session.id) !== session || session.deadline <= Date.now()) {
      throw new Fault(404, 'MCP 会话已关闭或已过期');
    }
  }

  revoke(owner: string) {
    for (const session of this.sessions.values()) {
      if (session.owner === owner) this.close(session);
    }
  }

  bind(session: Session, id: string, channel: Channel) {
    this.assertOpen(session);
    if (channel.upstreamId) {
      const now = Date.now();
      for (const [identity, expiresAt] of this.upstreamIds) {
        if (expiresAt <= now) this.upstreamIds.delete(identity);
      }
      const identity = JSON.stringify([runtimeOrigin(new URL(channel.target.url)), channel.upstreamId]);
      if (this.upstreamIds.has(identity)) throw new Fault(502, '上游 MCP 会话 ID 冲突');
      if (this.upstreamIds.size >= MAX_UPSTREAM_IDS) throw new Fault(429, '上游 MCP 会话数量已达上限');
      // Retain the binding briefly beyond the gateway lifetime. A runtime may still accept its ID after DELETE or revocation.
      this.upstreamIds.set(identity, session.deadline + MAX_TTL);
    }
    session.channels.set(id, channel);
  }
}

export function runtimeOrigin(endpoint: URL) {
  return endpoint.protocol + '//' + endpoint.hostname.replace(/\.$/, '') + (endpoint.port ? ':' + endpoint.port : '');
}

export function targetIdentity(generation: string, url: string, token: string | undefined) {
  return digest(JSON.stringify([generation, url, token]));
}

export function sameTarget(channel: Channel, target: Target) {
  if (channel.target.identity !== target.identity) throw new Fault(404, '上游 MCP 会话已失效');
}

export function upstreamSession(response: globalThis.Response) {
  const id = response.headers.get('mcp-session-id') ?? undefined;
  if (id !== undefined && (!SESSION_ID.test(id) || id.includes(','))) {
    throw new Fault(502, '上游 MCP 会话 ID 无效');
  }
  return id;
}

// Bound independently of gateway sessions, by registered plugin ID.
// Read-only discovery gets a bounded failure circuit; tool calls are never replayed.
export class UpstreamBudget {
  private readonly active=new Map<string,number>();
  private readonly circuits=new Map<string,{failures:number;until:number;probe:boolean}>();
  acquire(pluginId:string){
    const count=this.active.get(pluginId)??0;
    if(count>=16)throw new Fault(429,'插件并发请求已达上限');
    this.active.set(pluginId,count+1);
    let released=false;
    return ()=>{if(released)return;released=true;const left=(this.active.get(pluginId)??1)-1;if(left)this.active.set(pluginId,left);else this.active.delete(pluginId);};
  }
  discovery(identity:string,now=Date.now()){
    const existing=this.circuits.get(identity);
    if(existing&&existing.failures>=2&&(existing.until>now||existing.probe))throw new Fault(503,'插件工具发现暂时熔断');
    if(existing&&existing.failures>=2)existing.probe=true;
    let finished=false;
    return (success:boolean,failedAt=Date.now())=>{
      if(finished)return;finished=true;
      if(success){this.circuits.delete(identity);return;}
      if(this.circuits.size>=1024&&!this.circuits.has(identity)){
        for(const [key,value] of this.circuits)if(!value.probe&&value.until<=failedAt)this.circuits.delete(key);
        if(this.circuits.size>=1024)return;
      }
      const old=this.circuits.get(identity);
      const count=old?.failures===1&&old.until<=failedAt?1:Math.min(2,(old?.failures??0)+1);
      this.circuits.set(identity,{failures:count,until:failedAt+(count>=2?15_000:30_000),probe:false});
    };
  }
}
export function upstreamRequest(
  target: Target, method: string, signal: AbortSignal,
  {accept, body, upstreamId, protocol, cesiumSession, traceId, workspace}: {
    accept?: string; body?: unknown; upstreamId?: string; protocol?: string;
    cesiumSession?: string; traceId?: string; workspace?: WorkspacePrincipal;
  } = {},
) {
  const headers = new Headers({accept: accept ?? 'application/json, text/event-stream'});
  setTraceHeaders(headers,target,traceId);
  // Both identifiers are generated from verified control-plane credentials.
  // Never forward equivalent caller-supplied headers or use them as bearer auth.
  if (workspace) {
    if (!target.token || method !== 'POST' || (body as {method?: unknown})?.method !== 'tools/call') {
      throw new Fault(403, '工作空间调用需要已认证的上游工具');
    }
    headers.set('X-MCP-Workspace-Space', workspace.spaceId);
    headers.set('X-MCP-Workspace-Key-Id', workspace.keyId);
  }
  if (target.token) headers.set('authorization', 'Bearer ' + target.token);
  if (upstreamId) headers.set('mcp-session-id', upstreamId);
  if (protocol) headers.set('mcp-protocol-version', protocol);
  if (cesiumSession !== undefined) {
    headers.set('x-cesium-session-id', cesiumSession);
    if (body && typeof body === 'object' && 'method' in body && typeof body.method === 'string') {
      headers.set('mcp-method', body.method);
      const params = 'params' in body && body.params && typeof body.params === 'object' ? body.params : undefined;
      const name = params && ('name' in params ? params.name : 'uri' in params ? params.uri : undefined);
      if (typeof name === 'string' && /^[!-~]{1,2048}$/.test(name)) headers.set('mcp-name', name);
    }
  }
  if (body !== undefined) headers.set('content-type', 'application/json');
  return fetch(target.url, {
    method, headers, signal, redirect: 'error',
    body: body === undefined ? undefined : JSON.stringify(body),
  }).catch(() => {
    throw new Fault(signal.aborted ? 504 : 502, signal.aborted ? '上游 MCP 请求已超时或取消' : '无法连接上游 MCP');
  });
}

export function setTraceHeaders(headers:Headers,target:Target,traceId?:string){
  if(!traceId)return;
  headers.set('X-MCP-Trace-Id',traceId);
  if(target.traceparent?.startsWith('00-'+traceId.replaceAll('-','')+'-')){
    headers.set('traceparent',target.traceparent);
    if(target.traceProof)headers.set('x-mcp-suite-trace-proof',target.traceProof);
  }
}

export function mediaType(response: globalThis.Response) {
  return response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
}

export function discard(response: globalThis.Response) {
  if (response.body && !response.body.locked) void response.body.cancel().catch(() => {});
}

// Direct observation and aggregate decoding must agree on notification and
// result boundaries, including multi-line payloads and split CRLF sequences.
export function nextSseEvent(buffered: string) {
  const boundary = /\r?\n\r?\n|\r\r/.exec(buffered);
  if (!boundary) return;
  const data = buffered.slice(0, boundary.index).split(/\r\n|\n|\r/).filter(line => line.startsWith('data:'))
    .map(line => line.slice(5).replace(/^ /, '')).join('\n');
  return {data, rest: buffered.slice(boundary.index + boundary[0].length)};
}

export async function forwardMcp(upstream: globalThis.Response, res: ExpressResponse, signal: AbortSignal,
  {trace, check, toolId}: {trace: GatewayTrace; check: () => Promise<void>; toolId?: unknown}) {
  // A successful upstream POST does not authorize returning bytes after a
  // revocation, a reconnect to another generation, or a session transfer.
  await check();
  trace.responding();
  const type = mediaType(upstream);
  res.status(upstream.status);
  if (upstream.status === 202 || upstream.status === 204 || upstream.status === 205) {
    if (toolId !== undefined) trace.markIfUnset('unverified');
    discard(upstream);
    res.end();
    return;
  }
  if (!upstream.body || (type !== 'application/json' && type !== 'text/event-stream')) {
    if (upstream.body && upstream.ok) throw new Fault(502, '上游 MCP 响应类型无效');
    discard(upstream);
    res.end();
    return;
  }
  res.set('Content-Type', type + '; charset=utf-8');
  if (type === 'text/event-stream') {
    res.set('X-Accel-Buffering', 'no');
    res.flushHeaders();
  }
  const source = Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]);
  // Also check idle connections: revocation must not require another event.
  let checking: Promise<void> | undefined;
  const verify = () => checking ??= check().finally(() => { checking = undefined; });
  const timer = setInterval(() => {
    if (!checking) void verify().catch(error => source.destroy(error));
  }, 2000);
  timer.unref();
  const observe = toolId !== undefined && upstream.ok ? observeReply(type, trace, toolId) : undefined;
  try {
    await pipeline(source, async function* (chunks) {
      let size = 0;
      for await (const chunk of chunks) {
        size += chunk.length;
        if (size > MAX_RESPONSE_BYTES) throw new Fault(502, '上游 MCP 响应过大');
        await verify();
        observe?.(chunk);
        yield chunk;
      }
      observe?.();
    }, res, {signal});
  } finally { clearInterval(timer); }
}

// Pass-through responses are not transformed or persisted. Inspect only
// bounded JSON envelopes to distinguish MCP failures from HTTP 200 transport.
function observeReply(type: string, trace: GatewayTrace, id: unknown) {
  const decoder = new TextDecoder();
  let pending = '', done = false;
  const inspect = (raw: string) => {
    let value: {jsonrpc?: unknown; id?: unknown; error?: unknown; result?: {isError?: unknown}} | null;
    try { value = JSON.parse(raw); }
    catch { return; } // Non-RPC SSE events are allowed.
    if (value?.jsonrpc !== '2.0' || value.id !== id) return;
    if (value.error) trace.mark('upstream_error');
    else if (!value.result || typeof value.result !== 'object' || Array.isArray(value.result)) return;
    else if (value.result.isError === true) trace.mark('tool_error');
    done = true;
  };
  return (chunk?: Uint8Array) => {
    if (done) return;
    pending += decoder.decode(chunk, {stream: chunk !== undefined});
    if (pending.length > 256 * 1024) {
      pending = '';
      done = true;
      trace.markIfUnset('unverified');
      return;
    }
    if (type === 'application/json') {
      if (!chunk) inspect(pending);
    } else {
      while (!done) {
        const event = nextSseEvent(pending);
        if (!event) break;
        pending = event.rest;
        if (event.data) inspect(event.data);
      }
    }
    if (done) pending = '';
    else if (!chunk) trace.markIfUnset('unverified');
  };
}
