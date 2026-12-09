import {EventEmitter} from 'node:events';
import {Worker} from 'node:worker_threads';
import type {ModraService} from './service.js';
import {ConflictError} from './service.js';
import {currentSpaceId,scopedEventName} from './request-context.js';

const methodNames=[
  'list','get','create','mesh','quality','versions','getVersion','legacyVersion','primaryStatus',
  'activatePrimaryV2','rollbackPrimaryV1','nurbsPoint','brep',
  'brepShell','brepShellTopology','brepShellMesh','brepShellMeshSummary','exportBrepShell',
  'preview','commit','restore','travel','export','describeVersionExport','exportVersion','compareVersions','inspect','objectMesh',
  'dependencies','featureGraph','featureRebuildPlan','modelDocument','sceneHierarchy',
  'migrateRevisionV2','readMigrationV2','rollbackMigrationV2',
  'nativeCreate','nativeRead','nativeHistory','nativeCommit','nativeRestore','nativeTravel',
  'nativeDrop','nativeMesh','nativeExport','nativeSceneHierarchy','nativeFeatureGraph','nativeObjects',
  'nativeRenderPlan','nativeGeometryImpact',
  'nativeBrepShell','nativeBrepShellMeshSummary','nativeExportBrepShell',
  'previewMesh','cancelPreview'
] as const satisfies readonly (keyof ModraService)[];
type Method=typeof methodNames[number];
type AsyncMethods={
  [K in Method]:ModraService[K] extends (...args:infer A)=>infer R?
    (...args:A)=>Promise<Awaited<R>>:never
};
export type RemoteModraService=AsyncMethods&{
  deleteProject:(id:string)=>Promise<void>;
  readonly changes:EventEmitter;
  close:()=>Promise<void>;
};

type Pending={
  resolve:(value:unknown)=>void;
  reject:(error:Error)=>void;
  workerIndex:number;
  spaceId:string;
  method:string;
  projectId?:string;
};
type WorkerError={name:string;message:string;actualRevision?:number};
type WorkerMessage={id?:number;ok?:boolean;result?:unknown;error?:WorkerError;
  kind?:string;event?:string;value?:unknown;spaceId?:string};
type WorkerSlot={worker:Worker|null;load:number};

/** A project is pinned to one worker so its preview/cache state and JSON
 * single-writer invariant stay local. Different projects can run in parallel.
 * A failed worker rejects its own in-flight calls; writes are never replayed.
 */
export function createRemoteService(options:{projectRoot?:string;workerCount?:number;maxQueue?:number}={}):RemoteModraService{
  const workerCount=options.workerCount??1;
  const maxQueue=options.maxQueue??64;
  if(!Number.isInteger(workerCount)||workerCount<1||workerCount>16)
    throw new Error('MODRA_WORKERS 必须是 1–16 之间的整数');
  if(!Number.isInteger(maxQueue)||maxQueue<1)
    throw new Error('几何任务队列上限必须是正整数');

  const changes=new EventEmitter();
  const slots:WorkerSlot[]=Array.from({length:workerCount},()=>({worker:null,load:0}));
  const pending=new Map<number,Pending>();
  const projectWorkers=new Map<string,number>();
  let sequence=0;
  let nextWorker=0;
  let closed=false;

  const affinityKey=(spaceId:string,projectId:string)=>spaceId+'\0'+projectId;
  const failWorker=(index:number,reason:Error)=>{
    const slot=slots[index];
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
    if(closed)throw new Error('Modra 计算服务已关闭');
    const dev=import.meta.url.endsWith('.ts');
    const instance=new Worker(new URL(dev?'./service-worker.ts':'./service-worker.js',import.meta.url),{
      execArgv:dev?['--import','tsx']:[],workerData:options
    });
    slot.worker=instance;
    instance.on('message',(msg:WorkerMessage)=>{
      if(msg.kind==='change'){
        if(msg.event)changes.emit(scopedEventName(msg.spaceId??'default',msg.event),msg.value);
        return;
      }
      if(typeof msg.id!=='number')return;
      const waiting=pending.get(msg.id);
      if(!waiting)return;
      pending.delete(msg.id);
      slot.load=Math.max(0,slot.load-1);
      if(msg.ok){
        if(waiting.method==='create'&&msg.result&&typeof msg.result==='object'&&
          'id' in msg.result&&typeof msg.result.id==='string')
          projectWorkers.set(affinityKey(waiting.spaceId,msg.result.id),index);
        if(waiting.method==='repo.delete'&&waiting.projectId)
          projectWorkers.delete(affinityKey(waiting.spaceId,waiting.projectId));
        waiting.resolve(msg.result);
      }else if(msg.error?.name==='ConflictError'||msg.error?.actualRevision!==undefined)
        waiting.reject(new ConflictError(msg.error.actualRevision??0));
      else waiting.reject(new Error(msg.error?.message??'几何计算服务执行失败'));
    });
    instance.on('error',error=>{
      if(slot.worker!==instance)return;
      slot.worker=null;
      failWorker(index,new Error('Modra 几何计算进程异常：'+error.message));
    });
    instance.on('exit',code=>{
      if(slot.worker!==instance)return;
      slot.worker=null;
      failWorker(index,new Error('Modra 几何计算进程已退出（'+code+'），请重试请求'));
    });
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

  const request=(method:string,args:unknown[]):Promise<unknown>=>{
    if(pending.size>=maxQueue)return Promise.reject(new Error(`几何任务队列已满（${maxQueue}），请稍后重试`));
    const spaceId=currentSpaceId();
    const first=args[0];
    const projectId=method!=='create'&&method!=='list'&&typeof first==='string'&&
      /^[0-9a-f-]{36}$/.test(first)?first:undefined;
    const key=projectId?affinityKey(spaceId,projectId):undefined;
    const workerIndex=key&&projectWorkers.has(key)?projectWorkers.get(key)!:leastLoadedWorker();
    if(key)projectWorkers.set(key,workerIndex);

    return new Promise((resolve,reject)=>{
      let id:number|undefined;
      try{
        const instance=start(workerIndex);
        id=++sequence;
        pending.set(id,{resolve,reject,workerIndex,spaceId,method,projectId});
        slots[workerIndex].load++;
        instance.postMessage({id,method,args,spaceId});
      }catch(error){
        if(id!==undefined)pending.delete(id);
        slots[workerIndex].load=Math.max(0,slots[workerIndex].load-1);
        reject(error);
      }
    });
  };

  const methods=Object.fromEntries(methodNames.map(name=>[
    name,(...args:unknown[])=>request(name,args)
  ]));
  return {...methods,changes,
    deleteProject:(id:string)=>request('repo.delete',[id]) as Promise<void>,
    close:async()=>{
      closed=true;
      const workers=slots.map(slot=>slot.worker).filter((worker):worker is Worker=>worker!==null);
      for(const slot of slots)slot.worker=null;
      await Promise.all(workers.map(worker=>worker.terminate()));
      const reason=new Error('Modra 计算服务已关闭');
      for(const {reject} of pending.values())reject(reason);
      pending.clear();
      for(const slot of slots)slot.load=0;
    }
  } as RemoteModraService;
}
