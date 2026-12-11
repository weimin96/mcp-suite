import type {ModraService,ProjectChange,RevisionStream} from './service.js';

type ProjectOperation = {
  [K in keyof ModraService]:ModraService[K] extends (id:string,...args:never[])=>unknown?K:never
}[keyof ModraService];

// Both ends of the Worker boundary derive command names and types from the
// same allowlist. Project operations are routed separately from space reads.
export const projectCommands=[
  'get','createProject','deleteProject','mesh','quality','versions','getVersion','legacyVersion','primaryStatus',
  'activatePrimaryV2','rollbackPrimaryV1','nurbsPoint','brep',
  'brepShell','brepShellTopology','brepShellMesh','brepShellMeshSummary','exportBrepShell',
  'agentExecute','agentInspect','agentValidate','preview','commit','restore','travel','exportCurrent','describeVersionExport','exportVersion','compareVersions','inspect','objectMesh',
  'dependencies','featureGraph','featureRebuildPlan','modelDocument','sceneHierarchy','workbenchSnapshot',
  'ifcImport','ifcEdit','ifcReferenceDetail','ifcReferenceMesh','ifcReferenceSource','ifcRemoveReference',
  'migrateRevisionV2','readMigrationV2','rollbackMigrationV2',
  'nativeCreate','nativeRead','nativeHistory','nativeCommit','nativeRestore','nativeTravel',
  'nativeDrop','nativeMesh','nativeExport','nativeSceneHierarchy','nativeFeatureGraph','nativeObjects',
  'nativeRenderPlan','nativeGeometryImpact',
  'nativeBrepShell','nativeBrepShellMeshSummary','nativeExportBrepShell',
  'createShareSnapshot','readShareSnapshot','shareMesh',
  'previewMesh','cancelPreview','revisionSnapshot','projectArtifact','projectClearance','cadInspect',
  'exactCadGet','exactCadSet','exactCadPatch','exactCadClear','exactCadStep','exactCadMesh'
] as const satisfies readonly ProjectOperation[];

type ProjectCommand=typeof projectCommands[number];
type ProjectArgs<K extends ProjectCommand>=
  Parameters<ModraService[K]> extends [string,...infer Args]?Args:never;
export type ProjectOperations={
  [K in Exclude<ProjectCommand,'createProject'>]:(projectId:string,...args:ProjectArgs<K>)=>Promise<Awaited<ReturnType<ModraService[K]>>>
};
export type ScopedModraService=ProjectOperations&{
  readonly spaceId:string;
  list:()=>Promise<ReturnType<ModraService['list']>>;
  create:(name?:string)=>Promise<ReturnType<ModraService['createProject']>>;
  subscribe:(projectId:string,stream:RevisionStream,listener:(change:ProjectChange)=>void)=>()=>void;
};

export const isProjectId=(value:unknown):value is string=>
  typeof value==='string'&&/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
export const isSpaceId=(value:unknown):value is string=>value==='default'||isProjectId(value);

export type Command={spaceId:string}&(
  | {scope:'space';name:'list'}
  | {[K in ProjectCommand]:{scope:'project';name:K;projectId:string;args:ProjectArgs<K>}}[ProjectCommand]
);
export type WorkerRequest=Command&{id:number};
export type WorkerReply=
  | {kind:'change';spaceId:string;stream:RevisionStream;change:ProjectChange}
  | {kind:'reply';id:number;ok:true;result:unknown}
  | {kind:'reply';id:number;ok:false;error:{message:string;actualRevision?:number;code?:string;status?:number;details?:unknown;
      type?:'geometry_unavailable'|'exact_cad'|'ifc'}};

export function executeCommand(service:ModraService,command:Command):unknown{
  if(command.scope==='space'&&command.name==='list')return service.list();
  if(command.scope!=='project'||!isProjectId(command.projectId)||!projectCommands.includes(command.name))
    throw new Error('无效的项目命令');
  // Structured clone erases the correlation between each method and its tuple.
  // The typed sender and Worker allowlist originate in the same catalog.
  const operation=service[command.name] as (id:string,...args:unknown[])=>unknown;
  return operation.call(service,command.projectId,...command.args);
}
