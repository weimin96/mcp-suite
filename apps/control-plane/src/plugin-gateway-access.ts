import {scopedTraceBinding} from '@mcp-suite/control-contracts/plugin-otlp';
import {signScopedPluginIdentity, isScopedPluginSecret} from '@mcp-suite/control-contracts/plugin-identity';
import {isPluginId, type PluginManifest} from '@mcp-suite/control-contracts/plugin-manifest';
import type {ControlProduct} from '@mcp-suite/control-contracts';
import {GatewayRepository} from './access/gateway-repository.js';
import {hasPluginGrant, type GatewayCredential, type PluginAccessStore} from './plugin-access.js';
import type {PluginApplicationGateway} from './plugin-application-gateway.js';
import {legacyGateway, legacyProduct, safeEndpoint} from './plugin-gateway-legacy.js';
import type {GatewayTrace} from './plugin-gateway-trace.js';
import {PluginUnavailable, runtimeOrigin, targetIdentity, type Target} from './plugin-gateway-transport.js';
import type {PluginLicense} from './plugin-license.js';
import {digest, Fault} from './model.js';

type Runtime = {mcpUrl?: string; appUrl?: string; upstreamToken?: string};
export interface PluginGatewayController {
  resolve(id: string): Promise<Runtime | undefined>;
  resolveCurrent?(id: string, expected: {owner: string; revision: number}): Runtime;
}

export type GatewaySecrets = {
  admin: string;
  tokens?: ReadonlyMap<ControlProduct, string>;
  legacyMcpUrls?: ReadonlyMap<ControlProduct, string>;
  publicOrigin?: string;
};

// A phase-local snapshot, never stored on a session or reused after upstream I/O.
export interface PluginAccessContext {
  readonly pluginId: string;
  readonly owner: string;
  readonly revision: number;
  readonly keyId: string;
  readonly spaceId?: string;
  readonly capabilities: Readonly<PluginManifest['capabilities']>;
  readonly artifacts?: PluginManifest['artifacts'];
  readonly target: Target;
}

