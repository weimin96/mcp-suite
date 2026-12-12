import {randomUUID} from 'node:crypto';
import type {DatabaseSync,SQLOutputValue} from 'node:sqlite';
import {Fault} from './model.js';
import {fields,granted,pluginId,revision,uuid,type Actor,type Binding} from './workspace-policy.js';
import {artifactType,lookup,outputs,runFiles,saveArtifact,visibleArtifact,type Artifact,type ArtifactType} from './workspace-artifacts.js';

type Step=Binding&{type:ArtifactType;stepId:string};
type State='pending'|'approved'|'running'|'uncertain'|'completed'|'cancelled';
type Event='created'|'approved'|'dispatched'|'uncertain'|'verified'|'reconciled'|'cancelled';
type Run={spaceId:string;runId:string;creator:string;input:Artifact;plan:Step[];results:Artifact[];revision:number;
  step:number;state:State;approver:string|null;approvalRevision:number|null;inputRead:boolean;updatedAt:number};
const UNKNOWN_AFTER_MS=90_000; // longer than the hard 60 second network budget
function fromRow(db:DatabaseSync,row:Record<string,SQLOutputValue>,files?:Pick<Run,'input'|'results'>):Run{
  const spaceId=String(row.space_id),runId=String(row.run_id);
  return {spaceId,runId,creator:String(row.creator),input:files?.input??lookup(db,spaceId,String(row.input_id),Number(row.input_revision)),
    plan:JSON.parse(String(row.plan)) as Step[],results:files?.results??outputs(db,spaceId,runId),revision:Number(row.revision),step:Number(row.step),
    state:row.state as State,inputRead:row.input_read===1,approver:row.approver as string|null,approvalRevision:row.approval_revision as number|null,updatedAt:Number(row.updated_at)};
}
function load(db:DatabaseSync,spaceId:string,id:string){
  const row=db.prepare('SELECT * FROM mcp_workspace_runs WHERE space_id=? AND run_id=?').get(spaceId,id);
  if(!row)throw new Fault(404,'未找到工作流');
  return fromRow(db,row);
}
function allowed(run:Run,who:Actor){
  if(who.spaceId!==run.spaceId||who.grants.get(run.input.ref.producer)?.owner!==run.input.owner)return false;
  return run.plan.every(step=>who.grants.get(step.pluginId)?.owner===step.owner);
}
function access(db:DatabaseSync,who:Actor,id:string){
  const run=load(db,who.spaceId,id);
  if(!allowed(run,who))throw new Fault(403,'工作流所需插件未授权或已替换');
  return run;
}
function summary(run:Run){
  const {runId,spaceId,state,revision,step,plan,updatedAt}=run;
  return {schemaVersion:1,runId,spaceId,state,revision,step,updatedAt:new Date(updatedAt).toISOString(),
    input:run.input.ref,steps:plan.map(({pluginId,version,type,stepId})=>({pluginId,version,type,stepId})),
    results:run.results.map(visibleArtifact),delivery:state==='completed'?run.results.at(-1)?.ref:null,
    inputRead:run.inputRead,canReconcile:state==='uncertain'||state==='running'&&updatedAt+UNKNOWN_AFTER_MS<=Date.now()};
}
export function viewRun(db:DatabaseSync,who:Actor,id:string){
  const run=access(db,who,id);
  const history=db.prepare('SELECT revision,step,action,actor,occurred_at AS at FROM mcp_workspace_events WHERE space_id=? AND run_id=? ORDER BY revision DESC LIMIT 100').all(who.spaceId,id);
  return {...summary(run),needsApproval:needsApproval(db,run,who.projectRevision),history:history.reverse()};
}
export function recentRuns(db:DatabaseSync,spaceId:string,who?:Actor,offset=0){
  const rows=db.prepare('SELECT * FROM mcp_workspace_runs WHERE space_id=? ORDER BY updated_at DESC,run_id LIMIT 25 OFFSET ?').all(spaceId,offset);
  if(!rows.length)return [];
  const files=runFiles(db,spaceId,rows),approvals=approvalGrants(db,spaceId);
  const projectRevision=who?.projectRevision??Number(db.prepare('SELECT revision FROM mcp_workspace_projects WHERE space_id=?').get(spaceId)?.revision);
  return rows.map(row=>fromRow(db,row,files(row))).filter(run=>!who||allowed(run,who)).map(run=>({...summary(run),needsApproval:needsApproval(db,run,projectRevision,approvals)}));
}
function record(db:DatabaseSync,run:Run,action:Event,actor:string,step=run.step){
  db.prepare('INSERT INTO mcp_workspace_events(space_id,run_id,revision,step,action,actor,occurred_at) VALUES(?,?,?,?,?,?,?)')
    .run(run.spaceId,run.runId,run.revision,step,action,actor,run.updatedAt);
}
function change(db:DatabaseSync,run:Run,state:State,action:Event,actor:string,next=run.step,approval?:{id:string;revision:number}){
  const clear=state==='pending'||state==='cancelled';
  const row=db.prepare('UPDATE mcp_workspace_runs SET state=?,step=?,revision=revision+1,updated_at=?,approver=?,approval_revision=?,input_read=? WHERE space_id=? AND run_id=? AND revision=? RETURNING *')
    .get(state,next,Date.now(),clear?null:approval?.id??run.approver,clear?null:approval?.revision??run.approvalRevision,state==='pending'?0:Number(run.inputRead),run.spaceId,run.runId,run.revision);
  if(!row)throw new Fault(409,'工作流已更新');
  const updated=fromRow(db,row);
  record(db,updated,action,actor,run.step);
  return updated;
}
function current(run:Run,expected:number){
  if(run.revision!==expected)throw new Fault(409,'工作流版本已更新');
}
export function createRun(db:DatabaseSync,who:Actor,id:string,payload:unknown){
  const body=fields(payload,['input','steps']),source=fields(body.input,['artifactId','revision']);
  const input=lookup(db,who.spaceId,uuid(source.artifactId),revision(source.revision));
  granted(who,input.ref.producer,input.owner);
  if(!Array.isArray(body.steps)||body.steps.length<1||body.steps.length>6)throw new Fault(400,'工作流必须包含 1–6 步');
  const plan=body.steps.map(value=>{
    const step=fields(value,['pluginId','type']);
    return {...granted(who,pluginId(step.pluginId)),type:artifactType(step.type),stepId:randomUUID()};
  });
  const existing=db.prepare('SELECT * FROM mcp_workspace_runs WHERE space_id=? AND run_id=?').get(who.spaceId,id);
  if(existing){
    const run=fromRow(db,existing);
    if(run.creator!==who.memberId||!allowed(run,who)||run.input.ref.artifactId!==input.ref.artifactId||
      run.input.ref.revision!==input.ref.revision||run.plan.length!==plan.length||
      !run.plan.every((p,i)=>p.pluginId===plan[i].pluginId&&p.type===plan[i].type))throw new Fault(409,'工作流标识已用于其他输入或计划');
    return summary(run);
  }
  const row=db.prepare("INSERT INTO mcp_workspace_runs(space_id,run_id,creator,input_id,input_revision,plan,step,state,revision,updated_at) VALUES(?,?,?,?,?,?,0,'pending',1,?) RETURNING *")
    .get(who.spaceId,id,who.memberId,input.ref.artifactId,input.ref.revision,JSON.stringify(plan),Date.now());
  const run=fromRow(db,row!);
  record(db,run,'created',who.memberId);
  return summary(run);
}

