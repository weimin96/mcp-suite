import type {Request} from 'express';
import {controlProducts, isControlProduct, type ControlProduct} from '@mcp-suite/control-contracts';
import type {GatewayCredential, GatewayRegistration, PluginAccessStore} from './plugin-access.js';
import {runtimeOrigin} from './plugin-gateway-transport.js';
import {Fault} from './model.js';

export const SELECTOR = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export function safeEndpoint(value: string | undefined) {
  if (!value || value.length > 2048 || /[\\\s\u0000-\u001f\u007f?#]/.test(value) ||
      !/^https?:\/\/[^/@%]+(?:\/|$)/i.test(value) || !URL.canParse(value)) return;
  return new URL(value);
}

export function legacyProduct(manifest: GatewayRegistration['manifest']): ControlProduct | undefined {
  const {id, legacyProduct: claimed} = manifest;
  const fixed = controlProducts.find(product => id === 'product.' + product);
  if (claimed !== undefined) {
    if (!isControlProduct(claimed) || fixed && fixed !== claimed) throw new Fault(403, '旧产品映射无效');
    return claimed;
  }
  return fixed;
}

// Only pinned, independently authorized legacy products may use these paths.
export function legacyGateway(urls?: ReadonlyMap<ControlProduct, string>) {
  const legacy = new Map<ControlProduct, URL>();
  for (const product of controlProducts) {
    const configured = urls?.get(product) ?? process.env['MCP_PLUGIN_' + product.toUpperCase() + '_MCP_URL'];
    if (configured === undefined || configured === '') continue;
    const url = safeEndpoint(configured);
    if (!url) throw new Error('旧产品 MCP 端点配置无效：' + product);
    legacy.set(product, url);
  }
  const protectedOrigins = new Set([...legacy.values()].map(runtimeOrigin));

  return {
    async authorize(store: PluginAccessStore, credential: Extract<GatewayCredential, {kind: 'legacy'}>,
      manifest: GatewayRegistration['manifest']) {
      const product = legacyProduct(manifest), pinned = product && legacy.get(product);
      if (!product || !pinned || manifest.runtime.kind !== 'remote' ||
          safeEndpoint(manifest.runtime.url)?.href !== pinned.href || !await store.authorize(product, credential.raw)) {
        throw new Fault(403, '旧产品授权未通过');
      }
      return product;
    },

    assertEndpoint(endpoint: URL, product?: ControlProduct) {
      if (product ? endpoint.href !== legacy.get(product)?.href : protectedOrigins.has(runtimeOrigin(endpoint))) {
        throw new Fault(403, '插件 Runtime 身份未通过验证');
      }
    },

    select(endpoint: URL, gatewayId: string, product?: ControlProduct, selector?: string) {
      if (selector !== undefined && product !== 'openlayers') throw new Fault(400, '插件不接受 sessionId 参数');
      if (product === 'openlayers') endpoint.searchParams.set('sessionId', selector ?? 'gateway-' + gatewayId);
    },
  };
}

export function statelessSession(req: Request, route: string, credential: GatewayCredential) {
  if (route !== 'product.cesium' || credential.kind !== 'legacy' || req.method !== 'POST' ||
      req.get('mcp-protocol-version') !== '2026-07-28' || req.get('mcp-session-id') !== undefined) return;
  const selector = req.get('x-cesium-session-id') ?? ('gateway-' + credential.id.slice(0, 32));
  if (!SELECTOR.test(selector) || !req.body || typeof req.body.method !== 'string' ||
      !/^[a-zA-Z0-9_/.-]{1,128}$/.test(req.body.method)) throw new Fault(400, '无效的 Cesium MCP 请求');
  return selector;
}
