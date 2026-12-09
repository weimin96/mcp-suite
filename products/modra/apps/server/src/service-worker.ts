import {parentPort,workerData} from 'node:worker_threads';
import {resolve} from 'node:path';
import {ModraService} from './service.js';
import {ProjectRepository} from './repository.js';

/** Each worker owns namespace-specific services. The main process pins a
 * project to one worker, preserving its JSON single-writer, preview and cache
 * state while allowing unrelated projects to calculate in parallel. Rust CLI
 * calls may block this worker without blocking HTTP/MCP/SSE or other workers.
 */
if(!parentPort)throw new Error('Modra service worker requires a parent port');
const port=parentPort;
const projectRoot=(workerData as {projectRoot?:string}|undefined)?.projectRoot??
  resolve(process.cwd(),'../../data/projects');
const services=new Map<string,ModraService>();
const serviceForSpace=(spaceId:string)=>{
  if(spaceId!=='default'&&!/^[0-9a-f-]{36}$/.test(spaceId))
    throw new Error('无效的 API Key 资源空间');
  let service=services.get(spaceId);
  if(service)return service;
  const root=spaceId==='default'?projectRoot:
    resolve(projectRoot,'..','spaces',spaceId,'projects');
  service=new ModraService(new ProjectRepository(root));
  const send=service.changes.emit.bind(service.changes);
  service.changes.emit=(event:string|symbol,...args:unknown[]):boolean=>{
    port.postMessage({kind:'change',spaceId,event:String(event),value:args[0]});
    return send(event,...args);
  };
  services.set(spaceId,service);
  return service;
};
const allowed=new Set([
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
]);
port.on('message',(message:{id:number;method:string;args:unknown[];spaceId?:string})=>{
  if(typeof message.id!=='number'||!Array.isArray(message.args))return;
  try{
    const service=serviceForSpace(message.spaceId??'default');
    let result:unknown;
    switch(message.method){
      case 'repo.delete':result=service.repo.delete(message.args[0] as string);break;
      default:{
        if(!allowed.has(message.method))throw new Error('不支持的服务方法');
        const fn=(service as unknown as Record<string,(...args:unknown[])=>unknown>)[message.method];
        result=fn.apply(service,message.args);
      }
    }
    port.postMessage({id:message.id,ok:true,result});
  }catch(error){
    port.postMessage({id:message.id,ok:false,
      error:{name:error instanceof Error?error.name:'Error',
        message:error instanceof Error?error.message:String(error),
        ...(error&&typeof error==='object'&&'actualRevision' in error?
          {actualRevision:(error as {actualRevision:number}).actualRevision}:{})}});
  }
});
