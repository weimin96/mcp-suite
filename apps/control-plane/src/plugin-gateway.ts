import {signScopedPluginIdentity,isScopedPluginSecret} from '@mcp-suite/control-contracts/plugin-identity';
import {digest} from './model.js';
import type {PluginApplicationGateway} from './plugin-application-gateway.js';
import {downloadArtifact} from './plugin-artifact-gateway.js';
import {previewInput,previewMcp} from './plugin-app-preview.js';
import {issueCallGrant,listCallGrants,revokeCallGrant,inspectCallEnrollment,exchangeCallEnrollment} from './plugin-call-grants.js';
import type {PluginLicense} from './plugin-license.js';
import express, {type Express, type Request, type Response} from 'express';
import {controlProducts, isControlProduct, type ControlProduct} from '@mcp-suite/control-contracts';
import {isPluginId} from '@mcp-suite/control-contracts/plugin-manifest';
import {authenticated} from './adapter-access.js';
import {Fault} from './model.js';
import {listWindow} from './list-window.js';
import {
  gatewayCredential, hasPluginGrant, issuePluginKey, pluginKeys, revokePluginKey,
  type GatewayCredential, type GatewayRegistration, type PluginAccessStore,
} from './plugin-access.js';
import {aggregateMcp, confirmsInitialization, isInitialize,readRpc} from './plugin-gateway-aggregate.js';
import {
  discard, forwardMcp, GatewaySessions, UpstreamBudget, PluginUnavailable, REQUEST_TIMEOUT, runtimeOrigin, sameTarget, targetIdentity,
  upstreamRequest, upstreamSession, type Target,
} from './plugin-gateway-transport.js';

export interface PluginGatewayController {
  resolve(id: string): Promise<{mcpUrl?: string; appUrl?: string; upstreamToken?: string} | undefined>;
}

type GatewaySecrets = {
  admin: string;
  tokens?: ReadonlyMap<ControlProduct, string>;
  legacyMcpUrls?: ReadonlyMap<ControlProduct, string>;
  publicOrigin?: string;
};

const MCP_METHODS = 'GET, POST, DELETE';
const OPENLAYERS_SESSION = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const VERSION_HEADER = /^\d{4}-\d{2}-\d{2}$/;

