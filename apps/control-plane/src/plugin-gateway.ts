import {gatewayAccess, type GatewaySecrets, type PluginGatewayController} from './plugin-gateway-access.js';
import {safeEndpoint, SELECTOR, statelessSession} from './plugin-gateway-legacy.js';
import {GatewayTraces, type GatewayTrace} from './plugin-gateway-trace.js';
import {workspaceTool} from './plugin-gateway-workspace.js';
export type {PluginGatewayController} from './plugin-gateway-access.js';
import type {PluginApplicationGateway} from './plugin-application-gateway.js';
import {downloadArtifact} from './plugin-artifact-gateway.js';
import {previewInput,previewMcp} from './plugin-app-preview.js';
import {issueCallGrant,listCallGrants,revokeCallGrant,inspectCallEnrollment,exchangeCallEnrollment} from './plugin-call-grants.js';
import type {PluginLicense} from './plugin-license.js';
import express, {type Express, type Request, type Response} from 'express';
import {isPluginId} from '@mcp-suite/control-contracts/plugin-manifest';
import {authenticated} from './adapter-access.js';
import {Fault} from './model.js';
import {listWindow} from './list-window.js';
import {
  gatewayCredential, hasPluginGrant, issuePluginKey, pluginKeys, revokePluginKey,
  type GatewayCredential, type PluginAccessStore,
} from './plugin-access.js';
import {aggregateMcp, confirmsInitialization, isInitialize,readRpc} from './plugin-gateway-aggregate.js';
import {
  discard, forwardMcp, GatewaySessions, UpstreamBudget, REQUEST_TIMEOUT, runtimeOrigin, sameTarget,
  upstreamRequest, upstreamSession,
} from './plugin-gateway-transport.js';

const MCP_METHODS = 'GET, POST, DELETE';
const VERSION_HEADER = /^\d{4}-\d{2}-\d{2}$/;

function pluginId(req: Request) {
  const id = req.params.pluginId;
  if (!isPluginId(id)) throw new Fault(400, '无效的插件 ID');
  return id;
}

