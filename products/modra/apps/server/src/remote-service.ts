import {GeometryUnavailableError} from './geometry-capability.js';
import {ExactCadError} from './exact-cad.js';
import {IfcImportError} from './ifc-import.js';
import {createHash,randomUUID} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {Worker} from 'node:worker_threads';
import {ConflictError} from './service.js';
import {
  isProjectId,isSpaceId,projectCommands,
  type Command,type ProjectOperations,type ScopedModraService,type WorkerReply,type WorkerRequest
} from './worker-commands.js';

type Pending={
  resolve:(value:unknown)=>void;
  reject:(error:Error)=>void;
  workerIndex:number;
};
type WorkerSlot={worker:Worker|null;load:number};

export type ModraWorkerPool=ReturnType<typeof createRemoteService>;

export function createRemoteService(options:{projectRoot?:string;workerCount?:number;maxQueue?:number}={}){
  const workerCount=options.workerCount??1;
  const maxQueue=options.maxQueue??64;
  if(!Number.isInteger(workerCount)||workerCount<1||workerCount>16)
    throw new Error('MODRA_WORKERS 必须是 1–16 之间的整数');
  if(!Number.isInteger(maxQueue)||maxQueue<1)
    throw new Error('几何任务队列上限必须是正整数');

  const changes=new EventEmitter();
  // There can be several SSE clients for the same project and stream.
  changes.setMaxListeners(0);
  const slots:WorkerSlot[]=Array.from({length:workerCount},()=>({worker:null,load:0}));
  const pending=new Map<number,Pending>();
  let sequence=0;
  let nextWorker=0;
  let closing:Promise<void>|undefined;

  const eventName=(spaceId:string,projectId:string,stream:string)=>JSON.stringify([spaceId,projectId,stream]);
  const failWorker=(index:number,instance:Worker,reason:Error)=>{
    const slot=slots[index];
    if(slot.worker!==instance)return;
    slot.worker=null;
    for(const [id,waiting] of pending){
      if(waiting.workerIndex!==index)continue;
      pending.delete(id);
      waiting.reject(reason);
    }
    slot.load=0;
  };
  const start=(index:number)=>{
    const slot=slots[index];
    if(slot.worker)return slot.worker;
    const dev=import.meta.url.endsWith('.ts');
    const instance=new Worker(new URL(dev?'./service-worker.ts':'./service-worker.js',import.meta.url),{
      execArgv:dev?['--import','tsx']:[],workerData:{projectRoot:options.projectRoot}
    });
    slot.worker=instance;
    instance.on('message',(msg:WorkerReply)=>{
      if(slot.worker!==instance)return;
      if(msg.kind==='change'){
        changes.emit(eventName(msg.spaceId,msg.change.projectId,msg.stream),msg.change);
        return;
      }
      const waiting=pending.get(msg.id);
      if(!waiting||waiting.workerIndex!==index)return;
      pending.delete(msg.id);
      slot.load--;
      if(msg.ok)waiting.resolve(msg.result);
      else if(msg.error.actualRevision!==undefined)waiting.reject(new ConflictError(msg.error.actualRevision));
      else if(msg.error.type==='geometry_unavailable'||msg.error.code==='geometry_unavailable')
        waiting.reject(new GeometryUnavailableError(msg.error.message));
      else if(msg.error.type==='exact_cad'&&msg.error.code!==undefined)
        waiting.reject(new ExactCadError(msg.error.code,msg.error.message,msg.error.status??400,
          msg.error.details as Readonly<Record<string,unknown>>|undefined));
      else if(msg.error.type==='ifc'&&msg.error.code!==undefined&&msg.error.status!==undefined)
        waiting.reject(new IfcImportError(msg.error.code,msg.error.message,msg.error.status,msg.error.details));
      else waiting.reject(new Error(msg.error.message));
    });
    instance.on('error',error=>failWorker(index,instance,new Error('Modra 几何计算进程异常：'+error.message)));
    instance.on('exit',code=>failWorker(index,instance,new Error('Modra 几何计算进程已退出（'+code+'），请重试请求')));
    return instance;
  };

  const leastLoadedWorker=()=>{
    let selected=nextWorker;
    for(let offset=1;offset<slots.length;offset++){
      const candidate=(nextWorker+offset)%slots.length;
      if(slots[candidate].load<slots[selected].load)selected=candidate;
    }
    nextWorker=(selected+1)%slots.length;
    return selected;
  };

  const request=(command:Command):Promise<unknown>=>{
    if(closing)return Promise.reject(new Error('Modra 计算服务已关闭'));
    if(pending.size>=maxQueue)return Promise.reject(new Error(`几何任务队列已满（${maxQueue}），请稍后重试`));
    if(command.scope==='project'&&!isProjectId(command.projectId))
      return Promise.reject(new Error('无效的项目 ID'));
    // Allocate the ID before creation. Every operation for an existing or
    // not-yet-published project then reaches the same writer for this pool.
    const workerIndex=command.scope==='space'?leastLoadedWorker():
      createHash('sha256').update(command.spaceId).update('\0').update(command.projectId)
        .digest().readUInt32BE(0)%slots.length;

    return new Promise((resolve,reject)=>{
      const instance=start(workerIndex);
      const id=++sequence;
      pending.set(id,{resolve,reject,workerIndex});
      slots[workerIndex].load++;
      try{instance.postMessage({...command,id} satisfies WorkerRequest);}
      catch(error){
        pending.delete(id);
        slots[workerIndex].load--;
        reject(error);
      }
    });
  };

  const forSpace=(spaceId:string):ScopedModraService=>{
    if(!isSpaceId(spaceId))throw new Error('无效的 API Key 资源空间');
    const methods=Object.fromEntries(projectCommands.filter(name=>name!=='createProject').map(name=>[
      name,(projectId:string,...args:unknown[])=>request({scope:'project',name,spaceId,projectId,args} as Command)
    ])) as ProjectOperations;
    return {
      ...methods,spaceId,
      create:name=>request({scope:'project',name:'createProject',projectId:randomUUID(),spaceId,args:[name]}) as
        ReturnType<ScopedModraService['create']>,
      list:()=>request({scope:'space',name:'list',spaceId}) as ReturnType<ScopedModraService['list']>,
      subscribe(projectId,stream,listener){
        const name=eventName(spaceId,projectId,stream);
        changes.on(name,listener);
        return ()=>{changes.off(name,listener);};
      }
    };
  };
  const close=()=>{
    closing??=(async()=>{
      const workers=slots.flatMap(slot=>slot.worker?[slot.worker]:[]);
      for(const slot of slots){slot.worker=null;slot.load=0;}
      const error=new Error('Modra 计算服务已关闭');
      for(const {reject} of pending.values())reject(error);
      pending.clear();
      changes.removeAllListeners();
      await Promise.all(workers.map(worker=>worker.terminate()));
    })();
    return closing;
  };

  return {forSpace,close};
}
