import {randomUUID} from 'node:crypto';
import type {RequestHandler} from 'express';
import {isControlUuid} from '@mcp-suite/control-contracts';
import {isPluginId} from '@mcp-suite/control-contracts/plugin-manifest';
import {listWindow} from './list-window.js';
import {digest, Fault} from './model.js';
import {TOOL_NAME} from './plugin-gateway-protocol.js';

const METHODS = new Set(['initialize', 'notifications/initialized', 'tools/list', 'tools/call', 'ping',
  'capabilities/search', 'capabilities/contract', 'artifacts/register', 'input', 'advance', 'reconcile',
  'runs/create', 'runs/approve', 'runs/cancel',
  'resources/list', 'resources/read', 'resources/templates/list', 'prompts/list', 'prompts/get',
  'tasks/get', 'tasks/list', 'tasks/result', 'tasks/cancel', 'GET', 'DELETE', 'download', 'discover', 'read', 'call']);
type Route = 'direct' | 'aggregate' | 'preview' | 'artifact' | 'workspace';
type Stage = 'identity' | 'authorization' | 'discovery' | 'routing' | 'upstream' | 'artifact' | 'response';
type Outcome = 'ok' | 'rejected' | 'upstream_error' | 'tool_error' | 'partial' | 'unverified' | 'cancelled' | 'failed';
type Span = {stage: Stage; durationMs: number; count: number; failures: number};
type PluginSpan = {pluginId: string; version: string; revision: number; upstreamMs: number; upstreamCalls: number; failures: number;
  toolDispatches: number; toolFingerprints: string[]};
type Entry = {
  traceId: string; startedAt: string; method: string; route: Route; pluginIds: string[]; plugins: PluginSpan[];
  durationMs: number; httpStatus: number; status: Outcome; stages: Span[];
};

const round = (ms: number) => Math.round(ms * 100) / 100;
const TTL_MS = 15 * 60_000;
const LIMIT = 512;

// Only structured, finite metadata may enter this bounded process-local ledger.
// No headers, URLs, file names, raw method names, arguments, errors or payloads.
export class GatewayTraces {
  private readonly records: {entry: Entry; expires: number}[] = [];

  private prune(now: number) {
    while (this.records.length && this.records[0].expires <= now) this.records.shift();
  }

  open(route: Route) {
    return new GatewayTrace(route, entry => {
      const now = performance.now();
      this.prune(now);
      if (this.records.length >= LIMIT) this.records.shift();
      this.records.push({entry, expires: now + TTL_MS});
    });
  }

  http(route: Route): RequestHandler {
    return (req, res, next) => {
      const trace = this.open(route);
      trace.method(req.method);
      res.locals.gatewayTrace = trace;
      res.set('X-MCP-Trace-Id', trace.id);
      res.once('finish', () => trace.finish(res.statusCode));
      res.once('close', () => trace.finish(res.headersSent ? res.statusCode : 0, !res.writableFinished));
      next();
    };
  }

  recent(query: Record<string, unknown>) {
    const {pluginId, traceId} = query;
    if (pluginId !== undefined && !isPluginId(pluginId) || traceId !== undefined && !isControlUuid(traceId)) {
      throw new Fault(400, '无效的插件或追踪 ID');
    }
    const page = listWindow(query) ?? {limit: 50, offset: 0};
    this.prune(performance.now());
    return this.records.map(r => r.entry).reverse()
      .filter(entry => (pluginId === undefined || entry.pluginIds.includes(pluginId as string)) &&
        (traceId === undefined || entry.traceId === traceId))
      .slice(page.offset, page.offset + page.limit);
  }
}

export class GatewayTrace {
  readonly id = randomUUID();
  private readonly at = new Date().toISOString();
  private readonly clock = performance.now();
  private readonly spans = new Map<Stage, Span>();
  private readonly plugins = new Map<string, PluginSpan>();
  private readonly pending = new Set<(failed?: boolean) => void>();
  private outcome?: Outcome;
  private label = 'other';
  private responded?: number;
  private closed = false;
  constructor(private readonly route: Route, private readonly save: (entry: Entry) => void) {}

