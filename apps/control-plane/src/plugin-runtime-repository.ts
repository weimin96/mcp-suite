import type {DatabaseSync} from 'node:sqlite';
import {PluginRepository} from './plugins.js';

export type ObservationPhase='starting'|'checking'|'stopping'|'ready'|'stopped'|'error';

/** Transaction-scoped runtime evidence. No checkpoint, persisted observation
 * or event is itself a grant to route a request. */
export class PluginRuntimeRepository {
  constructor(private readonly db:DatabaseSync){}

  containerOwners(){
    return this.db.prepare("SELECT runtime_owner FROM mcp_plugins WHERE json_extract(manifest,'$.runtime.kind')='container'")
      .all().map(row=>String(row.runtime_owner));
  }

  snapshot(){
    return {
      records:new PluginRepository(this.db).runtimes(),
      seq:Number(this.db.prepare('SELECT IFNULL(MAX(seq),0) AS seq FROM mcp_plugin_events').get()?.seq),
    };
  }

  eventsAfter(seq:number){
    return this.db.prepare('SELECT seq,plugin_id,event FROM mcp_plugin_events WHERE seq>? ORDER BY seq LIMIT 1024').all(seq);
  }

  note(id:string,owner:string,revision:number,phase:ObservationPhase,failureCount:number,error?:string){
    const current=this.db.prepare(`SELECT desired_state,container_daemon,json_extract(manifest,'$.runtime.kind') AS kind
      FROM mcp_plugins WHERE id=? AND runtime_owner=? AND runtime_revision=?`).get(id,owner,revision);
    if(!current)return false;
    // A license or trust denial can be stopping an enabled workload. It
    // cannot make a disabled workload ready, or a retained daemon stopped.
    if((phase==='starting'||phase==='checking'||phase==='ready')&&current.desired_state!=='enabled')return false;
    if(phase==='ready'&&current.kind==='container'&&!current.container_daemon)return false;
    if(phase==='stopped'&&(current.desired_state!=='disabled'||current.container_daemon))return false;
    const prior=this.db.prepare('SELECT runtime_owner,runtime_revision,phase,error FROM mcp_plugin_runtime_observation WHERE plugin_id=?').get(id);
    this.db.prepare(`INSERT INTO mcp_plugin_runtime_observation(plugin_id,runtime_owner,runtime_revision,phase,failure_count,updated_at,error)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(plugin_id) DO UPDATE SET runtime_owner=excluded.runtime_owner,
      runtime_revision=excluded.runtime_revision,phase=excluded.phase,failure_count=excluded.failure_count,
      updated_at=excluded.updated_at,error=excluded.error`).run(id,owner,revision,phase,failureCount,new Date().toISOString(),error??null);
    if(!prior||prior.runtime_owner!==owner||prior.runtime_revision!==revision||prior.phase!==phase||prior.error!==(error??null)){
      this.db.prepare('INSERT INTO mcp_plugin_events(plugin_id,runtime_owner,runtime_revision,event,detail) VALUES(?,?,?,?,?)')
        .run(id,owner,revision,'runtime_'+phase,error??null);
    }
    return true;
  }

  history(id:string,before:number,limit:number){
    // Keep historical events across registration changes, never present the
    // previous generation's observation as the current one between ticks.
    const observation=this.db.prepare(`SELECT o.runtime_owner AS owner,o.runtime_revision AS revision,o.phase,
      o.failure_count AS failures,o.updated_at AS updatedAt,o.error FROM mcp_plugin_runtime_observation o
      JOIN mcp_plugins p ON p.id=o.plugin_id AND p.runtime_owner=o.runtime_owner AND p.runtime_revision=o.runtime_revision
      WHERE o.plugin_id=?`).get(id)??null;
    const events=this.db.prepare(`SELECT seq,event,runtime_owner AS owner,runtime_revision AS revision,detail,occurred_at AS occurredAt
      FROM mcp_plugin_events WHERE plugin_id=? AND seq<? ORDER BY seq DESC LIMIT ?`).all(id,before,limit);
    return {observation,events};
  }
}
