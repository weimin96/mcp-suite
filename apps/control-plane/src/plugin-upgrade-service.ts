import type {DatabaseSync} from 'node:sqlite';
import {validatePluginManifest,type PluginManifest,type PluginRegistration} from '@mcp-suite/control-contracts/plugin-manifest';
import type {Store} from './db.js';
import {Fault} from './model.js';
import {PluginRepository,nextPluginUpdate} from './plugins.js';
import {assertPluginPrecondition,type PluginPrecondition} from './plugin-preconditions.js';
import {canonical,trustedPluginKeys,verifyReleaseProof} from './plugin-trust.js';
import {digest,unpackPluginArchive} from './plugin-release-package.js';
import type {PluginRuntimeController} from './plugin-runtime.js';
import {buildUpgradePlan,requirePlan} from './plugin-upgrade-plan.js';
import {currentUpgrade,UpgradeOperation} from './plugin-upgrade-operation.js';
import {toolDiff,type ReadinessProof} from './plugin-upgrade-readiness.js';

type Context = {expected?:PluginPrecondition;op?:UpgradeOperation};
type Mode='automatic'|'shadow'|'manual';
const reason=(error:unknown)=>error instanceof Fault?error.message:'插件升级操作失败';

function diffResult(before:ReadinessProof,candidate:ReadinessProof){
  const diff=toolDiff(before,candidate);
  return {before:before.summary,candidate:candidate.summary,toolDiff:diff};
}
function requireCompatibility(diff:ReturnType<typeof toolDiff>){
  if(diff.incompatible.length||diff.removed.length)throw new Fault(409,'工具移除或参数合同不兼容，需审阅后停用并手动切换');
}

/** Release admission and compensation are one service, independent of HTTP.
 * No DB transaction spans a network call, Docker operation or timer. */
export class UpgradeService {
  private readonly shadows=new Set<string>();
  constructor(private readonly store:Store,private readonly controller:PluginRuntimeController){}

  status(id:string){
    return this.store.pluginAccessRead(db=>{
      new PluginRepository(db).get(id);
      return currentUpgrade(db,id);
    });
  }

  private release(db:DatabaseSync,id:string,version:string):PluginManifest {
    const item=db.prepare('SELECT manifest,package,digest,signer,signature,public_key AS publicKey FROM mcp_plugin_releases WHERE plugin_id=? AND version=?').get(id,version);
    if(!item)throw new Fault(404,'插件版本不存在');
    const pkg=Buffer.from(item.package as Uint8Array);
    if(digest(pkg)!==item.digest)throw new Fault(503,'已存储插件包摘要校验失败');
    let manifest:PluginManifest;
    try{manifest=validatePluginManifest(JSON.parse(unpackPluginArchive(pkg).get('package/plugin-manifest.json')!.toString('utf8')));}
    catch{throw new Fault(503,'已存储插件包清单无效');}
    if(manifest.id!==id||manifest.version!==version||canonical(manifest)!==canonical(JSON.parse(item.manifest as string)))
      throw new Fault(503,'插件包清单与已签名版本不一致');
    const keys=trustedPluginKeys();
    if(![...keys].some(k=>digest(Buffer.from(k,'base64'))===item.signer))throw new Fault(403,'插件签名者不再受信任');
    if(typeof item.signature==='string'&&typeof item.publicKey==='string')
      verifyReleaseProof({manifest,digest:String(item.digest),signer:String(item.signer),signature:item.signature,publicKey:item.publicKey},keys);
    else throw new Fault(403,'版本缺少签名证明，请重新导入签名包');
    return manifest;
  }

  private inspect(db:DatabaseSync,observed:PluginRegistration,requested?:string,context:Context={}){
    const id=observed.manifest.id;
    // Snapshot checks and all release decisions are repeated under the write
    // lock. A client-supplied preview is never accepted as authorization.
    assertPluginPrecondition(db,id,context.expected??observed);
    const record=new PluginRepository(db).runtime(id);
    const current=record.registration.manifest;
    const operation=context.op?.ensure(db);
    const busy=!operation&&Boolean(db.prepare("SELECT 1 FROM mcp_plugin_upgrades WHERE plugin_id=? AND status='running'").get(id));
    const version=requested??db.prepare('SELECT previous_version FROM mcp_plugin_release_state WHERE plugin_id=?').get(id)?.previous_version;
    if(typeof version!=='string')throw new Fault(409,'没有可回滚的插件版本');
    if(operation&&!(operation.phase==='switching'&&operation.from_version===current.version&&operation.to_version===version||
      operation.phase==='rolling_back'&&operation.to_version===current.version&&operation.from_version===version))
      throw new Fault(409,'升级操作目标已变更');
    if(canonical(this.release(db,id,current.version))!==canonical(current))throw new Fault(409,'当前版本与签名包不一致，不能安全回滚');
    const target=this.release(db,id,version);
    const externalResources=Boolean(db.prepare("SELECT 1 FROM mcp_plugin_resources WHERE runtime_owner=? AND mode='external' LIMIT 1").get(record.owner));
    const decision=buildUpgradePlan({
      registration:{...record.registration,observedState:observed.observedState},target,busy,verified:this.controller.hasReadiness(record),
      stopped:record.registration.desiredState==='disabled'&&!record.containerDaemon&&['stopped','not_managed'].includes(observed.observedState),
      checkpointConfigured:this.controller.upgradeCheckpointConfigured,externalResources,checkpoint:Boolean(operation?.checkpoint),
    });
    return {record,current,target,...decision};
  }

  preview(id:string,version:string){
    const view=this.controller.get(id);
    return this.store.pluginAccessRead(db=>this.inspect(db,view,version).plan);
  }

