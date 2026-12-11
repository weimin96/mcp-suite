import type {ControlProduct,RuntimeSummary} from '@mcp-suite/control-contracts';
import {decodeMeshBinary,type BrepSewReport,type BrepShellMeshSummary,type FeatureGraph,type FeatureRebuildPlan,type GeometryStatus,type IfcEditOperation,type IfcEditResponse,type IfcReferenceDetail,type IfcReferenceSummary,type InstanceBranch,type InstanceCommand,type MeshResult,type ModelCommand,type ModelObject,type NativeGeometryImpact,type NativeRenderPlan,type Project,type SceneHierarchy,type VersionSummary,type RevisionObjectComparison,type WorkbenchSnapshot} from '@modra/shared';
import {decodeExactCadView,exactCadStepFileName,type ExactCadFeaturePatch} from './exactCad';

async function request<T>(path:string,init?:RequestInit):Promise<T>{
  const res=await fetch(path,{
    ...init,headers:{...(init?.body?{'Content-Type':'application/json'}:{}),...init?.headers}
  });
  if(!res.ok){
    const message=await res.json().catch(()=>({error:res.statusText}));
    if(res.status===409)throw new RevisionChangedError(message.error??'项目版本已变化');
    throw new Error(message.error??'请求失败');
  }
  return res.status===204?undefined as T:res.json() as Promise<T>;
}
export class RevisionChangedError extends Error{}
const post=<T>(path:string,value:unknown)=>request<T>(path,{method:'POST',body:JSON.stringify(value)});
export type ApiKeyInfo={grants:ControlProduct[];id:string;name:string;keyHint:string;enabled:boolean;createdAt:string};
export type ApiKeyIssue={key:string;record:ApiKeyInfo};
export type ShareCreateResponse={
  workId:string;revision:number;
  share:{id:string;workId:string;product:'modra';spaceId:string;title:string;revision:number;
    status:'active'|'revoked'|'expired';capabilities:string[];createdAt:string;updatedAt:string;
    expiresAt:string|null;lastViewedAt:string|null;viewCount:number};
  token:string;publicUrl:string;snapshotRef:string;snapshotDigest:string;
};
export type MonitorActivity={id:string;kind:'http'|'connection'|'tool';label:string;projectId?:string;startedAt:string};
export type MonitorPreview={projectId:string;previewId:string;baseRevision:number;createdAt:string};
export type MonitorProject={id:string;name:string;revision:number;objectCount:number;
  createdAt:string;updatedAt:string;status:'processing'|'preview'|'recent'|'idle';
  preview:MonitorPreview|null;activeRequests:MonitorActivity[]};
export type MonitorCustomer={grants:ControlProduct[];id:string;name:string;keyHint:string;enabled:boolean;createdAt:string;
  status:'processing'|'active'|'offline'|'disabled';lastSeenAt:string|null;
  totalRequests:number;completedRequests:number;failedRequests:number;averageRequestMs:number|null;
  totalToolCalls:number;completedToolCalls:number;failedToolCalls:number;averageToolMs:number|null;
  activeRequests:MonitorActivity[];activeConnections:MonitorActivity[];
  projects:MonitorProject[];projectError?:string};
export type MonitorOverview={runtimes:RuntimeSummary[];startedAt:string;generatedAt:string;customers:MonitorCustomer[]};
async function binaryMesh(path:string):Promise<MeshResult>{
  const response=await fetch(path);
  if(!response.ok){
    const body=await response.json().catch(()=>({error:response.statusText}));
    if(response.status===409)throw new RevisionChangedError(body.error??'项目版本已变化');
    throw new Error(body.error??'网格读取失败');
  }
  return decodeMeshBinary(await response.arrayBuffer());
}

export type MeshArtifactFormat='png'|'svg'|'3mf';
export async function downloadMeshArtifact(project:Pick<Project,'id'|'revision'>,source:'v1'|'v2',format:MeshArtifactFormat){
  const query=new URLSearchParams({revision:String(project.revision),source,format});
  const response=await fetch(`/api/projects/${project.id}/artifacts?${query}`,{cache:'no-store'});
  if(!response.ok){
    const body=await response.json().catch(()=>({error:response.statusText}));
    throw new Error(body.error??'导出失败');
  }
  const url=URL.createObjectURL(await response.blob());
  const link=document.createElement('a');
  link.href=url;
  link.download=`model-${source}-r${project.revision}.${format}`;
  link.click();
  window.setTimeout(()=>URL.revokeObjectURL(url),1000);
}

