import {createPublicKey, verify} from 'node:crypto';
import {existsSync, readFileSync, writeFileSync, statSync} from 'node:fs';
import type {Express, Request, Response, NextFunction} from 'express';
import {Fault} from './model.js';

type Claims = {customer: string; installationId: string; issuedAt: string; expiresAt: string; entitlements: string[]};
export type PluginLicense = {
  assertAllowed(id: string): void;
  assertCanEnable(id: string): void;
  status(): {mode: 'development' | 'licensed' | 'invalid'; customer?: string; installationId?: string; expiresAt?: string; reason?: string};
};

function parseLicense(raw: string, publicPem: string, installationId?: string): Claims {
  if(Buffer.byteLength(raw)>128*1024)throw new Error('license 超出大小限制');
  const envelope = JSON.parse(raw) as {payload?: string; signature?: string};
  if (typeof envelope.payload !== 'string' || typeof envelope.signature !== 'string') throw new Error('license envelope 无效');
  const bytes = Buffer.from(envelope.payload, 'base64url');
  const key=createPublicKey(publicPem);
  if (key.asymmetricKeyType!=='ed25519'||!verify(null, bytes, key, Buffer.from(envelope.signature, 'base64url'))) throw new Error('license 签名无效');
  const c = JSON.parse(bytes.toString('utf8')) as Claims;
  if (!c || typeof c.customer !== 'string' || !c.customer || typeof c.installationId !== 'string' || !c.installationId ||
      !Number.isFinite(Date.parse(c.issuedAt)) || !Number.isFinite(Date.parse(c.expiresAt)) ||
      Date.parse(c.issuedAt) > Date.now() || Date.parse(c.expiresAt) <= Date.now() ||
      Date.parse(c.expiresAt) <= Date.parse(c.issuedAt) ||
      installationId !== undefined && c.installationId !== installationId || !Array.isArray(c.entitlements) ||
      !c.entitlements.length || !c.entitlements.every(id => typeof id === 'string' && /^[a-z0-9][a-z0-9._-]{0,127}$/.test(id))) {
    throw new Error('license claims 无效或已过期');
  }
  return c;
}

export function pluginLicense(env: NodeJS.ProcessEnv): PluginLicense {
  const stateDir = env.MCP_CONTROL_DATA_DIR ?? '/var/lib/mcp-control';
  const marker = stateDir + '/plugin-license.mode';
  const configured = Boolean(env.MCP_CONTROL_PLUGIN_LICENSE || env.MCP_CONTROL_PLUGIN_LICENSE_FILE || env.MCP_CONTROL_PLUGIN_LICENSE_PUBLIC_KEY || existsSync(marker));
  if (!configured) return {assertAllowed() {}, assertCanEnable() {}, status: () => ({mode: 'development'})};
  try {
    if (!existsSync(marker)) writeFileSync(marker, 'licensed\n', {flag: 'wx', mode: 0o600});
    if (!env.MCP_CONTROL_PLUGIN_LICENSE_PUBLIC_KEY) throw new Error('公钥未配置');
    if (!env.MCP_CONTROL_INSTALLATION_ID) throw new Error('安装 ID 未配置');
    const file=env.MCP_CONTROL_PLUGIN_LICENSE_FILE;
    if(env.MCP_CONTROL_PLUGIN_LICENSE===undefined&&(!file||!statSync(file).isFile()||statSync(file).size>128*1024))throw new Error('license 文件不可用');
    const raw = env.MCP_CONTROL_PLUGIN_LICENSE ?? readFileSync(file!, 'utf8');
    const claims = parseLicense(raw, env.MCP_CONTROL_PLUGIN_LICENSE_PUBLIC_KEY, env.MCP_CONTROL_INSTALLATION_ID);
    const allowed = new Set(claims.entitlements);
    return {
      assertAllowed(id) { if (Date.parse(claims.expiresAt) <= Date.now() || !allowed.has(id)) throw new Fault(403, '插件许可未授权或已过期'); },
      assertCanEnable(id) { this.assertAllowed(id); },
      status: () => Date.parse(claims.expiresAt)<=Date.now()?{mode:'invalid',reason:'许可已过期'}:({mode: 'licensed', customer: claims.customer, installationId: claims.installationId, expiresAt: claims.expiresAt}),
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'license 无效';
    return {assertAllowed() {throw new Fault(503, '插件许可校验失败');}, assertCanEnable() {throw new Fault(503, '插件许可校验失败');}, status: () => ({mode: 'invalid', reason})};
  }
}

/** Mount after JSON/error middleware setup; protects enablement and both gateway paths server-side. */
export function mountPluginLicense(app: Express, license: PluginLicense) {
  app.get('/api/admin/plugin-license', (_req, res) => res.set('Cache-Control', 'no-store').json(license.status()));
  app.use((req: Request, _res: Response, next: NextFunction) => {
    try {
      const state = /^\/api\/admin\/plugins\/([a-z0-9][a-z0-9._-]{0,127})\/desired-state$/.exec(req.path);
      if (state && req.method === 'PUT' && (req.body?.desiredState === 'enabled' || req.body?.state === 'enabled')) license.assertCanEnable(state[1]);
      const appEntry = /^\/api\/admin\/plugins\/([a-z0-9][a-z0-9._-]{0,127})\/application$/.exec(req.path);
      if (appEntry && req.method === 'GET') license.assertAllowed(appEntry[1]);
      const mcp = /^\/mcp\/([a-z0-9][a-z0-9._-]{0,127})$/.exec(req.path);
      if (mcp) license.assertAllowed(mcp[1]);
      next();
    } catch (error) { next(error); }
  });
}
