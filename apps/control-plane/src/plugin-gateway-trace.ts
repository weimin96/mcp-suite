import {randomBytes,randomUUID} from 'node:crypto';
import type {RequestHandler} from 'express';
import {isControlUuid} from '@mcp-suite/control-contracts';
import {isPluginId} from '@mcp-suite/control-contracts/plugin-manifest';
import {listWindow} from './list-window.js';
import {digest, Fault} from './model.js';
import {TOOL_NAME} from './plugin-gateway-protocol.js';
import {TraceJournal} from './plugin-trace-journal.js';
import {TraceExporter} from './plugin-trace-otlp.js';

const METHODS = new Set(['initialize', 'notifications/initialized', 'tools/list', 'tools/call', 'ping',
  'capabilities/search', 'capabilities/contract', 'artifacts/register', 'input', 'advance', 'reconcile',
  'runs/create', 'runs/approve', 'runs/cancel',
  'resources/list', 'resources/read', 'resources/templates/list', 'prompts/list', 'prompts/get',
  'tasks/get', 'tasks/list', 'tasks/result', 'tasks/cancel', 'GET', 'DELETE', 'download', 'discover', 'read', 'call']);
const routes=['direct','aggregate','preview','artifact','workspace'] as const;
const stages=['identity','authorization','discovery','routing','upstream','artifact','response'] as const;
const outcomes=['ok','rejected','upstream_error','tool_error','partial','unverified','cancelled','failed'] as const;
type Route = typeof routes[number];
type Stage = typeof stages[number];
type Outcome = typeof outcomes[number];
type Span = {stage: Stage; durationMs: number; count: number; failures: number};
type PluginSpan = {pluginId: string; version: string; revision: number; upstreamMs: number; upstreamCalls: number; failures: number;
  toolDispatches: number; toolFingerprints: string[]};
export type TraceEntry = {
  traceId: string; startedAt: string; method: string; route: Route; pluginIds: string[]; plugins: PluginSpan[];
  durationMs: number; httpStatus: number; status: Outcome; stages: Span[];
};

const round = (ms: number) => Math.round(ms * 100) / 100;
const TTL_MS = 15 * 60_000;
const LIMIT = 512;
function newSpanId(){
  let id:string;
  do{id=randomBytes(8).toString('hex');}while(id==='0000000000000000');
  return id;
}

// A previous process is a trust boundary. Reject unknown fields at every
// level, rather than passing opaque SQLite JSON back to the admin browser.
function decode(payload:string|null):TraceEntry|undefined{
  if(!payload)return;
  const fields=(v:object,keys:string[])=>!!v&&typeof v==='object'&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
  const duration=(v:number)=>Number.isFinite(v)&&v>=0;
  const count=(v:number)=>Number.isSafeInteger(v)&&v>=0;
  try{
    const e:TraceEntry=JSON.parse(payload);
    if(!fields(e,['traceId','startedAt','method','route','pluginIds','plugins','durationMs','httpStatus','status','stages'])||
      !isControlUuid(e.traceId)||new Date(e.startedAt).toISOString()!==e.startedAt||
      !(e.method==='other'||METHODS.has(e.method))||!routes.includes(e.route)||!outcomes.includes(e.status)||
      !duration(e.durationMs)||!count(e.httpStatus)||e.httpStatus>999)return;
    if(!Array.isArray(e.stages)||e.stages.length>stages.length||!e.stages.every(s=>
      fields(s,['stage','durationMs','count','failures'])&&stages.includes(s.stage)&&duration(s.durationMs)&&
      count(s.count)&&count(s.failures)&&s.failures<=s.count))return;
    if(!Array.isArray(e.pluginIds)||!Array.isArray(e.plugins)||e.plugins.length>32||e.plugins.length!==e.pluginIds.length||
      !e.plugins.every((p,i)=>fields(p,['pluginId','version','revision','upstreamMs','upstreamCalls','failures','toolDispatches','toolFingerprints'])&&
        isPluginId(p.pluginId)&&p.pluginId===e.pluginIds[i]&&typeof p.version==='string'&&/^[0-9A-Za-z.+-]{1,128}$/.test(p.version)&&
        count(p.revision)&&duration(p.upstreamMs)&&count(p.upstreamCalls)&&count(p.failures)&&p.failures<=p.upstreamCalls&&count(p.toolDispatches)&&
        Array.isArray(p.toolFingerprints)&&p.toolFingerprints.length<=8&&p.toolFingerprints.every(v=>typeof v==='string'&&/^[0-9a-f]{64}$/.test(v))))return;
    return e;
  }catch{return;}
}

