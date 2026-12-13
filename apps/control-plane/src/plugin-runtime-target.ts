import type {PluginManifest} from '@mcp-suite/control-contracts/plugin-manifest';
import {Fault} from './model.js';

export type PluginTarget = {mcpUrl?: string; appUrl?: string; upstreamToken?: string};
export function targets(manifest: PluginManifest, upstreamToken?: string, hostPort?: number, desktop=false) {
  const {runtime, capabilities} = manifest;
  const hasMcp = capabilities.includes('mcp');
  const hasApp = capabilities.includes('app');
  // The Runner only returns the inspected loopback port. No authority or
  // hostname is accepted from the plugin manifest or RPC response.
  if(runtime.kind==='container'&&(hostPort===undefined||!Number.isSafeInteger(hostPort)||hostPort<1||hostPort>65535))
    throw new Fault(503,'插件容器没有有效的随机回环端口');
  const host=desktop?'host.docker.internal':'127.0.0.1';
  const relative = (path: string) => 'http://' + host + ':' + hostPort + (path.startsWith('/') ? path : '/' + path);
  const mcpUrl = hasMcp ? runtime.kind === 'remote' ? runtime.url : relative(runtime.mcpPath ?? '/mcp') : undefined;
  const appUrl = hasApp ? runtime.kind === 'remote' ? runtime.appUrl : relative(runtime.appPath ?? '/') : undefined;
  if (!mcpUrl && !appUrl) throw new Fault(503, '插件未声明可用的服务地址');
  const healthUrl = runtime.kind === 'remote' ? runtime.healthUrl : runtime.healthPath && relative(runtime.healthPath);
  return {target: {mcpUrl, appUrl, upstreamToken}, healthUrl};
}

export async function probe(url: string, target: PluginTarget, signal: AbortSignal) {
  const healthOrigin = new URL(url).origin;
  // An independently hosted Viewer is not an MCP credential recipient.
  const authenticatedOrigin = target.mcpUrl && new URL(target.mcpUrl).origin === healthOrigin;
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'GET', redirect: 'manual', signal,
      headers: target.upstreamToken && authenticatedOrigin ? {authorization: 'Bearer ' + target.upstreamToken} : undefined,
    });
  } catch {
    throw new Fault(503, signal.aborted ? '插件健康检查超时或已取消' : '无法连接插件健康检查地址');
  }
  // Health is status-only. Never consume or store an upstream response body.
  void response.body?.cancel().catch(() => {});
  if (!response.ok) throw new Fault(503, '插件健康检查返回 HTTP ' + response.status);
}