export function gatewayAccess(store: PluginAccessStore, controller: PluginGatewayController,
  secrets: GatewaySecrets, license?: PluginLicense, appGateway?: PluginApplicationGateway) {
  const legacy = legacyGateway(secrets.legacyMcpUrls);
  const controlTokens = new Set([secrets.admin, ...(secrets.tokens?.values() ?? [])]);
  const publicEndpoint = safeEndpoint(secrets.publicOrigin ?? process.env.MCP_CONTROL_PUBLIC_ORIGIN);
  const publicOrigin = publicEndpoint && runtimeOrigin(publicEndpoint);

  function available(id: string, capability: 'mcp' | 'app', credential?: GatewayCredential) {
    if (!isPluginId(id) || credential?.kind === 'plugin' && !credential.grants.has(id)) {
      throw new Fault(403, '插件授权未通过');
    }
    license?.assertAllowed(id);
    const key = credential?.kind === 'plugin' && !credential.sourceId ? credential : undefined;
    const state = store.pluginAccessRead(db => new GatewayRepository(db).generation(id, key));
    if (!state.manifest.capabilities.includes(capability)) throw new Fault(404, '插件未声明此能力');
    if (state.desiredState !== 'enabled') throw new Fault(503, '插件已停用');
    if (credential?.kind === 'plugin' && (legacyProduct(state.manifest) ||
        credential.sourceId && !hasPluginGrant(store, credential, id))) throw new Fault(403, '插件授权未通过');
    return state;
  }

  async function special(credential: GatewayCredential, state: ReturnType<typeof available>) {
    if (credential.kind === 'legacy') return legacy.authorize(store, credential, state.manifest);
    if (credential.sourceId) {
      license?.assertAllowed(credential.sourceId);
      if (!await controller.resolve(credential.sourceId)) throw new Fault(403, '插件授权未通过');
    }
  }

  function target(state: ReturnType<typeof available>, runtime: Runtime | undefined, credential: GatewayCredential,
    gatewayId: string, selector?: string, product?: ControlProduct): Target {
    const {manifest, version} = state;
    if (!runtime?.mcpUrl) throw new PluginUnavailable();
    const endpoint = safeEndpoint(runtime.mcpUrl);
    if (!endpoint) throw new Fault(503, '插件 MCP 地址无效');
    legacy.assertEndpoint(endpoint, product);
    if (manifest.runtime.kind === 'container' && manifest.runtime.identity === 'scoped-v2') {
      if (credential.kind !== 'plugin' || credential.sourceId || !credential.spaceId || !appGateway ||
          !isScopedPluginSecret(runtime.upstreamToken)) throw new Fault(403, '插件身份或应用网关未配置');
      const token = signScopedPluginIdentity(runtime.upstreamToken, {kind: 'request', pluginId: manifest.id,
        keyId: credential.id, spaceId: credential.spaceId, instance: digest(version),
        sessionId: selector ?? 'gateway-' + gatewayId, appOrigin: appGateway.publicOrigin(manifest.id)});
      const identity = targetIdentity(version, endpoint.href,
        runtime.upstreamToken + ':' + credential.id + ':' + credential.spaceId + ':' + (selector ?? gatewayId));
      return {url: endpoint.href, token, identity};
    }
    legacy.select(endpoint, gatewayId, product, selector);
    const token = credential.kind === 'legacy' ? credential.raw : runtime.upstreamToken;
    if (token !== undefined && (!/^[!-~]{1,4096}$/.test(token) || token.includes(',') ||
        credential.kind === 'plugin' && (controlTokens.has(token) || /^(?:mcpctl_|modra_sk_|mcpplug_|mcpcall_|mcpenroll_|mcpwork_)/.test(token)))) {
      throw new Fault(503, '插件上游凭据无效');
    }
    return {url: endpoint.href, token, identity: targetIdentity(version, endpoint.href, token)};
  }

  async function contextFor(id: string, credential: GatewayCredential, gatewayId: string,
    selector?: string, trace?: GatewayTrace): Promise<PluginAccessContext> {
    const read = () => available(id, 'mcp', credential);
    const authorize = () => trace ? trace.sync('authorization', read) : read();
    const initial = authorize();
    trace?.plugin(id, initial.manifest.version, initial.revision);
    const refresh = () => {
      const fresh = authorize();
      if (fresh.version !== initial.version) throw new Fault(503, '插件运行状态已变更');
      return fresh;
    };
    const alternate = credential.kind === 'legacy' || Boolean(credential.sourceId);
    const check = () => special(credential, initial);
    const alternateGrant = () => trace ? trace.measure('authorization', check) : check();
    const product = alternate ? await alternateGrant() : undefined;
    // refresh() includes the live service grant, bound to both runtime
    // generations. Re-read once after each actual async authority check.
    let state = alternate ? refresh() : initial;
    const finish = trace?.begin('routing');
    let runtime: Runtime | undefined;
    try {
      // The local controller validates this exact generation, including latest
      // proof, health and upgrade fences. Async controllers get a new snapshot.
      runtime = controller.resolveCurrent ? controller.resolveCurrent(id, initial) : await controller.resolve(id);
      finish?.();
    } catch (failure) {
      finish?.(true);
      if (failure instanceof Fault && failure.status === 503) throw new PluginUnavailable();
      throw failure;
    }
    if (!controller.resolveCurrent) {
      if (alternate) await alternateGrant();
      state = refresh();
    }
    const resolved=target(state,runtime,credential,gatewayId,selector,product);
    // Only a freshly signed scoped-v2 container receives W3C context. Never
    // propagate incoming request headers or persist context in a session.
    if(state.manifest.runtime.kind==='container'&&state.manifest.runtime.identity==='scoped-v2'&&
      trace?.traceparent&&runtime?.upstreamToken&&resolved.token){
      resolved.traceparent=trace.traceparent;
      resolved.traceProof=scopedTraceBinding(runtime.upstreamToken,resolved.token,trace.traceparent);
    }
    return {pluginId: id, owner: state.owner, revision: state.revision, keyId: credential.id,
      spaceId: credential.kind === 'plugin' ? credential.spaceId : undefined, capabilities: state.manifest.capabilities,
      artifacts: state.manifest.artifacts, target:resolved};
  }

  async function targetFor(id: string, credential: GatewayCredential, gatewayId: string, selector?: string, trace?: GatewayTrace) {
    return (await contextFor(id, credential, gatewayId, selector, trace)).target;
  }

  async function candidates(credential: GatewayCredential) {
    const ids: string[] = [];
    if (credential.kind === 'plugin' && credential.sourceId) throw new Fault(403, '服务授权不支持聚合发现');
    const manifests = credential.kind === 'plugin'
      ? store.pluginAccessRead(db => new GatewayRepository(db).candidates(credential))
      : store.listPlugins().filter(row => row.desiredState === 'enabled').map(row => row.manifest);
    for (const manifest of manifests) {
      if (!manifest.capabilities.includes('mcp')) continue;
      try {
        if (credential.kind === 'plugin' && (!credential.grants.has(manifest.id) || legacyProduct(manifest))) continue;
        license?.assertAllowed(manifest.id);
        if (credential.kind === 'legacy') await legacy.authorize(store, credential, manifest);
        ids.push(manifest.id);
      } catch (error) {
        if (!(error instanceof Fault) || error.status !== 403) throw error;
      }
    }
    return ids;
  }

  return {contextFor, targetFor, available, candidates, controlTokens, publicOrigin};
}
