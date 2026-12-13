import type {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import type {Store} from './db.js';
import type {PluginDesiredState} from '@mcp-suite/control-contracts/plugin-manifest';
import {Fault} from './model.js';
import {PluginRepository} from './plugins.js';
import type {ReadinessSummary,toolDiff} from './plugin-upgrade-readiness.js';

type Verification = {before?:ReadinessSummary;candidate?:ReadinessSummary;rollback?:ReadinessSummary;toolDiff?:ReturnType<typeof toolDiff>};
type ActivePhase='stopping'|'checkpointing'|'switching'|'starting'|'verifying'|'rolling_back'|'verifying_rollback';
type Terminal='succeeded'|'rolled_back'|'failed';
const next:Record<ActivePhase,readonly (ActivePhase|Terminal)[]>={
  stopping:['checkpointing','rolling_back'],
  checkpointing:['switching','rolling_back'],
  switching:['starting','rolling_back'],
  starting:['verifying','rolling_back'],
  verifying:['succeeded','rolling_back'],
  rolling_back:['verifying_rollback','failed'],
  verifying_rollback:['rolled_back','failed'],
};
const conflict=():never=>{throw new Fault(409,'插件升级操作或阶段已变更');};

const fields=`operation_id AS operationId,from_version AS fromVersion,to_version AS toVersion,
    status,phase,error,checkpoint,updated_at AS updatedAt`;

export function upgradeStatus(db:DatabaseSync,id:string) {
  return db.prepare('SELECT '+fields+' FROM mcp_plugin_upgrades WHERE plugin_id=?').get(id)??null;
}

export function currentUpgrade(db:DatabaseSync,id:string) {
  const row=db.prepare('SELECT '+fields+',proof FROM mcp_plugin_upgrades WHERE plugin_id=?').get(id);
  if(!row)return null;
  return {...row,proof:row.proof?JSON.parse(String(row.proof)) as Verification:null};
}

/** All mutation methods are called inside BEGIN IMMEDIATE. The operation UUID,
 * registration owner and predecessor phase fence every external completion. */
export class UpgradeOperation {
  constructor(readonly id:string,readonly owner:string,readonly operationId:string){}
  static anyRunning(db:DatabaseSync){
    return Boolean(db.prepare("SELECT 1 FROM mcp_plugin_upgrades WHERE status='running' LIMIT 1").get());
  }
  static interrupt(db:DatabaseSync){
    const plugins=new PluginRepository(db);
    const rows=db.prepare("SELECT plugin_id,runtime_owner,operation_id FROM mcp_plugin_upgrades WHERE status='running'").all();
    for(const row of rows){
      const op=new UpgradeOperation(String(row.plugin_id),String(row.runtime_owner),String(row.operation_id));
      plugins.interrupt(op);
      const result=db.prepare(`UPDATE mcp_plugin_upgrades SET status='interrupted',phase='completed',
        error='控制面在升级期间中断，插件已停用；请确认数据兼容性后手动回滚或启用',updated_at=?
        WHERE plugin_id=? AND runtime_owner=? AND operation_id=? AND status='running'`)
        .run(new Date().toISOString(),op.id,op.owner,op.operationId);
      if(result.changes!==1)conflict();
    }
  }
  assertIntent(db:DatabaseSync,id:string,owner:string,state:PluginDesiredState){
    if(id!==this.id||owner!==this.owner)conflict();
    const {phase}=this.ensure(db);
    if(state==='enabled'?(phase!=='starting'&&phase!=='rolling_back'):
      (phase!=='stopping'&&phase!=='rolling_back'&&phase!=='verifying_rollback'))conflict();
  }
  assertSwitch(db:DatabaseSync,id:string,owner:string,from:string,to:string){
    if(id!==this.id||owner!==this.owner)conflict();
    const active=this.ensure(db);
    if(!(active.phase==='switching'&&active.from_version===from&&active.to_version===to||
      active.phase==='rolling_back'&&active.to_version===from&&active.from_version===to))
      throw new Fault(409,'升级操作目标已变更');
    return active;
  }
  static begin(db:DatabaseSync,id:string,owner:string,from:string,to:string,before:ReadinessSummary) {
    const live=new PluginRepository(db).runtime(id);
    if(live.owner!==owner||live.registration.manifest.version!==from||before.version!==from||
       before.runtimeRevision!==live.revision||!before.checks.length||from===to)conflict();
    const op=new UpgradeOperation(id,owner,randomUUID());
    const result=db.prepare(`INSERT INTO mcp_plugin_upgrades(plugin_id,operation_id,runtime_owner,from_version,to_version,status,phase,error,updated_at,proof)
      VALUES(?,?,?,?,?,'running','stopping',NULL,?,?) ON CONFLICT(plugin_id) DO UPDATE SET
      operation_id=excluded.operation_id,runtime_owner=excluded.runtime_owner,from_version=excluded.from_version,
      to_version=excluded.to_version,status='running',phase='stopping',error=NULL,checkpoint=NULL,
      updated_at=excluded.updated_at,proof=excluded.proof WHERE mcp_plugin_upgrades.status<>'running'`)
      .run(id,op.operationId,owner,from,to,new Date().toISOString(),JSON.stringify({before}));
    if(result.changes!==1)conflict();
    return op;
  }
  ensure(db:DatabaseSync){
    const row=db.prepare(`SELECT u.phase,u.checkpoint,u.from_version,u.to_version FROM mcp_plugin_upgrades u
      JOIN mcp_plugins p ON p.id=u.plugin_id AND p.runtime_owner=u.runtime_owner
      WHERE u.plugin_id=? AND u.operation_id=? AND u.runtime_owner=? AND u.status='running'`)
      .get(this.id,this.operationId,this.owner);
    if(!row)return conflict();
    return row;
  }
  transition(db:DatabaseSync,step:ActivePhase|Terminal,patch:Verification={},error?:string) {
    const active=this.ensure(db);
    const previous=active.phase as ActivePhase;
    if(!next[previous]?.includes(step))conflict();
    const terminal=step==='succeeded'||step==='rolled_back'||step==='failed';
    if(step==='succeeded'||step==='rolled_back'){
      // No external completion may re-open traffic on a different generation,
      // even between waitForState and the terminal write transaction.
      const evidence=step==='succeeded'?patch.candidate:patch.rollback;
      const version=step==='succeeded'?active.to_version:active.from_version;
      if(!evidence||evidence.version!==version||!evidence.checks.length||!db.prepare(`SELECT 1 FROM mcp_plugins p
        JOIN mcp_plugin_runtime_observation o ON o.plugin_id=p.id AND o.runtime_owner=p.runtime_owner
          AND o.runtime_revision=p.runtime_revision AND o.phase='ready'
        WHERE p.id=? AND p.runtime_owner=? AND p.runtime_revision=? AND p.desired_state='enabled'
          AND json_extract(p.manifest,'$.version')=?`).get(this.id,this.owner,evidence.runtimeRevision,evidence.version))conflict();
    }
    if(step==='failed')new PluginRepository(db).setDesiredState(this.id,'disabled',undefined,this);
    const result=db.prepare(`UPDATE mcp_plugin_upgrades SET phase=?,status=?,error=COALESCE(?,error),
      proof=json_patch(COALESCE(proof,'{}'),?),updated_at=?
      WHERE plugin_id=? AND operation_id=? AND runtime_owner=? AND status='running' AND phase=?`)
      .run(terminal?'completed':step,terminal?step:'running',error??null,JSON.stringify(patch),
        new Date().toISOString(),this.id,this.operationId,this.owner,previous);
    if(result.changes!==1)conflict();
  }
  saveCheckpoint(db:DatabaseSync,directory:string){
    if(this.ensure(db).phase!=='checkpointing')conflict();
    db.prepare('UPDATE mcp_plugin_upgrades SET checkpoint=? WHERE plugin_id=? AND operation_id=?')
      .run(directory,this.id,this.operationId);
    db.prepare("INSERT INTO mcp_plugin_events(plugin_id,runtime_owner,event,detail) VALUES(?,?,'upgrade_checkpoint',?)")
      .run(this.id,this.owner,this.operationId);
  }
  static setIntent(store:Pick<Store,'pluginAccessWrite'>,id:string,state:PluginDesiredState,operationId:string){
    store.pluginAccessWrite(db=>{
      const repo=new PluginRepository(db),record=repo.runtime(id);
      repo.setDesiredState(id,state,undefined,new UpgradeOperation(id,record.owner,operationId));
    });
  }
  static verifying(store:Pick<Store,'pluginAccessWrite'|'pluginUpgrade'>,id:string,owner:string,revision:number) {
    const op=store.pluginUpgrade(id);
    if(!op||op.status!=='running'||(op.phase!=='starting'&&op.phase!=='rolling_back'))return;
    store.pluginAccessWrite(db=>{
      const active=new UpgradeOperation(id,owner,String(op.operationId)),state=active.ensure(db);
      const runtime=new PluginRepository(db).runtime(id),candidate=state.phase==='starting';
      if(state.phase!==op.phase||runtime.revision!==revision||runtime.registration.desiredState!=='enabled'||
        runtime.registration.manifest.version!==(candidate?state.to_version:state.from_version))conflict();
      active.transition(db,candidate?'verifying':'verifying_rollback');
    });
  }
}