// An ordinary task Key can never approve its own run. Admin decisions are
// authenticated separately and do not confer permission to run any tool.
export function approve(db:DatabaseSync,spaceId:string,id:string,expected:number,who?:Actor){
  const run=who?access(db,who,id):load(db,spaceId,id);
  current(run,expected);
  if(who&&(who.role!=='approver'||who.memberId===run.creator))throw new Fault(403,'须由独立审批人操作');
  const projectRevision=Number(db.prepare('SELECT revision FROM mcp_workspace_projects WHERE space_id=?').get(spaceId)?.revision);
  if((run.state!=='pending'&&run.state!=='approved')||!needsApproval(db,run,projectRevision))throw new Fault(409,'当前步骤不等待审批');
  const actor=who?.memberId??'admin';
  return summary(change(db,run,'approved','approved',actor,run.step,{id:actor,revision:projectRevision}));
}
function approvalGrants(db:DatabaseSync,spaceId:string,member?:string){
  const query="SELECT m.member_id,g.plugin_id FROM mcp_workspace_members m JOIN mcp_plugin_keys k ON k.id=m.key_id AND k.revoked_at IS NULL JOIN mcp_plugin_key_grants g ON g.key_id=k.id WHERE m.space_id=? AND m.role='approver'";
  const rows=member?db.prepare(query+' AND m.member_id=?').all(spaceId,member):db.prepare(query).all(spaceId);
  const approvals=new Map<string,Set<string>>();
  for(const row of rows){
    const id=String(row.member_id),grants=approvals.get(id)??new Set<string>();
    grants.add(String(row.plugin_id));approvals.set(id,grants);
  }
  return approvals;
}
function needsApproval(db:DatabaseSync,run:Run,projectRevision:number,approvals?:Map<string,Set<string>>){
  if(run.state!=='approved'&&run.state!=='running')return run.state==='pending';
  if(run.approvalRevision!==projectRevision||!run.approver)return true;
  if(run.approver==='admin')return false;
  const grants=(approvals??approvalGrants(db,run.spaceId,run.approver)).get(run.approver);
  return !grants||!grants.has(run.input.ref.producer)||run.plan.some(step=>!grants.has(step.pluginId));
}
export function cancel(db:DatabaseSync,who:Actor,id:string,expected:number){
  const run=access(db,who,id);
  current(run,expected);
  if(run.creator!==who.memberId)throw new Fault(403,'仅创建人可结束自己的计划');
  if(run.state==='completed'||run.state==='cancelled'||run.state==='running'&&!summary(run).canReconcile)throw new Fault(409,'不可取消正在执行或已结束的步骤');
  return summary(change(db,run,'cancelled','cancelled',who.memberId));
}