function safeEndpoint(value: string | undefined) {
  if (!value || value.length > 2048 || /[\\\s\u0000-\u001f\u007f?#]/.test(value) ||
      !/^https?:\/\/[^/@%]+(?:\/|$)/i.test(value) || !URL.canParse(value)) return;
  return new URL(value);
}

function legacyProduct(registration: GatewayRegistration): ControlProduct | undefined {
  const {id, legacyProduct: claimed} = registration.manifest;
  const fixed = controlProducts.find(product => id === 'product.' + product);
  if (claimed !== undefined) {
    if (!isControlProduct(claimed) || fixed && fixed !== claimed) throw new Fault(403, '旧产品映射无效');
    return claimed;
  }
  return fixed;
}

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
  const legacy = new Map<ControlProduct, URL>();
  for (const product of controlProducts) {
    const configured = secrets.legacyMcpUrls?.get(product) ?? process.env['MCP_PLUGIN_' + product.toUpperCase() + '_MCP_URL'];
    if (configured === undefined || configured === '') continue;
    const url = safeEndpoint(configured);
    if (!url) throw new Error('旧产品 MCP 端点配置无效：' + product);
    legacy.set(product, url);
  }
  const protectedOrigins = new Set([...legacy.values()].map(runtimeOrigin));
  const controlTokens = new Set([secrets.admin, ...(secrets.tokens?.values() ?? [])]);
  const publicEndpoint = safeEndpoint(secrets.publicOrigin ?? process.env.MCP_CONTROL_PUBLIC_ORIGIN);
  const publicOrigin = publicEndpoint && runtimeOrigin(publicEndpoint);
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

  function available(id: string, capability: 'mcp' | 'app') {
    license?.assertAllowed(id);
    return store.pluginAccessRead(db => {
      const registration = store.getPlugin(id);
      if (!registration.manifest.capabilities.includes(capability)) throw new Fault(404, '插件未声明此能力');
      if (registration.desiredState !== 'enabled') throw new Fault(503, '插件已停用');
      const state = db.prepare('SELECT runtime_owner,runtime_revision FROM mcp_plugins WHERE id=?').get(id);
      if (!state) throw new Fault(503, '插件登记已变更');
      return {registration, version: JSON.stringify([state.runtime_owner, state.runtime_revision])};
    });
  }

  app.get('/api/admin/plugins/:pluginId/application', async (req, res) => {
    admin(req);
    const id = pluginId(req);
    const {version,registration} = available(id, 'app');
    if(registration.manifest.runtime.kind==='container'&&registration.manifest.runtime.identity==='scoped-v2')throw new Fault(409,'请使用插件访问密钥调用地图或应用工具获取会话应用入口');
    const runtime = await controller.resolve(id);
    if (available(id, 'app').version !== version || !runtime?.appUrl) {
      throw new Fault(503, '插件应用未就绪');
    }
    if(appGateway){res.json(await appGateway.issue(id));return;}
    const url = visibleAppUrl(req, publicOrigin, runtime.appUrl, [...controlTokens, runtime.upstreamToken ?? '']);
    res.set({'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer'}).json({url});
  });

  async function authorize(credential: GatewayCredential, registration: GatewayRegistration) {
    const {id, runtime} = registration.manifest;
    const product = legacyProduct(registration);
    if (credential.kind === 'plugin') {
      if(credential.sourceId){
        license?.assertAllowed(credential.sourceId);
        await controller.resolve(credential.sourceId);
      }
      if (product || !credential.grants.has(id) || !hasPluginGrant(store, credential, id)) {
        throw new Fault(403, '插件授权未通过');
      }
      return;
    }
    const pinned = product && legacy.get(product);
    if (!product || !pinned || runtime.kind !== 'remote' || safeEndpoint(runtime.url)?.href !== pinned.href ||
        !await store.authorize(product, credential.raw)) {
      throw new Fault(403, '旧产品授权未通过');
    }
    return product;
  }

  async function targetFor(id: string, credential: GatewayCredential, gatewayId: string, selector?: string) {
    if (!isPluginId(id) || credential.kind === 'plugin' && !credential.grants.has(id)) {
      throw new Fault(403, '插件授权未通过');
    }
    const {registration, version} = available(id, 'mcp');
    const product = await authorize(credential, registration);
    let runtime: Awaited<ReturnType<PluginGatewayController['resolve']>>;
    try { runtime = await controller.resolve(id); } catch (failure) {
      if (failure instanceof Fault && failure.status === 503) throw new PluginUnavailable();
      throw failure;
    }
    const fresh = available(id, 'mcp');
    if (fresh.version !== version) throw new Fault(503, '插件运行状态已变更');
    await authorize(credential, fresh.registration);
    if (available(id, 'mcp').version !== version) throw new Fault(503, '插件运行状态已变更');
    const endpoint = safeEndpoint(runtime?.mcpUrl);
    if (!runtime?.mcpUrl) throw new PluginUnavailable();
    if (!endpoint) throw new Fault(503, '插件 MCP 地址无效');
    if (product ? endpoint.href !== legacy.get(product)?.href : protectedOrigins.has(runtimeOrigin(endpoint))) {
      throw new Fault(403, '插件 Runtime 身份未通过验证');
    }
    const scoped=fresh.registration.manifest.runtime.kind==='container'&&fresh.registration.manifest.runtime.identity==='scoped-v2';
    if(scoped){
      if(credential.kind!=='plugin'||credential.sourceId||!credential.spaceId||!appGateway||!isScopedPluginSecret(runtime?.upstreamToken))throw new Fault(403,'插件身份或应用网关未配置');
      const token=signScopedPluginIdentity(runtime.upstreamToken,{kind:'request',pluginId:id,keyId:credential.id,spaceId:credential.spaceId,instance:digest(version),sessionId:selector??'gateway-'+gatewayId,appOrigin:appGateway.publicOrigin(id)});
      return {url:endpoint.href,token,identity:targetIdentity(version,endpoint.href,runtime.upstreamToken+':'+credential.id+':'+credential.spaceId+':'+(selector??gatewayId))};
    }
    if (selector !== undefined && product !== 'openlayers') throw new Fault(400, '插件不接受 sessionId 参数');
    if (product === 'openlayers') endpoint.searchParams.set('sessionId', selector ?? 'gateway-' + gatewayId);
    const token = credential.kind === 'legacy' ? credential.raw : runtime?.upstreamToken;
    if (token !== undefined && (!/^[!-~]{1,4096}$/.test(token) || token.includes(',') ||
        credential.kind === 'plugin' && (controlTokens.has(token) || /^(?:mcpctl_|modra_sk_|mcpplug_|mcpcall_)/.test(token)))) {
      throw new Fault(503, '插件上游凭据无效');
    }
    return {url: endpoint.href, token, identity: targetIdentity(version, endpoint.href, token)} satisfies Target;
  }

  async function candidates(credential: GatewayCredential) {
    const ids: string[] = [];
    for (const registration of store.listPlugins()) {
      const {id, capabilities} = registration.manifest;
      if (!capabilities.includes('mcp') ||
          credential.kind === 'plugin' && (registration.desiredState !== 'enabled' || !credential.grants.has(id)) ||
          credential.kind === 'legacy' && !legacyProduct(registration)) continue;
      try {
        license?.assertAllowed(id);
        await authorize(credential, registration);
        if (registration.desiredState === 'enabled') ids.push(id);
      } catch (failure) {
        if (!(failure instanceof Fault) || failure.status !== 403) throw failure;
      }
    }
    return ids;
  }

  app.get('/api/plugins/:pluginId/artifacts/:file',async(req,res)=>{
    if(req.get('origin')!==undefined)throw new Fault(403,'制品网关仅支持非浏览器跨来源请求');
    const credential=gatewayCredential(store,req.get('authorization'));
    if(credential.kind!=='plugin'||credential.sourceId)throw new Fault(403,'制品下载需要普通插件访问密钥');
    const id=pluginId(req),target=await targetFor(id,credential,'artifact');
    const contract=store.getPlugin(id).manifest.artifacts;
    if(!contract)throw new Fault(404,'插件未声明制品下载能力');
    const release=budget.acquire(id);
    try{await downloadArtifact(req,res,contract,target,()=>targetFor(id,credential,'artifact'));}
    finally{release();}
  });

  app.post('/api/admin/plugins/:pluginId/mcp-preview',express.json({limit:'256kb',strict:true}),async(req,res)=>{
    admin(req);
    const id=pluginId(req),input=previewInput(req.body);
    let credential:GatewayCredential;
    try{credential=gatewayCredential(store,'Bearer '+input.key);}
    catch{throw new Fault(403,'预览插件密钥无效或已撤销');}
    if(credential.kind!=='plugin'||credential.sourceId||!hasPluginGrant(store,credential,id))throw new Fault(403,'预览插件授权未通过');
    const abort=new AbortController(),onClose=()=>{if(!res.writableFinished)abort.abort();};
    res.once('close',onClose);
    try{res.json(await previewMcp(sessions,'plugin:'+credential.id,id,sessionId=>targetFor(id,credential,sessionId),input,AbortSignal.any([abort.signal,AbortSignal.timeout(30000)])));}
    finally{res.off('close',onClose);}
  });

  const parser = express.json({limit: '1mb', strict: true});
  app.all(['/mcp', '/mcp/:pluginId'], (req, res, next) => {
    res.set({
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    });
    if (req.get('origin') !== undefined) throw new Fault(403, 'MCP Gateway 仅支持非浏览器客户端');
    res.locals.pluginCredential = gatewayCredential(store, req.get('authorization'));
    next();
  }, parser, async (req, res) => {
    const credential: GatewayCredential = res.locals.pluginCredential;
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
        selector !== undefined && (aggregate || !OPENLAYERS_SESSION.test(selector))) {
      throw new Fault(400, 'MCP 查询参数无效');
    }
    const owner = credential.kind + ':' + credential.id;
    const offered = req.get('mcp-session-id');
    // Existing Cesium clients use the stateless 2026 transport. Only the
    // pinned, legacy-authorized product can receive this compatibility path.
    if (!aggregate && route === 'product.cesium' && credential.kind === 'legacy' &&
        method === 'POST' && rawProtocol === '2026-07-28' && offered === undefined) {
      const selector = req.get('x-cesium-session-id') ?? ('gateway-' + credential.id.slice(0,32));
      if (!OPENLAYERS_SESSION.test(selector) || !req.body || typeof req.body.method !== 'string' ||
          !/^[a-zA-Z0-9_/.-]{1,128}$/.test(req.body.method)) throw new Fault(400, '无效的 Cesium MCP 请求');
      const transient = sessions.open(owner, route);
      const abort = new AbortController();
      const onClose = () => {if (!res.writableFinished) abort.abort();};
      res.once('close', onClose);
      let release: (()=>void)|undefined;
      try {
        release = sessions.begin(transient, 1);
        const target = await targetFor(route, credential, transient.id);
        const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(REQUEST_TIMEOUT)]);
        const upstream = await upstreamRequest(target, 'POST', signal, {body:req.body,protocol:rawProtocol,cesiumSession:selector});
        try {return await forwardMcp(upstream,res,signal);} finally {discard(upstream);}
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
      const targetOf = (id: string) => targetFor(id, credential, session.id, selector);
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
        return await aggregateMcp(req, res, session, sessions, targetOf, () => candidates(credential), signal,budget);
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
      const upstream = await upstreamRequest(target, method, signal, {
        accept: method === 'GET' ? 'text/event-stream' : undefined,
        body: method === 'POST' ? req.body : undefined,
        upstreamId: channel?.upstreamId,
        protocol: rawProtocol,
      });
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
          await targetOf(route);
          const payload=reply.result as {tools?:unknown[]}|undefined;
          if(reply.error)return res.json(reply);
          if(!Array.isArray(payload?.tools))throw new Fault(502,'上游工具列表无效');
          return res.json({...reply,result:{...payload,tools:payload.tools.filter(tool=>tool&&typeof tool==='object'&&'name' in tool&&typeof tool.name==='string'&&credential.tools!.has(tool.name))}});
        }
        return await forwardMcp(upstream, res, signal);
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
}