/** Download the real STEP bytes produced for one exact output revision.
 * The URL contains only revision and output ID; no path is accepted.
 */
export async function downloadExactCadStep(id:string,revision:number,outputId:string){
  const query=new URLSearchParams({revision:String(revision),outputId});
  const response=await fetch(`/api/projects/${id}/exact-cad/step?${query}`,{cache:'no-store'});
  if(!response.ok){
    const body=await response.json().catch(()=>({error:response.statusText}));
    if(response.status===409)throw new RevisionChangedError(body.error??'项目版本已变化');
    throw new Error(body.error??'STEP 下载失败');
  }
  const blob=await response.blob();
  if(!blob.size)throw new Error('STEP 文件为空');
  const url=URL.createObjectURL(blob);
  const link=document.createElement('a');
  link.href=url;
  link.download=exactCadStepFileName(outputId,revision);
  link.click();
  window.setTimeout(()=>URL.revokeObjectURL(url),1000);
}

const cancelPreview=(id:string,previewId:string)=>
  request<void>(`/api/projects/${id}/previews/${previewId}`,{method:'DELETE'});

async function ifcImportRequest(id:string,baseRevision:number,fileName:string,bytes:ArrayBuffer){
  const query=new URLSearchParams({revision:String(baseRevision),fileName});
  const response=await fetch(`/api/projects/${id}/ifc-references?${query}`,{
    method:'POST',headers:{'Content-Type':'application/octet-stream'},body:bytes
  });
  if(!response.ok){
    const body=await response.json().catch(()=>({error:response.statusText}));
    if(response.status===409)throw new RevisionChangedError(body.error??'项目版本已变化');
    throw new Error(body.error??'IFC 导入失败');
  }
  return response.json() as Promise<{projectId:string;revision:number;reference:IfcReferenceSummary}>;
}