// Only structured, finite metadata may enter this bounded ledger.
export class GatewayTraces {
  private readonly records: {entry: TraceEntry; expires: number; at:number}[] = [];
  private journal?:TraceJournal;
  private exporter?:TraceExporter;
  private restored=0;
  private skipped=0;
  private invalidStorage=false;
  private sweep?:NodeJS.Timeout;

  static async start(controlDatabase:string,env:NodeJS.ProcessEnv){
    const traces=new GatewayTraces();
    const mode=env.MCP_CONTROL_TRACE_STORAGE??'sqlite';
    if(mode==='sqlite'){
      const journal=traces.journal=new TraceJournal(controlDatabase);
      const rows=await journal.start(LIMIT,TTL_MS);
      const now=Date.now(),monotonic=performance.now();
      for(const {at,payload} of rows){
        const entry=decode(payload);
        if(!entry||!Number.isSafeInteger(at)||at>now||at<=now-TTL_MS){traces.skipped++;continue;}
        traces.records.push({entry,at,expires:monotonic+TTL_MS-(now-at)});
        traces.restored++;
      }
    }else if(mode!=='memory')traces.invalidStorage=true;
    const endpoint=env.MCP_CONTROL_TRACE_OTLP;
    if(endpoint)traces.exporter=new TraceExporter(endpoint);
    traces.sweep=setInterval(()=>traces.prune(performance.now()),60_000).unref();
    return traces;
  }

  status(){
    this.prune(performance.now());
    return {capacity:LIMIT,retentionMs:TTL_MS,retained:this.records.length,restored:this.restored,skipped:this.skipped,
      storage:this.journal?.status()??{mode:this.invalidStorage?'invalid':'memory',degraded:this.invalidStorage},
      exporter:this.exporter?.status()??{mode:'off',degraded:false}};
  }

  async close(){
    clearInterval(this.sweep);
    await Promise.all([this.journal?.close(),this.exporter?.close()]);
  }

  private prune(now: number) {
    // A wall clock adjustment can reorder expirations; a suspended host
    // must not retain expired data just because its monotonic clock stopped.
    const wall=Date.now();
    for(let i=this.records.length-1;i>=0;i--){
      const {expires,at}=this.records[i];
      if(expires<=now||at<=wall-TTL_MS||at>wall)this.records.splice(i,1);
    }
  }

  open(route: Route, http=false) {
    const spanId=http&&this.exporter?.enabled?newSpanId():undefined;
    return new GatewayTrace(route, entry => {
      const now = performance.now();
      this.prune(now);
      if (this.records.length >= LIMIT) this.records.shift();
      const at=Date.now();
      this.records.push({entry,at,expires: now + TTL_MS});
      this.journal?.append({at,entry});
      if(spanId)this.exporter?.append(entry,spanId);
    },spanId);
  }

  http(route: Route): RequestHandler {
    return (req, res, next) => {
      const trace = this.open(route,true);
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
  constructor(private readonly route: Route, private readonly save: (entry: TraceEntry) => void,private readonly spanId?:string) {}

  get traceparent(){
    return this.spanId?'00-'+this.id.replaceAll('-','')+'-'+this.spanId+'-01':undefined;
  }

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
