import {randomUUID} from 'node:crypto';
import {Fault} from './model.js';
type Rpc=Record<string,unknown>;
export type TaskBinding={pluginId:string;identity:string;upstreamId:string;expiresAt:number;task:Rpc};
export const MAX_TASKS=64;
const states=new Set(['working','input_required','completed','failed','cancelled']);
export function publicTask(value:unknown,id:string,expected?:string){
  const task=value as Rpc|undefined;
  if(!task||typeof task!=='object'||Array.isArray(task)||typeof task.taskId!=='string'||!task.taskId.length||task.taskId.length>256||expected!==undefined&&task.taskId!==expected||
    typeof task.status!=='string'||!states.has(task.status)||typeof task.createdAt!=='string'||!Number.isFinite(Date.parse(task.createdAt))||typeof task.lastUpdatedAt!=='string'||!Number.isFinite(Date.parse(task.lastUpdatedAt))||
    !(task.ttl===null||typeof task.ttl==='number'&&Number.isSafeInteger(task.ttl)&&task.ttl>=0)||
    task.pollInterval!==undefined&&!(typeof task.pollInterval==='number'&&Number.isSafeInteger(task.pollInterval)&&task.pollInterval>=0))throw new Fault(502,'上游任务响应无效');
  return {taskId:id,status:task.status,ttl:task.ttl,createdAt:task.createdAt,lastUpdatedAt:task.lastUpdatedAt,...(task.pollInterval!==undefined&&{pollInterval:task.pollInterval}),...(typeof task.statusMessage==='string'&&{statusMessage:task.statusMessage.slice(0,1024)})};
}
export function pruneTasks(tasks:Map<string,TaskBinding>,now=Date.now()){
  for(const [id,binding] of tasks)if(binding.expiresAt<=now)tasks.delete(id);
}
export function bindTask(tasks:Map<string,TaskBinding>,pluginId:string,identity:string,value:unknown,deadline:number,ttl:number){
  pruneTasks(tasks);
  if(tasks.size>=MAX_TASKS)throw new Fault(429,'当前会话任务数量已达上限');
  const id=randomUUID(),task=publicTask(value,id),upstreamId=(value as Rpc).taskId as string;
  if([...tasks.values()].some(t=>t.pluginId===pluginId&&t.identity===identity&&t.upstreamId===upstreamId))throw new Fault(502,'上游任务 ID 重复');
  const expiresAt=Math.min(deadline,Date.now()+ttl,typeof task.ttl==='number'?Date.parse(String(task.createdAt))+task.ttl:Infinity);
  if(expiresAt<=Date.now())throw new Fault(502,'上游任务已过期');
  const bounded={...task,ttl:Math.max(0,expiresAt-Date.parse(String(task.createdAt)))};
  tasks.set(id,{pluginId,identity,upstreamId,expiresAt,task:bounded});
  return bounded;
}