export const api={
  login:(token:string)=>post<{authenticated:boolean}>('/api/login',{token}),
  adminKeys:{
    list:()=>request<ApiKeyInfo[]>('/api/admin/keys'),
    create:(name:string,grants:ControlProduct[])=>post<ApiKeyIssue>('/api/admin/keys',{name,grants}),
    setGrants:(id:string,grants:ControlProduct[])=>request<ApiKeyInfo>(`/api/admin/keys/${id}/grants`,{method:'PATCH',body:JSON.stringify({grants})}),
    rotate:(id:string)=>post<ApiKeyIssue>(`/api/admin/keys/${id}/rotate`,{}),
    disable:(id:string)=>request<{id:string;enabled:boolean}>(`/api/admin/keys/${id}`,{method:'DELETE'})
  },
  adminMonitor:{
    overview:()=>request<MonitorOverview>('/api/admin/monitor'),
    mesh:(customerId:string,projectId:string,previewId?:string)=>binaryMesh(
      `/api/admin/monitor/${customerId}/projects/${projectId}/mesh.bin${
        previewId?`?previewId=${encodeURIComponent(previewId)}`:''}`)
  },
  primary:{
    status:(id:string)=>request<{projectId:string;format:'v1'|'v2';revision:number;legacyRevision:number}>(
      '/api/projects/'+id+'/primary-format'),
    activate:(id:string,legacyRevision:number,nativeRevision:number)=>post<{format:'v2';revision:number}>(
      '/api/projects/'+id+'/primary-format/v2',{legacyRevision,nativeRevision}),
    rollback:(id:string,nativeRevision:number)=>post<{format:'v1';revision:number}>(
      '/api/projects/'+id+'/primary-format/v1',{nativeRevision})
  },
  list:()=>request<Project[]>('/api/projects'),
  create:(name:string)=>post<Project>('/api/projects',{name}),
  ifcImport:(id:string,baseRevision:number,fileName:string,bytes:ArrayBuffer)=>
    ifcImportRequest(id,baseRevision,fileName,bytes),
  ifcReference:(id:string,referenceId:string,revision:number,offset:number,limit:number)=>
    request<IfcReferenceDetail>(`/api/projects/${id}/ifc-references/${referenceId}`+
      `?revision=${revision}&offset=${offset}&limit=${limit}`),
  ifcReferenceMesh:(id:string,referenceId:string,revision:number)=>
    binaryMesh(`/api/projects/${id}/ifc-references/${referenceId}/mesh.bin?revision=${revision}`),
  ifcReferenceSourceUrl:(id:string,referenceId:string,revision:number)=>
    `/api/projects/${id}/ifc-references/${referenceId}/source?revision=${revision}`,
  ifcRemove:(id:string,baseRevision:number,referenceId:string)=>
    request<{projectId:string;revision:number;removed:true}>(
      `/api/projects/${id}/ifc-references/${referenceId}?revision=${baseRevision}`,{method:'DELETE'}),
  ifcEdit:(id:string,referenceId:string,baseRevision:number,operations:IfcEditOperation[])=>
    request<IfcEditResponse>(`/api/projects/${id}/ifc-references/${referenceId}`,{
      method:'PATCH',body:JSON.stringify({baseRevision,operations})
    }),
  createShare:(id:string,revision:number)=>post<ShareCreateResponse>(`/api/projects/${id}/share`,{revision}),
  get:(id:string)=>request<Project>(`/api/projects/${id}`),
  /** One revision-bound workbench read. The mesh is deferred to `mesh(id,revision)`. */
  workbench:(id:string,revision?:number)=>request<WorkbenchSnapshot>(
    `/api/projects/${id}/workbench${revision===undefined?'':`?revision=${revision}`}`),
  mesh:(id:string,revision?:number)=>binaryMesh(`/api/projects/${id}/mesh.bin${revision===undefined?'':`?revision=${revision}`}`),
  geometryStatus:(id:string,revision?:number)=>request<GeometryStatus>(
    `/api/projects/${id}/geometry-status${revision===undefined?'':`?revision=${revision}`}`),
  exactCad:{
    get:(id:string,revision:number)=>request<unknown>(
      `/api/projects/${id}/exact-cad?revision=${revision}`).then(decodeExactCadView),
    save:(id:string,baseRevision:number,document:unknown)=>post<unknown>(
      `/api/projects/${id}/exact-cad`,{baseRevision,document}).then(decodeExactCadView),
    patch:(id:string,baseRevision:number,patch:ExactCadFeaturePatch)=>
      request<unknown>(`/api/projects/${id}/exact-cad`,{
        method:'PATCH',body:JSON.stringify({baseRevision,patch})
      }).then(decodeExactCadView),
    /** A successful clear may return the new snapshot or an empty body. */
    remove:(id:string,baseRevision:number)=>request<unknown>(
      `/api/projects/${id}/exact-cad`,{method:'DELETE',body:JSON.stringify({baseRevision})}).then(value=>value===undefined?undefined:decodeExactCadView(value))
  },
  featureGraph:(id:string,revision?:number,changedIds:string[]=[])=>{
    const query=new URLSearchParams();
    if(revision!==undefined)query.set('revision',String(revision));
    changedIds.forEach(value=>query.append('changed',value));
    return request<FeatureGraph&{impact:FeatureRebuildPlan|null}>(
      `/api/projects/${id}/feature-graph${query.size?'?'+query:''}`);
  },
  brepSewing:(id:string,shellId:string)=>request<BrepSewReport>(
    `/api/projects/${id}/brep-shells/${shellId}/sewing`),
  brepShellMeshStatus:(id:string,shellId:string)=>request<BrepShellMeshSummary>(
    `/api/projects/${id}/brep-shells/${shellId}/mesh-status`),
  brepShellExportUrl:(id:string,shellId:string,format:'glb'|'obj'|'stl',revision:number)=>
    `/api/projects/${id}/brep-shells/${shellId}/export?format=${format}&revision=${revision}`,
  objectMesh:(id:string,objectId:string)=>request<MeshResult>(`/api/projects/${id}/objects/${objectId}/mesh`),
  preview:async(id:string,baseRevision:number,commands:ModelCommand[])=>{
    const preview=await post<{previewId:string;baseRevision:number;project:Project}>(
      `/api/projects/${id}/preview`,{baseRevision,commands}
    );
    try{
      const mesh=await binaryMesh(`/api/projects/${id}/previews/${preview.previewId}/mesh.bin`);
      return {...preview,mesh};
    }catch(error){
      // Release the preview slot while preserving the original mesh-read error.
      void cancelPreview(id,preview.previewId).catch(()=>{});
      throw error;
    }
  },
  commitPreview:(id:string,baseRevision:number,previewId:string)=>
    post<Project>(`/api/projects/${id}/commit`,{baseRevision,previewId}),
  cancelPreview,
  commit:(id:string,baseRevision:number,commands:ModelCommand[])=>
    post<Project>(`/api/projects/${id}/commit`,{baseRevision,commands}),
  compareVersions:(id:string,args:{source:'v1'|'v2';fromRevision:number;toRevision:number;
    fromDigest?:string;toDigest?:string;offset:number;limit:number},signal:AbortSignal)=>{
    const query=new URLSearchParams();
    for(const [key,v] of Object.entries(args))if(v!==undefined)query.set(key,String(v));
    return request<RevisionObjectComparison>(`/api/projects/${id}/version-comparison?${query}`,{signal});
  },
  history:(id:string)=>request<VersionSummary[]>(`/api/projects/${id}/versions`),
  restore:(id:string,baseRevision:number,targetRevision:number)=>
    post<Project>(`/api/projects/${id}/restore`,{baseRevision,targetRevision}),
  native:{
    create:(id:string)=>post<InstanceBranch>('/api/projects/'+id+'/native-instances',{}),
    get:(id:string)=>request<InstanceBranch>('/api/projects/'+id+'/native-instances'),
    objects:(id:string,revision:number)=>request<{revision:number;objects:ModelObject[]}>(
      '/api/projects/'+id+'/native-instances/objects?revision='+revision),
    hierarchy:(id:string,revision:number)=>request<SceneHierarchy>(
      '/api/projects/'+id+'/native-instances/scene-hierarchy?revision='+revision),
    shellSewing:(id:string,shellId:string,revision:number)=>request<BrepSewReport>(
      '/api/projects/'+id+'/native-instances/brep-shells/'+shellId+'/sewing?revision='+revision),
    shellMeshStatus:(id:string,shellId:string,revision:number)=>request<BrepShellMeshSummary>(
      '/api/projects/'+id+'/native-instances/brep-shells/'+shellId+'/mesh-status?revision='+revision),
    shellExportUrl:(id:string,shellId:string,format:'glb'|'obj'|'stl',revision:number)=>
      '/api/projects/'+id+'/native-instances/brep-shells/'+shellId+
      '/export?revision='+revision+'&format='+format,
    mesh:(id:string,revision:number)=>binaryMesh(
      '/api/projects/'+id+'/native-instances/mesh.bin?revision='+revision),
    renderPlan:(id:string,revision:number)=>request<NativeRenderPlan>(
      '/api/projects/'+id+'/native-instances/render-plan?revision='+revision),
    geometryImpact:(id:string,revision:number,geometryId:string)=>request<NativeGeometryImpact>(
      '/api/projects/'+id+'/native-instances/geometry-impact?revision='+revision+
      '&geometryId='+encodeURIComponent(geometryId)),
    commit:(id:string,baseRevision:number,commands:InstanceCommand[])=>
      post<InstanceBranch>('/api/projects/'+id+'/native-instances/commands',{baseRevision,commands}),
    history:(id:string,offset=0,limit=30)=>request<{total:number;items:{
      revision:number;updatedAt:string;sceneCount:number;geometryCount:number;source:string;sha256:string
    }[]}>('/api/projects/'+id+'/native-instances/history?offset='+offset+'&limit='+limit),
    restore:(id:string,baseRevision:number,targetRevision:number)=>post<InstanceBranch>(
      '/api/projects/'+id+'/native-instances/restore',{baseRevision,targetRevision}),
    undo:(id:string,baseRevision:number)=>post<InstanceBranch>(
      '/api/projects/'+id+'/native-instances/undo',{baseRevision}),
    redo:(id:string,baseRevision:number)=>post<InstanceBranch>(
      '/api/projects/'+id+'/native-instances/redo',{baseRevision}),
    exportUrl:(id:string,revision:number,format:'glb'|'obj'|'stl')=>
      '/api/projects/'+id+'/native-instances/export?revision='+revision+'&format='+format
  },
  undo:(id:string,baseRevision:number)=>
    post<Project>(`/api/projects/${id}/undo`,{baseRevision}),
  redo:(id:string,baseRevision:number)=>
    post<Project>(`/api/projects/${id}/redo`,{baseRevision}),
  remove:(id:string)=>request<void>(`/api/projects/${id}`,{method:'DELETE'})
};
