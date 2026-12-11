import {GeometryUnavailableError} from './geometry-capability.js';
import {parentPort,workerData} from 'node:worker_threads';
import {resolve} from 'node:path';
import {ConflictError,ModraService} from './service.js';
import {ProjectRepository} from './repository.js';
import {executeCommand,isSpaceId,type WorkerReply,type WorkerRequest} from './worker-commands.js';

if(!parentPort)throw new Error('Modra service worker requires a parent port');
const port=parentPort;
const send=(reply:WorkerReply)=>port.postMessage(reply);
const projectRoot=(workerData as {projectRoot?:string}).projectRoot??
  resolve(process.cwd(),'../../data/projects');
const services=new Map<string,ModraService>();
const serviceForSpace=(spaceId:string)=>{
  if(!isSpaceId(spaceId))throw new Error('无效的 API Key 资源空间');
  let service=services.get(spaceId);
  if(!service){
    const root=spaceId==='default'?projectRoot:resolve(projectRoot,'..','spaces',spaceId,'projects');
    service=new ModraService(new ProjectRepository(root),(stream,change)=>{
      send({kind:'change',spaceId,stream,change});
    });
    services.set(spaceId,service);
  }
  return service;
};

port.on('message',(request:WorkerRequest)=>{
  try{
    const result=executeCommand(serviceForSpace(request.spaceId),request);
    send({kind:'reply',id:request.id,ok:true,result});
  }catch(error){
    send({kind:'reply',id:request.id,ok:false,error:{
      message:error instanceof Error?error.message:String(error),
      ...(error instanceof GeometryUnavailableError?{code:error.code}:{}),
      ...(error instanceof ConflictError?{actualRevision:error.actualRevision}:{})
    }});
  }
});
