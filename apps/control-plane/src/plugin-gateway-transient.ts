import {Fault} from './model.js';
import {channelClient} from './plugin-gateway-channel.js';
import {PROTOCOLS} from './plugin-gateway-protocol.js';
import type {GatewayTrace} from './plugin-gateway-trace.js';
import {discard, sameTarget, upstreamRequest, type GatewaySessions, type Target, type UpstreamBudget} from './plugin-gateway-transport.js';

type Client = ReturnType<typeof channelClient>;
type Admission = Awaited<ReturnType<Client['channelFor']>>;

// Preview and workspace calls are one-shot MCP sessions. They must share
// normal transport limits, generation checks and cleanup on *every* exit.
export async function transientMcp<T>(
  sessions: GatewaySessions, budget: UpstreamBudget, owner: string, id: string,
  resolve: (sessionId: string) => Promise<Target>, signal: AbortSignal, trace: GatewayTrace,
  invoke: (client: Client, admitted: Admission) => Promise<T>, uiCapability?: Record<string, unknown>,
): Promise<T> {
  signal.throwIfAborted();
  const session = sessions.open(owner, id);
  let release: (() => void) | undefined;
  try {
    release = sessions.begin(session, 1);
    session.protocol = PROTOCOLS[0];
    session.uiCapability = uiCapability;
    const targetOf = (pluginId: string) => {
      if (pluginId !== id) throw new Fault(403, '插件会话与目标不一致');
      return resolve(session.id);
    };
    const client = channelClient(session, sessions, targetOf, budget, signal, trace);
    const admitted = await client.channelFor(id);
    const {channel} = admitted;
    let result: T;
    try {
      result = await invoke(client, admitted);
    } finally {
      if (channel.upstreamId) {
        try {
          const current = await resolve(session.id);
          sameTarget(channel, current);
          const free = budget.acquire(id);
          try {
            discard(await upstreamRequest(current, 'DELETE', AbortSignal.timeout(1500), {
              upstreamId: channel.upstreamId, protocol: channel.protocol, traceId: trace.id,
            }));
          } finally { free(); }
        } catch {
          // Upstream DELETE is optional. Never retry a tool or reuse this channel.
          trace.markIfUnset('partial');
        }
      }
    }
    // Cleanup introduced another await; it cannot authorize a stale result.
    if (channel.upstreamId) sameTarget(channel, await resolve(session.id));
    sessions.assertOpen(session);
    signal.throwIfAborted();
    return result;
  } finally {
    release?.();
    sessions.close(session);
  }
}