export function inspectStep(db:DatabaseSync,who:Actor,id:string,expected:number,mode:'advance'|'reconcile'|'running'){
  const run=access(db,who,id);
  current(run,expected);
  if(run.creator!==who.memberId||who.role!=='editor')throw new Fault(403,'仅创建人可继续执行');
  if(mode==='advance'&&run.state!=='approved'||mode==='reconcile'&&!summary(run).canReconcile||mode==='running'&&run.state!=='running')
    throw new Fault(409,'当前步骤不可执行或重放');
  if(mode!=='reconcile'&&needsApproval(db,run,who.projectRevision))throw new Fault(409,'项目权限已变更，需要再次审批');
  if(mode==='reconcile'&&!run.inputRead)throw new Fault(409,'缺少输入交付记录，不可接纳结果；请核实后结束该计划');
  const step=run.plan[run.step];
  if(granted(who,step.pluginId,step.owner).version!==step.version)throw new Fault(409,'插件版本变更，请重新制定计划');
  const input=run.step===0?run.input:run.results[run.step-1];
  if(!input||run.results.length!==run.step)throw new Fault(409,'工作流中间制品不完整');
  return {run,step,input};
}
export function dispatch(db:DatabaseSync,who:Actor,id:string,expected:number){
  const {run}=inspectStep(db,who,id,expected,'advance');
  return change(db,run,'running','dispatched',who.memberId).revision;
}
export function confirmInput(db:DatabaseSync,who:Actor,id:string,expected:number){
  inspectStep(db,who,id,expected,'running');
  const changed=db.prepare("UPDATE mcp_workspace_runs SET input_read=1 WHERE space_id=? AND run_id=? AND revision=? AND state='running' AND input_read=0").run(who.spaceId,id,expected);
  if(changed.changes!==1)throw new Fault(409,'输入已消费或状态已变更');
}
export function uncertain(db:DatabaseSync,spaceId:string,id:string,expected:number){
  const run=load(db,spaceId,id);
  if(run.state==='running'&&run.revision===expected)change(db,run,'uncertain','uncertain','system');
}
export function complete(db:DatabaseSync,who:Actor,id:string,expected:number,reconcile:boolean,
                         file:string,proof:Pick<Artifact['ref'],'type'|'size'|'digest'>){
  const {run,step}=inspectStep(db,who,id,expected,reconcile?'reconcile':'running');
  if(!run.inputRead)throw new Fault(409,'尚未完成输入交付');
  if(step.type!==proof.type)throw new Fault(502,'工作流输出类型不匹配');
  saveArtifact(db,who,step,randomUUID(),0,file,proof,{runId:id,step:run.step});
  const done=run.step===run.plan.length-1;
  return summary(change(db,run,done?'completed':'pending',reconcile?'reconciled':'verified',who.memberId,done?run.step:run.step+1));
}