  method(name: unknown) {
    this.label = typeof name === 'string' && METHODS.has(name) ? name : 'other';
  }

  plugin(pluginId: string, version: string, revision: number) {
    if (!this.plugins.has(pluginId) && this.plugins.size < 32) {
      this.plugins.set(pluginId, {pluginId, version, revision, upstreamMs: 0, upstreamCalls: 0, failures: 0,
        toolDispatches: 0, toolFingerprints: []});
    }
  }

  // Count only tools/call dispatches after routing and authorization. An
  // attempted send cannot prove completion. Never persist caller-supplied text.
  dispatched(pluginId: string, name: unknown) {
    const plugin = this.plugins.get(pluginId);
    if (this.closed || !plugin) return;
    plugin.toolDispatches++;
    if (typeof name !== 'string' || !TOOL_NAME.test(name) || plugin.toolFingerprints.length >= 8) return;
    const fingerprint = digest(pluginId + '\0' + name);
    if (!plugin.toolFingerprints.includes(fingerprint)) plugin.toolFingerprints.push(fingerprint);
  }

  mark(outcome: Outcome) { this.outcome = outcome; }
  markIfUnset(outcome: Outcome) { this.outcome ??= outcome; }
  responding() { this.responded ??= performance.now(); }

  begin(stage: Stage, pluginId?: string) {
    const span = this.spans.get(stage) ?? {stage, durationMs: 0, count: 0, failures: 0};
    this.spans.set(stage, span);
    const start = performance.now();
    let done = false;
    const end = (failed = false) => {
      if (done || this.closed) return;
      done = true;
      this.pending.delete(end);
      const elapsed = performance.now() - start;
      span.durationMs += elapsed;
      span.count++;
      if (failed) span.failures++;
      const plugin = stage === 'upstream' && pluginId ? this.plugins.get(pluginId) : undefined;
      if (plugin) {
        plugin.upstreamCalls++;
        plugin.upstreamMs += elapsed;
        if (failed) plugin.failures++;
      }
    };
    this.pending.add(end);
    return end;
  }

  sync<T>(stage: Stage, operation: () => T): T {
    const end = this.begin(stage);
    try { const value = operation(); end(); return value; }
    catch (error) { end(true); throw error; }
  }

  async measure<T>(stage: Stage, operation: () => Promise<T>): Promise<T> {
    const end = this.begin(stage);
    try { const value = await operation(); end(); return value; }
    catch (error) { end(true); throw error; }
  }

  finish(httpStatus: number, cancelled = false) {
    if (this.closed) return;
    // A client may disconnect before the transport rejects. Capture those
    // in-flight spans once, rather than reporting zero attempts and failures.
    for (const end of this.pending) end(true);
    this.closed = true;
    const now = performance.now();
    // Optional teardown and limited envelope inspection are secondary to a
    // rejected/failed request. Preserve a known upstream transport failure.
    const status: Outcome = cancelled || this.outcome === 'cancelled' ? 'cancelled'
      : this.outcome === 'upstream_error' ? 'upstream_error'
      : this.outcome === 'tool_error' ? 'tool_error'
      : httpStatus >= 500 ? 'failed' : httpStatus >= 400 ? 'rejected' : this.outcome ?? 'ok';
    const stages = [...this.spans.values()].map(s => ({...s, durationMs: round(s.durationMs)}));
    if (this.responded !== undefined) stages.push({stage: 'response', durationMs: round(now - this.responded),
      count: 1, failures: cancelled ? 1 : 0});
    this.save({traceId: this.id, startedAt: this.at, durationMs: round(now - this.clock), httpStatus, status, stages,
      method: this.label, route: this.route, pluginIds: [...this.plugins.keys()],
      plugins: [...this.plugins.values()].map(p => ({...p, upstreamMs: round(p.upstreamMs)}))});
  }
}
