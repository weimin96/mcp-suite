import {controlRecord,type ControlProduct} from './legacy-control.js';

/** Compatibility contract of the standalone Modra monitor. */
export type RuntimeSummary={
  product:ControlProduct;
  state:'reachable'|'unavailable'|'unconfigured';
  lastApiActivityAt:string|null;
  viewerConnected:number|null;
  viewerReady:number|null;
};

export const runtimeCounterNames=['mcpSessions','viewerConnected','viewerReady','inFlightRequests'] as const
/** null means the adapter does not observe this counter; zero is a real measurement. */
export type RuntimeCounters = Record<typeof runtimeCounterNames[number], number|null>
export type RuntimeHeartbeat = RuntimeCounters & {instanceId:string}
export type RuntimeHeartbeatRequest = RuntimeHeartbeat & {product:ControlProduct}
export type RuntimeInstanceObservation = RuntimeHeartbeat & {lastHeartbeatAt:string}
export type RuntimeObservation = RuntimeCounters & {
  product:ControlProduct
  state:'reachable'|'unavailable'|'unconfigured'
  lastHeartbeatAt:string|null
  instances:RuntimeInstanceObservation[]
}
export type RuntimeMonitorOverview = {runtimes:RuntimeObservation[]}

type HeartbeatValidation = {heartbeat:RuntimeHeartbeat} | {error:'instance'|'counter'|'readiness'}
const heartbeatFields = new Set<string>(['product','instanceId',...runtimeCounterNames])
export function readRuntimeHeartbeat(value:unknown):HeartbeatValidation {
  const record=controlRecord(value)
  if (!record || typeof record.instanceId !== 'string' || !/^[a-zA-Z0-9._:-]{1,128}$/.test(record.instanceId) ||
    Object.keys(record).some(key => !heartbeatFields.has(key))) return {error:'instance'}
  const counts={} as RuntimeCounters
  for (const key of runtimeCounterNames) {
    const count=record[key]
    if (count !== null && !(typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 && count <= 2_147_483_647)) return {error:'counter'}
    counts[key]=count
  }
  if (counts.viewerConnected !== null && counts.viewerReady !== null && counts.viewerReady > counts.viewerConnected) return {error:'readiness'}
  return {heartbeat:{instanceId:record.instanceId,...counts}}
}
