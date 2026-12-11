import {ExactCadError} from './exact-cad.js';
import {GeometryUnavailableError} from './geometry-capability.js';
import {IfcEditError} from './ifc-editor.js';
import {IfcImportError} from './ifc-import.js';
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

// Preserve the original single-command worker contract when a parser yields.
// At most one external parser runs per worker; the pool already bounds queued work.
let tail=Promise.resolve();
port.on('message',(request:WorkerRequest)=>{
  tail=tail.then(async()=>{
  try{
    const result=await executeCommand(serviceForSpace(request.spaceId),request);
    send({kind:'reply',id:request.id,ok:true,result});
  }catch(error){
    send({kind:'reply',id:request.id,ok:false,error:{
      message:error instanceof Error?error.message:String(error),
      ...(error instanceof GeometryUnavailableError?{code:error.code,type:'geometry_unavailable' as const}:{}),
      ...(error instanceof ExactCadError?{code:error.code,status:error.status,details:error.details,
        type:'exact_cad' as const}:{}),
      ...((error instanceof IfcImportError||error instanceof IfcEditError)?{code:error.code,status:error.status,details:error.details,
        type:'ifc' as const}:{}),
      ...(error instanceof ConflictError?{actualRevision:error.actualRevision}:{})
    }});
  }
  });
});