  private preflight(id:string,version:string,expected:PluginPrecondition,mode:Mode){
    const view=this.controller.get(id);
    return this.store.pluginAccessRead(db=>{
      const decision=this.inspect(db,view,version,{expected});
      requirePlan(decision.plan,mode);
      return decision;
    });
  }

  async shadow(id:string,version:string,expected:PluginPrecondition,inspect?:(before:ReadinessProof,candidate:ReadinessProof)=>void){
    // Only authenticated, signed, same-origin remote registrations. Never
    // start a second process over a live data volume or send business calls.
    const {target}=this.preflight(id,version,expected,'shadow');
    const before=this.controller.readiness(id);
    if(this.shadows.size>=4||this.shadows.has(id))throw new Fault(429,'插件影子验证正在运行或并发已满');
    this.shadows.add(id);
    try {
      const candidate=await this.controller.shadow(id,target);
      this.preflight(id,version,expected,'shadow');
      const proof=diffResult(before,candidate);
      // Diagnostics cannot mutate the live proof used by admission/routing.
      if(inspect)inspect(structuredClone(before),structuredClone(candidate));
      return {...expected,version,proof,compatible:!proof.toolDiff.incompatible.length&&!proof.toolDiff.removed.length};
    } finally {this.shadows.delete(id);}
  }

  activate(id:string,version:string|undefined,expected:PluginPrecondition){
    return this.switch(id,version,{expected});
  }

  private switch(id:string,requested:string|undefined,context:Context){
    const observed=this.controller.get(id);
    return this.store.pluginAccessWrite(db=>{
      const {target,plan,record,current,rename}=this.inspect(db,observed,requested,context);
      requirePlan(plan,'manual');
      const version=target.version;
      if(current.version===version)return {id,version,desiredState:'disabled'};
      this.controller.config.migrateKeys(db,id,record.owner,rename);
      const now=nextPluginUpdate(record.registration.updatedAt);
      const changed=db.prepare(`UPDATE mcp_plugins SET manifest=?,runtime_revision=runtime_revision+1,updated_at=?
        WHERE id=? AND runtime_owner=? AND runtime_revision=? AND desired_state='disabled' AND container_daemon IS NULL`)
        .run(JSON.stringify(target),now,id,record.owner,record.revision);
      if(changed.changes!==1)throw new Fault(409,'插件状态已变更');
      db.prepare(`INSERT INTO mcp_plugin_release_state(plugin_id,current_version,previous_version,updated_at) VALUES(?,?,?,?)
        ON CONFLICT(plugin_id) DO UPDATE SET current_version=excluded.current_version,
        previous_version=excluded.previous_version,updated_at=excluded.updated_at`).run(id,version,current.version,now);
      return {id,version,desiredState:'disabled'};
    });
  }

  async upgrade(id:string,version:string,expected:PluginPrecondition){
    const view=this.controller.get(id);
    // Test the announced decision before consulting ephemeral evidence so
    // a stale form or incompatible target is rejected without any side effect.
    this.preflight(id,version,expected,'automatic');
    const before=this.controller.readiness(id);
    const {op,from,shouldCheckpoint}=this.store.pluginAccessWrite(db=>{
      const decision=this.inspect(db,view,version,{expected});
      requirePlan(decision.plan,'automatic');
      const from=decision.current.version;
      const op=UpgradeOperation.begin(db,id,decision.record.owner,from,version,before.summary);
      return {op,from,shouldCheckpoint:decision.shouldCheckpoint};
    });

    const stop=async()=>{
      this.controller.setDesiredState(id,'disabled',op.operationId);
      await this.controller.waitForState(id,'stopped');
    };
    const start=async()=>{
      this.controller.setDesiredState(id,'enabled',op.operationId);
      await this.controller.waitForState(id,'ready');
      return this.controller.readiness(id);
    };
    let candidate:ReadinessProof|undefined;
    try{
      await stop();
      this.store.pluginAccessWrite(db=>op.transition(db,'checkpointing'));
      const checkpoint=shouldCheckpoint?await this.controller.checkpointUpgrade(id,op.operationId):null;
      this.store.pluginAccessWrite(db=>{
        if(checkpoint?.directory&&checkpoint.volumes>0)op.saveCheckpoint(db,checkpoint.directory);
        op.transition(db,'switching');
      });
      this.switch(id,version,{op});
      this.store.pluginAccessWrite(db=>op.transition(db,'starting'));
      candidate=await start();
      const proof=diffResult(before,candidate);
      requireCompatibility(proof.toolDiff);
      this.store.pluginAccessWrite(db=>op.transition(db,'succeeded',proof));
      return {statusCode:200,result:this.status(id)};
    }catch(error){
      const failure=reason(error);
      try{
        const proof=candidate?diffResult(before,candidate):{};
        this.store.pluginAccessWrite(db=>op.transition(db,'rolling_back',proof,failure));
        await stop();
        if(this.store.getPlugin(id).manifest.version!==from)this.switch(id,from,{op});
        const rollback=await start();
        requireCompatibility(toolDiff(before,rollback));
        this.store.pluginAccessWrite(db=>op.transition(db,'rolled_back',{rollback:rollback.summary}));
      }catch(rollbackError){
        // Atomically terminate intent and the operation. On storage failure
        // the running fence stays closed until startup interruption recovery.
        this.store.pluginAccessWrite(db=>op.transition(db,'failed',{},failure+'；回滚失败：'+reason(rollbackError)));
        this.controller.reconcileIntent(id);
      }
      return {statusCode:503,result:this.status(id)};
    }
  }
}
