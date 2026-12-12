import {MAX_PLUGIN_GRANTS} from './plugin-access.js';
import type {channelClient, Session, TargetOf} from './plugin-gateway-channel.js';
import {MAX_PAGES, MAX_TOOLS, object, TOOL_NAME, type Rpc} from './plugin-gateway-protocol.js';
import {MAX_RESPONSE_BYTES, PluginUnavailable, type UpstreamBudget} from './plugin-gateway-transport.js';
import type {GatewayTrace} from './plugin-gateway-trace.js';
import {Fault} from './model.js';

type Collection = {identity: string; entries: Rpc[]};
type Discovery = (pluginId: string) => Promise<Collection>;
type Capability = 'tools' | 'resources' | 'prompts' | 'resourceTemplates';
const CACHE_BYTES = 256 * 1024;
const CACHE_MS = 5000;

export function discovery(session: Session, client: ReturnType<typeof channelClient>, targetOf: TargetOf,
  candidates: () => Promise<string[]>, budget: UpstreamBudget, trace: GatewayTrace) {

  async function tools(pluginId: string): Promise<Collection> {
    const target = await targetOf(pluginId);
    const cache = session.discovery ??= new Map();
    const hit = cache.get(pluginId);
    if (hit && hit.identity === target.identity && hit.expiresAt > Date.now()) {
      return {entries: hit.tools, identity: target.identity};
    }
    cache.delete(pluginId);
    const finish = budget.discovery(target.identity);
    try {
      const admitted = await client.channelFor(pluginId, true, target);
      const {list, bytes} = await client.tools(admitted);
      const used = [...cache.values()].reduce((sum, entry) => sum + entry.bytes, 0);
      if (cache.size < MAX_PLUGIN_GRANTS && used + bytes <= CACHE_BYTES) {
        cache.set(pluginId, {identity: target.identity, expiresAt: Date.now() + CACHE_MS, tools: list, bytes});
      }
      finish(true);
      return {entries: list, identity: target.identity};
    } catch (error) { finish(false); throw error; }
  }

  function other(kind: Exclude<Capability, 'tools'>): Discovery {
    const capability = kind === 'resourceTemplates' ? 'resources' : kind;
    const method = kind === 'resourceTemplates' ? 'resources/templates/list' : kind + '/list';
    return async pluginId => {
      const admitted = await client.channelFor(pluginId, true);
      const entries: Rpc[] = [];
      const identity = admitted.target.identity;
      if (!Object.hasOwn(admitted.channel.capabilities ?? {}, capability)) return {entries, identity};
      let cursor: string | undefined, bytes = 0;
      for (let page = 0; page < MAX_PAGES; page++) {
        const current = page === 0 ? admitted : await client.channelFor(pluginId);
        const reply = await client.rpc(pluginId, method, cursor ? {cursor} : {}, current);
        const payload = object(reply.result);
        if (!Array.isArray(payload?.[kind])) throw new Fault(502, '上游 ' + kind + ' 列表无效');
        for (const item of payload[kind] as unknown[]) {
          const entry = object(item);
          if (!entry || typeof entry.name !== 'string' || !entry.name || entry.name.length > 512) {
            throw new Fault(502, '上游 ' + kind + ' 定义无效');
          }
          if (kind === 'resources' && (typeof entry.uri !== 'string' || !entry.uri || entry.uri.length > 2048 ||
              !URL.canParse(entry.uri))) throw new Fault(502, '上游资源 URI 无效');
          if (kind === 'prompts' && !TOOL_NAME.test(pluginId + '--' + entry.name)) throw new Fault(502, '上游提示词名称无效');
          if (entries.length >= MAX_TOOLS || (bytes += Buffer.byteLength(JSON.stringify(entry)) + 1) > MAX_RESPONSE_BYTES) {
            throw new Fault(413, '聚合 ' + kind + ' 超过上限');
          }
          entries.push(entry);
        }
        if (payload.nextCursor === undefined) break;
        if (typeof payload.nextCursor !== 'string' || !payload.nextCursor || payload.nextCursor === cursor ||
            payload.nextCursor.length > 2048 || page === MAX_PAGES - 1) throw new Fault(502, '上游列表分页无效');
        cursor = payload.nextCursor;
      }
      return {entries, identity};
    };
  }

  return (kind: Capability) => trace.measure('discovery', async () => {
    const ids = await trace.measure('authorization', candidates);
    const eligible = new Set(ids);
    for (const [id, hit] of session.discovery ?? []) {
      if (!eligible.has(id) || hit.expiresAt <= Date.now()) session.discovery?.delete(id);
    }
    const discover = kind === 'tools' ? tools : other(kind);
    const lists = new Map<string, Collection>();
    const failures: {pluginId: string; reason: string}[] = [];
    let next = 0, bytes = 0, count = 0;
    const worker = async () => {
      while (next < ids.length) {
        const pluginId = ids[next++];
        try {
          const list = await discover(pluginId);
          count += list.entries.length;
          bytes += Buffer.byteLength(JSON.stringify(list.entries));
          if (count > MAX_TOOLS || bytes > MAX_RESPONSE_BYTES) throw new Fault(413, '聚合列表超过上限');
          lists.set(pluginId, list);
        } catch (failure) {
          if (!(failure instanceof Fault) || ![429, 502, 503, 504].includes(failure.status)) throw failure;
          const reason = failure instanceof PluginUnavailable ? '未就绪' :
            failure.message === '插件工具发现暂时熔断' ? '熔断冷却' : '发现失败';
          failures.push({pluginId, reason});
          session.discovery?.delete(pluginId);
        }
      }
    };
    const outcomes = await Promise.allSettled(Array.from({length: Math.min(4, ids.length)}, worker));
    const rejected = outcomes.find(o => o.status === 'rejected');
    if (rejected?.status === 'rejected') throw rejected.reason;
    if (kind === 'tools' && ids.length && !lists.size && failures.some(f => f.reason !== '未就绪')) {
      throw new Fault(502, '全部插件工具发现失败');
    }

    // Even an early cache hit must survive the wait for all other plugins.
    // Check once per contributing generation, not once per tool or template.
    const entries: {pluginId: string; identity: string; entry: Rpc}[] = [];
    for (const pluginId of ids) {
      const list = lists.get(pluginId);
      if (!list) continue;
      if ((await targetOf(pluginId)).identity !== list.identity) throw new Fault(503, '插件运行状态已变更');
      for (const entry of list.entries) entries.push({pluginId, identity: list.identity, entry});
    }
    failures.sort((a, b) => a.pluginId.localeCompare(b.pluginId));
    if (failures.length) trace.mark('partial');
    return {entries, failures, eligible};
  });
}
