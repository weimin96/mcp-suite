import type {DatabaseSync} from 'node:sqlite';
import {
  controlProducts,runtimeCounterNames,
  type ControlProduct,type RuntimeCounters,type RuntimeHeartbeat,type RuntimeInstanceObservation,type RuntimeMonitorOverview,
} from '@mcp-suite/control-contracts';

const retentionMs=86_400_000;
const activeMs=30_000;

/** Heartbeats are observations. Registry freeze blocks administrative edits, while this projection continues to receive observations. */
export class RuntimeObservationRepository {
  constructor(private readonly db:DatabaseSync){}

  record(product:ControlProduct,heartbeat:RuntimeHeartbeat,now=Date.now()){
    this.db.prepare(`INSERT INTO mcp_control_heartbeats(product,instance_id,received_at,mcp_sessions,viewer_connected,viewer_ready,in_flight_requests)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(product,instance_id) DO UPDATE SET received_at=excluded.received_at,mcp_sessions=excluded.mcp_sessions,
      viewer_connected=excluded.viewer_connected,viewer_ready=excluded.viewer_ready,in_flight_requests=excluded.in_flight_requests`)
      .run(product,heartbeat.instanceId,now,heartbeat.mcpSessions,heartbeat.viewerConnected,heartbeat.viewerReady,heartbeat.inFlightRequests);
    this.db.prepare('DELETE FROM mcp_control_heartbeats WHERE received_at < ?').run(now-retentionMs);
  }

  read(configured:ReadonlySet<ControlProduct>,now=Date.now()):RuntimeMonitorOverview{
    const rows=this.db.prepare(`SELECT product,instance_id AS instanceId,received_at AS receivedAt,mcp_sessions AS mcpSessions,
      viewer_connected AS viewerConnected,viewer_ready AS viewerReady,in_flight_requests AS inFlightRequests
      FROM mcp_control_heartbeats WHERE received_at > ? ORDER BY received_at DESC,instance_id`).all(now-retentionMs);
    return {runtimes:controlProducts.map(product=>{
      const all=rows.filter(row=>row.product===product);
      const live=all.filter(row=>Number(row.receivedAt)>now-activeMs);
      const counts={} as RuntimeCounters;
      const instances:RuntimeInstanceObservation[]=live.map(row=>{
        const counters={} as RuntimeCounters;
        for(const counter of runtimeCounterNames)counters[counter]=row[counter]===null?null:Number(row[counter]);
        return {instanceId:String(row.instanceId),lastHeartbeatAt:new Date(Number(row.receivedAt)).toISOString(),...counters};
      });
      for(const key of runtimeCounterNames){
        counts[key]=instances.length&&instances.every(instance=>instance[key]!==null)
          ?instances.reduce((total,instance)=>total+(instance[key]??0),0):null;
      }
      return {product,state:!configured.has(product)?'unconfigured':instances.length?'reachable':'unavailable',
        lastHeartbeatAt:all.length?new Date(Number(all[0].receivedAt)).toISOString():null,instances,...counts};
    })};
  }
}