function visibleAppUrl(req: Request, publicOrigin: string | undefined, url: string | undefined, secrets: string[]) {
  const app = safeEndpoint(url);
  const host = req.get('host');
  if (!app || !host || /[/\\?#@\s]/.test(host) || !URL.canParse(app.protocol + '//' + host)) {
    throw new Fault(503, '插件应用入口不可用');
  }
  const control = new URL(app.protocol + '//' + host);
  if (runtimeOrigin(app) === runtimeOrigin(control) || runtimeOrigin(app) === publicOrigin) {
    throw new Fault(503, '插件应用须使用独立来源');
  }
  // Protect both plain and URL-encoded credentials in the path.
  let location: string;
  try { location = decodeURIComponent(app.href); } catch { throw new Fault(503, '插件应用入口不可用'); }
  if (secrets.some(secret => secret && location.includes(secret))) {
    throw new Fault(503, '插件应用入口包含凭据');
  }
  return app.href;
}

export function mountPluginGateway(app: Express, store: PluginAccessStore, controller: PluginGatewayController, secrets: GatewaySecrets, license?:PluginLicense,appGateway?:PluginApplicationGateway) {
  const sessions = new GatewaySessions();
  const budget=new UpstreamBudget();
  const traces = new GatewayTraces();
  const access = gatewayAccess(store, controller, secrets, license, appGateway);
  const {available, targetFor, contextFor, candidates, publicOrigin, controlTokens} = access;
  const admin = (req: Request) => {
    if (!authenticated(req.get('authorization'), secrets.admin)) throw new Fault(401, '管理凭据无效');
  };

  const keyPath = '/api/admin/plugin-keys';
  app.get(keyPath, (req, res) => {
    admin(req);
    res.set('Cache-Control', 'no-store').json(pluginKeys(store, listWindow(req.query)));
  });
  app.post(keyPath, express.json({limit: '6kb', strict: true}), (req, res) => {
    admin(req);
    res.set('Cache-Control', 'no-store').status(201).json(issuePluginKey(store, req.body?.name, req.body?.grants,req.body?.spaceId));
  });
  app.delete(keyPath + '/:keyId', (req, res) => {
    admin(req);
    const result = revokePluginKey(store, req.params.keyId);
    sessions.revoke('plugin:' + result.id);
    res.set('Cache-Control', 'no-store').json(result);
  });

  const callsPath='/api/admin/plugin-call-grants';
  app.get(callsPath,(req,res)=>{admin(req);res.json(listCallGrants(store));});
  app.post(callsPath,express.json({limit:'2kb',strict:true}),(req,res)=>{
    admin(req);res.set('Cache-Control','no-store').status(201).json(issueCallGrant(store,req.body?.sourceId,req.body?.targetId,{tools:req.body?.tools,ttlSeconds:req.body?.ttlSeconds,mode:req.body?.mode}));
  });
  app.delete(callsPath+'/:id',(req,res)=>{
    admin(req);const result=revokeCallGrant(store,req.params.id);sessions.revoke('plugin:'+result.id);res.json(result);
  });

  app.post('/api/plugin-call-leases',express.json({limit:'1kb',strict:true}),async(req,res)=>{
    if(req.get('origin')!==undefined)throw new Fault(403,'调用租约不接受跨来源浏览器请求');
    res.set('Cache-Control','no-store');
    const header=req.get('authorization');
    const enrollment=inspectCallEnrollment(store,header);
    for(const id of [enrollment.sourceId,enrollment.targetId]){
      license?.assertAllowed(id);
      if(!await controller.resolve(id))throw new Fault(503,'租约对应插件未就绪');
    }
    res.status(201).json(exchangeCallEnrollment(store,header,enrollment,req.body?.ttlSeconds));
  });

  app.get('/api/admin/plugin-traces', (req, res) => {
    admin(req);
    res.set('Cache-Control', 'no-store').json(traces.recent(req.query));
  });

  app.get('/api/admin/plugins/:pluginId/application', async (req, res) => {
    admin(req);
    const id = pluginId(req);
    const {version,manifest} = available(id, 'app');
    if(manifest.runtime.kind==='container'&&manifest.runtime.identity==='scoped-v2')throw new Fault(409,'请使用插件访问密钥调用地图或应用工具获取会话应用入口');
    const runtime = await controller.resolve(id);
    if (available(id, 'app').version !== version || !runtime?.appUrl) {
      throw new Fault(503, '插件应用未就绪');
    }
    if(appGateway){res.json(await appGateway.issue(id));return;}
    const url = visibleAppUrl(req, publicOrigin, runtime.appUrl, [...controlTokens, runtime.upstreamToken ?? '']);
    res.set({'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer'}).json({url});
  });

  app.get('/api/plugins/:pluginId/artifacts/:file', traces.http('artifact'), async(req,res)=>{
    const trace:GatewayTrace=res.locals.gatewayTrace;
    trace.method('download');
    if(req.get('origin')!==undefined)throw new Fault(403,'制品网关仅支持非浏览器跨来源请求');
    const credential=trace.sync('identity',()=>gatewayCredential(store,req.get('authorization')));
    if(credential.kind!=='plugin'||credential.sourceId)throw new Fault(403,'制品下载需要普通插件访问密钥');
    const id=pluginId(req);
    const {target,artifacts:contract}=await contextFor(id,credential,'artifact',undefined,trace);
    if(!contract)throw new Fault(404,'插件未声明制品下载能力');
    const release=budget.acquire(id);
    const end=trace.begin('artifact');
    res.once('finish',()=>end(res.statusCode>=400));
    res.once('close',()=>end(!res.writableFinished));
    try{await downloadArtifact(req,res,contract,target,()=>targetFor(id,credential,'artifact',undefined,trace));}
    catch(failure){end(true);throw failure;}
    finally{release();}
  });

  app.post('/api/admin/plugins/:pluginId/mcp-preview',traces.http('preview'),express.json({limit:'256kb',strict:true}),async(req,res)=>{
    admin(req);
    const id=pluginId(req),input=previewInput(req.body);
    const trace:GatewayTrace=res.locals.gatewayTrace;
    trace.method(input.action);
    let credential:GatewayCredential;
    try{credential=trace.sync('identity',()=>gatewayCredential(store,'Bearer '+input.key));}
    catch{throw new Fault(403,'预览插件密钥无效或已撤销');}
    if(credential.kind!=='plugin'||credential.sourceId||!hasPluginGrant(store,credential,id))throw new Fault(403,'预览插件授权未通过');
    const abort=new AbortController(),onClose=()=>{if(!res.writableFinished)abort.abort();};
    res.once('close',onClose);
    try{
      const reply=await trace.measure(input.action==='discover'?'discovery':'upstream',()=>
        previewMcp(sessions,'plugin:'+credential.id,id,sessionId=>targetFor(id,credential,sessionId,undefined,trace),input,
          AbortSignal.any([abort.signal,AbortSignal.timeout(30000)])));
      trace.responding();
      res.json(reply);
    }
    finally{res.off('close',onClose);}
  });

  const parser = express.json({limit: '1mb', strict: true});
  const directTrace=traces.http('direct'),aggregateTrace=traces.http('aggregate');
  app.all(['/mcp', '/mcp/:pluginId'], (req,res,next) =>
    (req.params.pluginId===undefined?aggregateTrace:directTrace)(req,res,next),
  (req, res, next) => {
    res.set({
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    });
    if (req.get('origin') !== undefined) throw new Fault(403, 'MCP Gateway 仅支持非浏览器客户端');
    const trace:GatewayTrace=res.locals.gatewayTrace;
    res.locals.pluginCredential = trace.sync('identity',()=>gatewayCredential(store, req.get('authorization')));
    next();
  }, parser, async (req, res) => {
    const credential: GatewayCredential = res.locals.pluginCredential;
    const trace:GatewayTrace=res.locals.gatewayTrace;
    trace.method(req.method==='POST'?req.body?.method:req.method);
    const aggregate = req.params.pluginId === undefined;
    const route = aggregate ? '' : pluginId(req);
    if(aggregate&&credential.kind==='plugin'&&credential.sourceId)throw new Fault(403,'跨插件凭据仅支持明确目标的 MCP 地址');
    const method = req.method;
    const allow = aggregate ? 'POST, DELETE' : MCP_METHODS;
    if (!allow.split(', ').includes(method)) return res.set('Allow', allow).status(405).end();
    if (req.get('last-event-id') !== undefined) throw new Fault(400, 'MCP Gateway 不支持事件重放');
    const rawProtocol = req.get('mcp-protocol-version');
    if (rawProtocol !== undefined && !VERSION_HEADER.test(rawProtocol)) throw new Fault(400, 'MCP 协议版本无效');
    if (method === 'POST' && req.body === undefined) throw new Fault(415, 'MCP 请求须使用 application/json');
    if (method === 'GET' && !req.accepts('text/event-stream') ||
        method === 'POST' && (!req.accepts('application/json') || !req.accepts('text/event-stream'))) {
      throw new Fault(406, '客户端须接受 MCP 响应类型');
    }

    // Tool-scoped service credentials are not generic upstream RPC credentials.
    if(credential.kind==='plugin'&&credential.sourceId&&credential.tools){
      if(method==='GET')throw new Fault(403,'工具级授权不允许服务端事件流');
      if(method==='POST'){
        const rpc=req.body;
        if(!rpc||Array.isArray(rpc)||rpc.jsonrpc!=='2.0'||!['initialize','notifications/initialized','ping','tools/list','tools/call'].includes(rpc.method))throw new Fault(403,'工具级授权不允许此 MCP 方法');
        if(rpc.method==='tools/call'&&(typeof rpc.params?.name!=='string'||!credential.tools.has(rpc.params.name)))throw new Fault(403,'工具授权未通过');
      }
    }
    const query = new URL(req.originalUrl, 'http://gateway.invalid').searchParams;
    const selectors = query.getAll('sessionId');
    const selector = selectors[0];
    if ([...query.keys()].some(key => key !== 'sessionId') || selectors.length > 1 ||
        selector !== undefined && (aggregate || !SELECTOR.test(selector))) {
      throw new Fault(400, 'MCP 查询参数无效');
    }
    const owner = credential.kind + ':' + credential.id;
    const offered = req.get('mcp-session-id');
    const stateless = statelessSession(req, route, credential);
    if (stateless !== undefined) {
      const transient = sessions.open(owner, route);
      const abort = new AbortController();
      const onClose = () => {if (!res.writableFinished) abort.abort();};
      res.once('close', onClose);
      let release: (()=>void)|undefined;
      try {
        release = sessions.begin(transient, 1);
        const resolve = () => targetFor(route, credential, transient.id, undefined, trace);
        const target = await resolve();
        const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(REQUEST_TIMEOUT)]);
        const upstream = await tracedRequest(trace, route, () => upstreamRequest(target, 'POST', signal, {
          body:req.body, protocol:rawProtocol, cesiumSession:stateless, traceId:trace.id,
        }));
        try {return await forwardMcp(upstream,res,signal,{trace,check:async()=>sameTarget({target},await resolve()),tool:req.body.method==='tools/call'});}
        finally {discard(upstream);}
      } finally {res.off('close',onClose);release?.();sessions.close(transient);}
    }
    const initializing = offered === undefined && method === 'POST' && isInitialize(req.body);
    if (!initializing && offered === undefined) throw new Fault(400, '请先初始化 MCP 会话');
    if (aggregate && credential.kind === 'legacy' && !(await candidates(credential)).length) {
      throw new Fault(403, '旧产品授权未通过');
    }

    const session = initializing ? sessions.open(owner, route) : sessions.get(owner, route, offered!);
    const abort = new AbortController();
    const onClose = () => { if (!res.writableFinished) abort.abort(); };
    res.once('close', onClose);
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(REQUEST_TIMEOUT)]);
    let release: (() => void) | undefined;
    let releaseUpstream:(()=>void)|undefined;
    try {
      release = sessions.begin(session, aggregate ? 1 : 8);
      const targetOf = (id: string) => targetFor(id, credential, session.id, selector,trace);
      if (aggregate) {
        if (method === 'DELETE') {
          if (rawProtocol && rawProtocol !== session.protocol) throw new Fault(400, 'MCP 协议版本与会话不符');
          sessions.close(session);
          // Upstream DELETE is optional. Close known, still-authorized channels within a separate budget.
          const cleanupSignal = AbortSignal.any([signal, AbortSignal.timeout(2_000)]);
          await Promise.allSettled([...session.channels].map(async ([id, channel]) => {
            if (!channel.upstreamId) return;
            const target = await targetOf(id);
            sameTarget(channel, target);
            discard(await upstreamRequest(target, 'DELETE', cleanupSignal, {
              upstreamId: channel.upstreamId, protocol: channel.protocol,
            }));
          }));
          return res.status(204).end();
        }
        return await aggregateMcp(req, res, session, sessions, targetOf, () => candidates(credential), signal,budget,trace);
      }

      const channel = session.channels.get(route);
      // Session ownership was verified above. Local release must not depend on
      // upstream availability, a changed runtime generation or its DELETE support.
      if(method==='DELETE'){
        sessions.close(session);
        if(channel?.upstreamId)try{
          const target=await targetOf(route);
          sameTarget(channel,target);
          discard(await upstreamRequest(target,'DELETE',AbortSignal.any([signal,AbortSignal.timeout(2000)]),{upstreamId:channel.upstreamId,protocol:rawProtocol}));
        }catch{/* upstream may already be unavailable; local session is closed */}
        return res.status(204).end();
      }
      const target = await targetOf(route);
      if (channel) sameTarget(channel, target);
      if (!initializing && isInitialize(req.body)) throw new Fault(400, 'MCP 会话已初始化');

      releaseUpstream=budget.acquire(route);
      const upstream = await tracedRequest(trace,route,()=>upstreamRequest(target, method, signal, {
        accept: method === 'GET' ? 'text/event-stream' : undefined,
        body: method === 'POST' ? req.body : undefined,
        upstreamId: channel?.upstreamId,
        protocol: rawProtocol,traceId:trace.id,
      }));
      try {
        const upstreamId = upstreamSession(upstream);
        if (initializing && await confirmsInitialization(upstream, req.body)) {
          sessions.bind(session, route, {target: {url: target.url, identity: target.identity}, upstreamId});
          session.initialized = true;
          res.set('Mcp-Session-Id', session.id);
        } else if (!initializing && upstreamId !== undefined && upstreamId !== channel?.upstreamId) {
          throw new Fault(502, '上游 MCP 会话 ID 意外变更');
        }
        if (upstream.status === 404) sessions.close(session);
        if(credential.kind==='plugin'&&credential.tools&&req.body?.method==='tools/list'&&upstream.ok){
          const reply=await readRpc(upstream,req.body.id);
          sameTarget({target},await targetOf(route));
          trace.responding();
          const payload=reply.result as {tools?:unknown[]}|undefined;
          if(reply.error)return res.json(reply);
          if(!Array.isArray(payload?.tools))throw new Fault(502,'上游工具列表无效');
          return res.json({...reply,result:{...payload,tools:payload.tools.filter(tool=>tool&&typeof tool==='object'&&'name' in tool&&typeof tool.name==='string'&&credential.tools!.has(tool.name))}});
        }
        return await forwardMcp(upstream,res,signal,{trace,check:async()=>sameTarget({target},await targetOf(route)),tool:req.body?.method==='tools/call'});
      } finally {
        discard(upstream);
      }
    } catch (error) {
      if (initializing) sessions.close(session);
      if (res.headersSent || res.destroyed) {
        if (!res.destroyed) res.destroy();
        return;
      }
      res.removeHeader('Mcp-Session-Id');
      throw error;
    } finally {
      res.off('close', onClose);
      releaseUpstream?.();
      release?.();
      if (initializing && !session.initialized) sessions.close(session);
    }
  });
  return {targetFor, budget, runPluginTool: workspaceTool(sessions,budget,access,traces)};
}

async function tracedRequest(trace:GatewayTrace, pluginId:string, send:()=>Promise<globalThis.Response>) {
  const finish=trace.begin('upstream',pluginId);
  try {
    const response=await send();
    finish(!response.ok);
    if(!response.ok)trace.mark('upstream_error');
    return response;
  } catch(failure) {
    finish(true);
    trace.mark('upstream_error');
    throw failure;
  }
}
