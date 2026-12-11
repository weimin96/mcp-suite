import {exportIfc} from './ifc-export.js';
import {createHash} from 'node:crypto';
import {z} from 'zod';
import {exportCadObject,inspectCad,type CadCommands,type CadSelector,type CadIntersection} from './cad-kernel.js';
import {
  ExactCadError,exactCadView,parseExactCadSnapshot,patchExactCadDocument,
  replayExactCadDocument,replayExactCadMesh,replayExactCadStep
} from './exact-cad.js';
import type {CadDocument,CadParameterPatch} from '@modra/cad-features';
import type {ExactCadSnapshot} from '@modra/shared';
import type {HeadGuard,ProjectArtifact} from './artifact-contract.js';
import {
  towerLayerDefaults,towerLayerKinds,towerLayerNames,
  type MeshQualityReport,type MeshResult,type Project,type TowerLayerKind,type WorkbenchSnapshot
} from '@modra/shared';
import {applyCommands,newProject,verifyProject} from './domain.js';
import {evaluateNurbs,exportMesh,kernelSignature,meshFor,runMeshOutput} from './kernel.js';
import {dependencyIds,evaluateGeometry} from './geometry-dependencies.js';
import {buildFeatureGraph,buildFeatureGraphFromDocument,affectedFeatures,planFeatureRebuild} from './feature-graph.js';
import {normalizeProject} from './model-document.js';
import {buildSceneHierarchy} from './scene-hierarchy.js';
import {MeshCache,type MeshEvaluationStats} from './mesh-cache.js';
import {NativeTemplateCache} from './native-template-cache.js';
import {brepTopology} from './brep-topology.js';
import {inspectShell,prepareShellMesh} from './brep-shell.js';
import {ProjectRepository} from './repository.js';
import {ShareSnapshotStore,type ShareSnapshot} from './share-snapshots.js';
import {NativeInstanceRepository} from './native-instance-repository.js';
import {applyInstanceCommands,instanceCommandsSchema} from './native-instances.js';
import {materializeSharedObjects} from './model-document.js';
import type {InstanceCommand,InstanceBranch} from '@modra/shared';
import {compareSnapshots,validateComparison,type ComparisonInput} from './version-comparison.js';
import {afterRevisionCommit,planRevisionTravel,type RevisionHistory} from './version-travel.js';
import {
  IfcImportError,parseIfcBytes,readIfcReferenceMesh,readIfcReferenceMeta,safeIfcFileName
} from './ifc-import.js';
import type {IfcReferenceDetail,IfcReferenceSummary,IfcEditOperation} from '@modra/shared';
import {editIfcBytes} from './ifc-editor.js';

import {compileModelCommands,modelDiff,modelExecuteSchema,summarizeQuality,type ModelExecuteInput} from './model-execute.js';

type Preview={id:string;projectId:string;baseRevision:number;candidate:Project;mesh:MeshResult;createdAt:number};
const clearanceResult=z.object({
  version:z.literal(1),method:z.literal('object-aabb'),approximate:z.literal(true),
  thresholdMm:z.number().nonnegative(),objectCount:z.number().int().max(256),
  pairs:z.array(z.object({objectIds:z.tuple([z.string(),z.string()]),
    relation:z.enum(['separated','touching','overlapping']),clearanceMm:z.number().nonnegative()}))
});

type ExportFormat='glb'|'obj'|'stl';
type ExportComponent={objectId:string;component:TowerLayerKind;floor?:number};
type ExactCadWriteHead=
  |{format:'v1';revision:number;project:Project}
  |{format:'v2';revision:number;branch:InstanceBranch};
export type RevisionStream='project'|'native';
export type ProjectChange={projectId:string;revision:number;source:string;format?:'v1'|'v2';removed?:boolean};

export class ModraService {
  private readonly previews=new Map<string,Preview>();
  readonly meshCache=new MeshCache();
  readonly instanceCache=new MeshCache();
  readonly nativeTemplates=new NativeTemplateCache();
  readonly instanceRepo:NativeInstanceRepository;
  readonly shareSnapshots:ShareSnapshotStore;
  private latest=new Map<string,{
    stats:MeshEvaluationStats;revision:number;quality:MeshQualityReport;signature:string
  }>();
  private lastRebuild=new Map<string,{objectIds:string[];revision:number}>();
  constructor(readonly repo=new ProjectRepository(),
    private readonly publishChange?:(stream:RevisionStream,change:ProjectChange)=>void){
    this.instanceRepo=new NativeInstanceRepository(repo);
    this.shareSnapshots=new ShareSnapshotStore(repo.root);
  }
  private activeHead(id:string){
    const {project,format}=this.repo.readPrimary(id);
    if(format==='v1')return {format,project,revision:project.revision} as const;
    const branch=this.instanceRepo.read(id);
    if(branch.sourceRevision!==project.revision)
      throw new Error('v2 权威分支来源版本与旧项目不一致');
    return {format,project,branch,revision:branch.document.metadata.revision} as const;
  }
  primaryStatus(id:string){
    const head=this.activeHead(id);
    return {projectId:id,format:head.format,revision:head.revision,legacyRevision:head.project.revision};
  }
  revisionSnapshot(id:string,stream:RevisionStream):ProjectChange{
    const head=this.activeHead(id);
    if(stream==='project')return {projectId:id,revision:head.revision,format:head.format,source:'connect'};
    const branch=head.format==='v2'?head.branch:this.instanceRepo.readOptional(id);
    return {projectId:id,revision:branch?.document.metadata.revision??0,source:'connect'};
  }
  activatePrimaryV2(id:string,expectedLegacyRevision:number,expectedNativeRevision:number){
    const legacy=this.repo.get(id),branch=this.instanceRepo.read(id);
    if(legacy.revision!==expectedLegacyRevision||
      branch.document.metadata.revision!==expectedNativeRevision)
      throw new ConflictError(branch.document.metadata.revision);
    if(branch.sourceRevision!==legacy.revision)
      throw new Error('原生实例分支来源已过期，不能覆盖较新的 v1 项目');
    const projected=this.nativeAsProject(branch);
    this.checkEstimatedComplexity(projected);
    const rendered=this.nativeTemplates.render(branch)??this.instanceCache.render(projected);
    this.checkRenderedQuality(rendered.mesh,rendered.quality);
    this.repo.activatePrimaryV2(id,expectedLegacyRevision);
    this.discardPreviews(id);
    const result={projectId:id,format:'v2' as const,revision:expectedNativeRevision,legacyRevision:expectedLegacyRevision};
    this.publishPrimarySwitch(result,'primary-activate');
    return result;
  }
  rollbackPrimaryV1(id:string,expectedNativeRevision:number){
    const status=this.primaryStatus(id);
    if(status.format!=='v2')throw new Error('项目未启用 v2 主格式');
    if(status.revision!==expectedNativeRevision)throw new ConflictError(status.revision);
    this.repo.rollbackPrimaryV1(id);
    this.discardPreviews(id);
    const result={...status,format:'v1' as const,revision:status.legacyRevision};
    this.publishPrimarySwitch(result,'primary-rollback');
    return result;
  }
  private publishPrimarySwitch(head:ReturnType<ModraService['primaryStatus']>,source:string){
    this.publishChange?.('project',{...head,source});
    this.publishChange?.('native',{...head,source});
  }
  private writableLegacyHead(id:string){
    const head=this.repo.readPrimary(id);
    if(head.format==='v2')
      throw new Error('该项目正在使用 v2 主格式，请在原生实例工作台修改；旧版编辑操作已禁用');
    return head.project;
  }
  private notifyNativeChange(id:string,format:'v1'|'v2',revision:number,source:string){
    const event={projectId:id,revision,source};
    this.publishChange?.('native',event);
    if(format==='v2')this.publishChange?.('project',{...event,format});
  }
  nativeCreate(id:string){
    const branch=this.instanceRepo.create(this.writableLegacyHead(id));
    this.notifyNativeChange(id,'v1',branch.document.metadata.revision,'create');
    return branch;
  }
  nativeRead(id:string){return this.instanceRepo.read(id);}
  nativeHistory(id:string,offset=0,limit=50){
    return this.instanceRepo.history(id,offset,limit);
  }
  nativeCommit(id:string,revision:number,commands:InstanceCommand[]){
    const {format,branch:original}=this.writableNativeHead(id,revision);
    const next=applyInstanceCommands(original,instanceCommandsSchema.parse(commands));
    return this.publishNative(id,format,revision,next,'instance-commands');
  }
  nativeRestore(id:string,revision:number,targetRevision:number){
    const {format,branch}=this.writableNativeHead(id,revision);
    return this.publishNativeVersion(id,format,branch,targetRevision,'restore');
  }
  nativeTravel(id:string,revision:number,direction:'undo'|'redo'){
    const {format,branch}=this.writableNativeHead(id,revision);
    const {targetRevision,...history}=planRevisionTravel(branch.history??{},revision,direction);
    return this.publishNativeVersion(id,format,branch,targetRevision,direction,history);
  }
  private writableNativeHead(id:string,revision:number){
    const head=this.activeHead(id);
    const branch=head.format==='v2'?head.branch:this.instanceRepo.read(id);
    this.requireRevision(branch.document.metadata.revision,revision);
    return {format:head.format,branch};
  }
  private publishNativeVersion(id:string,format:'v1'|'v2',current:InstanceBranch,targetRevision:number,
    source:string,history?:RevisionHistory){
    const target=this.instanceRepo.readVersion(id,targetRevision);
    const revision=current.document.metadata.revision;
    target.document.metadata.revision=revision;
    target.document.metadata.createdAt=current.document.metadata.createdAt;
    return this.publishNative(id,format,revision,target,source,history);
  }
  private publishNative(id:string,format:'v1'|'v2',revision:number,candidate:InstanceBranch,
    source:string,history?:RevisionHistory){
    this.verifyNative(candidate);
    return this.saveNative(id,format,revision,candidate,source,history);
  }
  private verifyNative(candidate:InstanceBranch,project=this.nativeAsProject(candidate)){
    this.checkEstimatedComplexity(project);
    const rendered=this.nativeTemplates.render(candidate)??this.instanceCache.render(project);
    this.checkRenderedQuality(rendered.mesh,rendered.quality);
    return rendered;
  }
  private saveNative(id:string,format:'v1'|'v2',revision:number,candidate:InstanceBranch,
    source:string,history?:RevisionHistory){
    const committed=this.instanceRepo.commit(id,revision,candidate,source,history);
    this.notifyNativeChange(id,format,committed.document.metadata.revision,source);
    return committed;
  }
  nativeDrop(id:string,revision:number){
    this.writableLegacyHead(id);
    const current=this.instanceRepo.read(id);
    if(current.document.metadata.revision!==revision)
      throw new ConflictError(current.document.metadata.revision);
    this.instanceRepo.drop(id,revision);
    this.instanceCache.clear();
    this.nativeTemplates.clear();
    this.publishChange?.('native',{projectId:id,revision:0,
      source:'drop',removed:true});
    return {projectId:id,removed:true};
  }
  nativeSceneHierarchy(id:string){
    return buildSceneHierarchy(this.instanceRepo.read(id).document);
  }
  nativeFeatureGraph(id:string){
    return buildFeatureGraphFromDocument(this.instanceRepo.read(id).document);
  }
  private nativeShellProject(id:string){
    return this.nativeAsProject(this.instanceRepo.read(id));
  }
  nativeBrepShell(id:string,shellId:string){
    return inspectShell(this.nativeShellProject(id),shellId).report;
  }
  nativeBrepShellMeshSummary(id:string,shellId:string){
    const prepared=prepareShellMesh(this.nativeShellProject(id),shellId);
    return {shellId:prepared.shellId,revision:prepared.revision,
      stats:prepared.stats,validation:prepared.validation,
      triangles:prepared.mesh.triangles,bounds:prepared.mesh.bounds};
  }
  nativeExportBrepShell(id:string,shellId:string,format:ExportFormat,revision?:number){
    const project=this.nativeShellProject(id);
    this.requireRevision(project.revision,revision);
    return exportMesh(prepareShellMesh(project,shellId).mesh,format);
  }
  nativeGeometryImpact(id:string,geometryId:string){
    const branch=this.instanceRepo.read(id);
    if(!branch.document.geometry.some(definition=>definition.id===geometryId))
      throw new Error('几何定义不存在：'+geometryId);
    const directInstances=branch.document.scene.filter(scene=>
      scene.geometryId===geometryId).map(scene=>scene.id);
    const graph=buildFeatureGraphFromDocument(branch.document);
    return {
      revision:branch.document.metadata.revision,geometryId,directInstances,
      ...affectedFeatures(graph,directInstances)
    };
  }
  nativeObjects(id:string){
    const branch=this.instanceRepo.read(id);
    return {revision:branch.document.metadata.revision,
      objects:materializeSharedObjects(branch.document)};
  }
  private nativeAsProject(branch:InstanceBranch):Project{
    const document=branch.document;
    const {undoStack:_,redoStack:__,...metadata}=document.metadata;
    return {...metadata,...(branch.history??{}),
      objects:materializeSharedObjects(document),
      ...(document.groups!==undefined?{groups:document.groups}:{}),
      ...(document.shells!==undefined?{brepShells:document.shells}:{})};
  }
  private renderNative(branch:InstanceBranch,revision?:number){
    this.requireRevision(branch.document.metadata.revision,revision);
    const rendered=this.nativeTemplates.render(branch)??
      this.instanceCache.render(this.nativeAsProject(branch));
    return {revision:branch.document.metadata.revision,
      mesh:rendered.mesh,quality:rendered.quality,stats:rendered.stats};
  }
  nativeMesh(id:string,revision?:number){
    return this.renderNative(this.instanceRepo.read(id),revision);
  }
  nativeRenderPlan(id:string){
    const branch=this.instanceRepo.read(id);
    const compact=this.nativeTemplates.plan(branch);
    if(compact)return compact;
    const result=this.renderNative(branch);
    return {
      revision:result.revision,mode:'legacy' as const,
      mesh:result.mesh,triangles:result.mesh.triangles,
      bounds:result.mesh.bounds,generatedTemplates:0,reusedTemplates:0
    };
  }
  private exportNative(branch:InstanceBranch,format:ExportFormat,revision?:number){
    const rendered=this.renderNative(branch,revision);
    if(!rendered.quality.valid)
      throw new Error('原生实例导出失败：模型拓扑质量不符合要求');
    return {revision:rendered.revision,buffer:exportMesh(rendered.mesh,format)};
  }
  nativeExport(id:string,format:ExportFormat,revision?:number){
    return this.exportNative(this.instanceRepo.read(id),format,revision);
  }
  list(){return this.repo.list().map(project=>this.repo.primaryMode(project.id)==='v2'?this.get(project.id):project)
    .sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt));}
  get(id:string){
    const head=this.activeHead(id);
    return head.format==='v2'?this.nativeAsProject(head.branch):head.project;
  }
  versions(id:string){
    return this.headVersions(this.activeHead(id));
  }
  // The projections below take an already resolved head, so one request can
  // derive every workbench projection from a single head resolution.
  private headVersions(head:ReturnType<ModraService['activeHead']>){
    if(head.format==='v1')return this.repo.versions(head.project.id);
    return this.instanceRepo.versions(head.project.id).map(item=>({revision:item.revision,
      updatedAt:item.updatedAt,objectCount:item.sceneCount,source:item.source}));
  }
  getVersion(id:string,revision:number){
    return this.activeHead(id).format==='v2'?
      this.nativeAsProject(this.instanceRepo.readVersion(id,revision)):
      this.repo.getVersion(id,revision);
  }
  /** Copy one committed revision (and its v2 sidecar/native branch) into the
   * product-owned immutable share snapshot store. Reading the result never
   * consults the mutable project head again. */
  createShareSnapshot(id:string,revision:number){
    const head=this.activeHead(id);
    if(!Number.isSafeInteger(revision)||revision<1)throw new Error('无效的分享版本号');
    if(revision>head.revision)throw new Error('版本尚未提交');
    const project=this.getVersion(id,revision);
    if(project.ifcReferences?.length)
      throw new IfcImportError('ifc_reference_share_unsupported',
        '包含 IFC 参考模型的项目暂不支持匿名分享；请先移除参考模型',409);
    let v2:unknown=null;
    let v2Kind:'native-branch'|'migration-v2'|null=null;
    if(head.format==='v2'){
      v2=this.instanceRepo.readVersion(id,revision);
      v2Kind='native-branch';
    }else{
      const migration=this.repo.readVersionV2Optional(id,revision);
      if(migration){v2=migration;v2Kind='migration-v2';}
    }
    const snapshot=this.shareSnapshots.create({
      workId:id,revision,projectFormat:head.format,project,v2,v2Kind
    });
    return {
      snapshotRef:this.shareSnapshots.snapshotRef(id,revision),
      snapshotDigest:snapshot.digest,projectFormat:head.format
    };
  }
  readShareSnapshot(workId:string,revision:number):ShareSnapshot{
    return this.shareSnapshots.read(workId,revision);
  }
  shareMesh(workId:string,revision:number){
    const snapshot=this.shareSnapshots.read(workId,revision);
    const rendered=this.meshCache.render(snapshot.project);
    if(!rendered.quality.valid)throw new Error('分享快照网格质量不符合要求');
    return {revision,mesh:rendered.mesh,quality:rendered.quality};
  }
  legacyVersion(id:string,revision:number){return this.repo.getVersion(id,revision);}
  private geometrySignature(project:Project){
    return createHash('sha256').update(kernelSignature())
      .update(JSON.stringify(project.objects)).digest('hex');
  }
  private render(project:Project){
    const result=this.meshCache.render(project);
    this.recordRender(project,result);
    return result;
  }
  private recordRender(project:Project,result:ReturnType<MeshCache['render']>){
    this.latest.set(project.id,{
      revision:project.revision,stats:result.stats,quality:result.quality,
      signature:this.geometrySignature(project)
    });
    if(result.stats.generated.length){
      this.lastRebuild.set(project.id,{
        objectIds:result.stats.generated,revision:project.revision
      });
    }
  }
  private requireRevision(actual:number,expected?:number){
    if(expected!==undefined&&actual!==expected)throw new ConflictError(actual);
  }
  mesh(id:string,revision?:number){
    const head=this.activeHead(id);
    this.requireRevision(head.revision,revision);
    return this.renderHeadMesh(head);
  }
  nurbsPoint(projectId:string,objectId:string,u:number,v?:number){
    const project=this.get(projectId);
    const object=project.objects.find(entry=>entry.id===objectId);
    if(!object)throw new Error('NURBS 对象不存在');
    if(!['nurbsCurve','nurbsSurface'].includes(object.kind))
      throw new Error('对象类型不是 NURBS');
    return evaluateNurbs(project,objectId,u,v);
  }
  brep(projectId:string,objectId:string){
    const project=this.get(projectId);
    const object=project.objects.find(o=>o.id===objectId);
    if(!object?.nurbsSurface||object.kind!=='nurbsSurface')
      throw new Error('仅 NURBS 曲面对象具有开放 B-rep 面拓扑');
    return brepTopology(object.id,object.nurbsSurface);
  }
  brepShell(projectId:string,shellId:string){
    const project=this.get(projectId);
    return inspectShell(project,shellId).report;
  }
  brepShellTopology(projectId:string,shellId:string){
    const project=this.get(projectId);
    return inspectShell(project,shellId).topology;
  }
  brepShellMesh(projectId:string,shellId:string){
    return prepareShellMesh(this.get(projectId),shellId);
  }
  brepShellMeshSummary(projectId:string,shellId:string){
    const prepared=this.brepShellMesh(projectId,shellId);
    return {shellId:prepared.shellId,revision:prepared.revision,
      stats:prepared.stats,validation:prepared.validation,
      triangles:prepared.mesh.triangles,bounds:prepared.mesh.bounds};
  }
  exportBrepShell(projectId:string,shellId:string,format:ExportFormat,revision?:number){
    const project=this.get(projectId);
    this.requireRevision(project.revision,revision);
    const prepared=prepareShellMesh(project,shellId);
    return exportMesh(prepared.mesh,format);
  }
  quality(id:string,revision?:number){
    const head=this.activeHead(id);
    this.requireRevision(head.revision,revision);
    return this.headQuality(head);
  }
  private headQuality(head:ReturnType<ModraService['activeHead']>){
    if(head.format==='v2'){
      const result=this.renderNative(head.branch);
      return {revision:result.revision,quality:result.quality,
        cache:{hits:this.instanceCache.counters.hits,misses:this.instanceCache.counters.misses,
          entries:this.instanceCache.size,bytes:this.instanceCache.usedBytes},
        latestEvaluation:{revision:result.revision,stats:result.stats},
        lastRebuild:{revision:result.revision,objectIds:result.stats.generated}};
    }
    const project=head.project;
    let previous=this.latest.get(project.id);
    if(!previous||previous.revision!==project.revision||
      previous.signature!==this.geometrySignature(project)){
      this.render(project);
      previous=this.latest.get(project.id)!;
    }
    return {revision:project.revision,quality:previous.quality,
      cache:{...this.meshCache.counters,entries:this.meshCache.size,
        bytes:this.meshCache.usedBytes},
      latestEvaluation:{revision:previous.revision,stats:previous.stats},
      lastRebuild:this.lastRebuild.get(project.id)??null};
  }
  create(name?:string){
    return this.createProject(crypto.randomUUID(),name);
  }
  createProject(id:string,name?:string){
    if(name && (name.length>120 || !name.trim()))throw new Error('无效的项目名称');
    return this.publishLegacy(newProject(name?.trim(),id),'create');
  }
  deleteProject(id:string){
    this.repo.delete(id);
    this.discardPreviews(id);
    this.latest.delete(id);
    this.lastRebuild.delete(id);
  }
  private verify(project:Project){
    verifyProject(project);
    this.checkEstimatedComplexity(project);
    const result=this.meshCache.render(project);
    this.checkRenderedQuality(result.mesh,result.quality);
    return result;
  }
  private publishLegacy(project:Project,source:string){
    return this.saveLegacy(project,source,this.verify(project));
  }
  private saveLegacy(project:Project,source:string,rendered:ReturnType<ModraService['verify']>){
    this.repo.save(project,source);
    this.recordRender(project,rendered);
    this.discardPreviews(project.id);
    this.publishChange?.('project',{projectId:project.id,revision:project.revision,source});
    return project;
  }
  private checkEstimatedComplexity(project:Project){
    const estimated=evaluateGeometry(project).filter(o=>o.visible).reduce((sum,o)=>{
      const n=o.params.segments;
      if(o.kind==='latticeTower' && o.tower){
        const t=o.tower;
        return sum+(t.columnCount*2*64*7*2+t.ringCount*48*7*2+
          (t.floorCount??72)*32*8+(t.ringCount-1)*48*2+700);
      }
      if(o.kind==='revolve')return sum+(o.sketch?.length??0)*n*2;
      if(o.kind==='nurbsCurve')return sum+n*24;
      if(o.kind==='nurbsSurface')return sum+2*Math.min(n,64)**2;
      if(o.kind==='loft')return sum+(o.sections?.length??0)*(o.sections?.[0]?.points.length??0)*2;
      if(o.kind==='sweep')return sum+(o.path?.length??0)*(o.pathMode==='spline'?8:1)*(o.sketch?.length??0)*2;
      if(o.kind==='polyline'||o.kind==='spline'||o.kind==='profile')
        return sum+(o.kind==='spline'?(o.path?.length??0)*8:(o.path?.length??o.sketch?.length??0))*24;
      return sum+(o.kind==='sphere'?n*n:o.kind==='torus'?n*n:o.kind==='tube'?n*8:o.kind==='box'?12:n*4);
    },0);
    if(estimated>250000)throw new Error('模型复杂度超过限制（250000 个三角面）');
  }
  private checkRenderedQuality(mesh:MeshResult,quality:MeshQualityReport){
    if(mesh.triangles>250000)throw new Error('模型复杂度超过限制（250000 个三角面）');
    // Incomplete sampling is not proof of an invalid shape. Allow an editable
    // draft, but keep its quality.valid=false so certified export fails closed.
    // Confirmed intersections and all other errors still reject the command.
    const blocking=quality.issues.filter(issue=>issue.severity==='error'&&
      issue.code!=='self_intersection_incomplete');
    if(blocking.length){
      const issue=blocking.find(item=>item.code==='self_intersection')??blocking[0];
      const pair=issue.trianglePairs?.[0];
      throw new Error(`几何质量检查失败：「${issue.objectName}」(${issue.objectId})：${issue.description}，数量 ${issue.count}${
        pair?`，例如三角面 ${pair[0]} / ${pair[1]}`:''}`);
    }
  }
  agentInspect(id:string,offset:number,limit:number){
    const head=this.activeHead(id);
    const project=head.format==='v2'?this.nativeAsProject(head.branch):head.project;
    const geometryIds=head.format==='v2'?
      new Map(head.branch.document.scene.map(node=>[node.id,node.geometryId])):null;
    return {projectId:id,name:project.name,format:head.format,revision:head.revision,
      total:project.objects.length,offset,objects:project.objects.slice(offset,offset+limit)
        .map(({id,name,kind,position,visible})=>({id,name,kind,position,visible,geometryId:geometryIds?.get(id)}))};
  }
  agentValidate(id:string,revision?:number){
    const head=this.activeHead(id);
    this.requireRevision(head.revision,revision);
    return {projectId:id,format:head.format,revision:head.revision,
      quality:summarizeQuality(this.headQuality(head).quality)};
  }
  agentExecute(id:string,baseRevision:number,input:ModelExecuteInput){
    const {commands,mode,format}=modelExecuteSchema.parse(input);
    const head=this.activeHead(id);
    if(format!==undefined&&format!==head.format)
      throw new Error('权威模型格式已变化，当前格式为 '+head.format);
    this.requireRevision(head.revision,baseRevision);
    const before=head.format==='v2'?this.nativeAsProject(head.branch):head.project;
    const {legacy,native,aliases,changedIds,featureIds}=compileModelCommands(commands,head.format,before.objects);
    const summary={projectId:id,baseRevision,mode,format:head.format,aliases,changedIds,featureIds};
    const summarize=(project:Project,mesh:MeshResult,quality:MeshQualityReport)=>({
      ...summary,diff:{objects:modelDiff(before.objects,project.objects)},
      mesh:{triangles:mesh.triangles,bounds:mesh.bounds},quality:summarizeQuality(quality)
    });
    if(head.format==='v2'){
      const candidate=applyInstanceCommands(head.branch,instanceCommandsSchema.parse(native));
      const project=this.nativeAsProject(candidate);
      const {mesh,quality}=this.verifyNative(candidate,project);
      const result=summarize(project,mesh,quality);
      const original=head.branch.document,draft=candidate.document;
      const diff={...result.diff,scene:modelDiff(original.scene,draft.scene),
        geometry:modelDiff(original.geometry,draft.geometry),
        booleans:modelDiff(original.features.booleans,draft.features.booleans)};
      if(mode==='preview')return {...result,diff};
      const committed=this.saveNative(id,head.format,baseRevision,candidate,'mcp');
      return {...result,diff,revision:committed.document.metadata.revision};
    }
    if(mode==='preview'){
      const {previewId,project,mesh,quality}=this.preview(id,baseRevision,legacy);
      return {...summarize(project,mesh,quality),previewId};
    }
    const candidate=applyCommands(before,legacy);
    const project={...candidate,revision:baseRevision+1,updatedAt:new Date().toISOString(),
      ...afterRevisionCommit(before,baseRevision)};
    const rendered=this.verify(project);
    const result=summarize(project,rendered.mesh,rendered.quality);
    this.saveLegacy(project,'mcp',rendered);
    return {...result,revision:project.revision};
  }
  preview(id:string,revision:number,commands:unknown){
    const current=this.writableLegacyHead(id);
    this.sweep();
    if(this.previews.size>=32)throw new Error('待提交的预览数量已达上限');
    this.requireRevision(current.revision,revision);
    const candidate=applyCommands(current,commands);
    const {mesh,quality}=this.verify(candidate);
    const entry:Preview={
      id:crypto.randomUUID(),projectId:id,baseRevision:revision,
      candidate,mesh,createdAt:Date.now()
    };
    this.previews.set(entry.id,entry);
    return {previewId:entry.id,baseRevision:revision,project:candidate,mesh,quality};
  }
  commit(id:string,revision:number,source:string,options:{previewId?:string;commands?:unknown}){
    const current=this.writableLegacyHead(id);
    this.requireRevision(current.revision,revision);
    this.sweep();
    let candidate:Project;
    if(options.previewId){
      const preview=this.previews.get(options.previewId);
      if(!preview||preview.projectId!==id||preview.baseRevision!==revision)
        throw new Error('预览已过期，请重新生成');
      candidate=preview.candidate;
    } else if(options.commands){
      candidate=applyCommands(current,options.commands);
    } else throw new Error('缺少预览标识或建模命令');
    return this.publishLegacy({...candidate,revision:current.revision+1,updatedAt:new Date().toISOString(),
      ...afterRevisionCommit(current,current.revision)},source);
  }
  restore(id:string,revision:number,targetRevision:number){
    const current=this.writableLegacyHead(id);
    this.requireRevision(current.revision,revision);
    const original=this.repo.getVersion(id,targetRevision);
    const next:Project={...original,id,revision:revision+1,createdAt:current.createdAt,
      updatedAt:new Date().toISOString(),
      ...afterRevisionCommit(current,revision)};
    return this.publishLegacy(next,'restore');
  }
  travel(id:string,revision:number,direction:'undo'|'redo'):Project{
    const current=this.writableLegacyHead(id);
    this.requireRevision(current.revision,revision);
    const {targetRevision,...history}=planRevisionTravel(current,revision,direction);
    const original=this.repo.getVersion(id,targetRevision);
    const next:Project={...original,id,createdAt:current.createdAt,
      revision:revision+1,updatedAt:new Date().toISOString(),
      ...history};
    return this.publishLegacy(next,direction);
  }
  private headDigest(head:ReturnType<ModraService['activeHead']>){
    return createHash('sha256').update(JSON.stringify({
      format:head.format,snapshot:head.format==='v2'?head.branch:head.project
    })).digest('hex');
  }
  projectArtifact(id:string,artifact:ProjectArtifact,guard?:HeadGuard,download=false){
    const head=this.activeHead(id);
    const digest=this.headDigest(head);
    if(guard&&(head.revision!==guard.revision||head.format!==guard.source||
      (guard.digest!==undefined&&digest!==guard.digest)))throw new ConflictError(head.revision);
    const metadata={projectId:id,revision:head.revision,source:head.format,digest};
    if(artifact.format==='step'){
      const project=head.format==='v2'?this.nativeAsProject(head.branch):head.project;
      const object=project.objects.find(object=>object.id===artifact.objectId);
      if(!object)throw new Error('STEP 对象不存在');
      const {buffer,engine,inspection}=exportCadObject(project,object);
      return {...metadata,format:artifact.format,objectId:object.id,engine,inspection,byteLength:buffer.length,buffer:download?buffer:undefined};
    }
    if(artifact.format==='ifc'){
      const project=head.format==='v2'?this.nativeAsProject(head.branch):head.project;
      const buffer=exportIfc(project,this.renderHeadMesh(head));
      return {...metadata,format:artifact.format,byteLength:buffer.length,buffer:download?buffer:undefined};
    }
    const mesh=this.renderHeadMesh(head);
    const buffer=runMeshOutput(mesh,artifact.format==='png'?['pack-render-v1',artifact.tileSize]:
      artifact.format==='svg'?['pack-svg-v1',artifact.view]:['pack-3mf-v1']);
    return {...metadata,format:artifact.format,byteLength:buffer.length,buffer:download?buffer:undefined};
  }
  projectClearance(id:string,thresholdMm:number,offset:number,limit:number){
    const head=this.activeHead(id);
    const buffer=runMeshOutput(this.renderHeadMesh(head),['pack-clearance-v1',thresholdMm]);
    const {pairs,...summary}=clearanceResult.parse(JSON.parse(buffer.toString('utf8')));
    return {projectId:id,revision:head.revision,source:head.format,...summary,
      pairCount:pairs.length,offset,pairs:pairs.slice(offset,offset+limit)};
  }
  cadInspect(id:string,commands:CadCommands,stepBase64?:string,selection?:CadSelector,intersection?:CadIntersection){
    const head=this.activeHead(id);
    return {projectId:id,revision:head.revision,source:head.format,input:'explicit-commands' as const,
      exact:true,...inspectCad(commands,stepBase64,selection,intersection)};
  }
  /** Exact CAD is revision metadata, not a second mutable store. Both the v1
   * project snapshot and the v2 ModelDocument metadata carry the same
   * optional value; revision allocation remains owned by the existing format. */
  private exactCadWriteHead(id:string,expectedRevision:number,
    expectedFormat?:'v1'|'v2'):ExactCadWriteHead{
    const head=this.activeHead(id);
    if(expectedFormat!==undefined&&head.format!==expectedFormat)
      throw new ConflictError(head.revision);
    this.requireRevision(head.revision,expectedRevision);
    return head.format==='v1'?{format:'v1',revision:head.revision,project:head.project}:
      {format:'v2',revision:head.revision,branch:head.branch};
  }
  private persistExactCad(id:string,head:ExactCadWriteHead,
    snapshot:ExactCadSnapshot|null,source:string){
    // exactCadView returns a UI projection. Persist the validated source value,
    // never the projection with per-revision download paths.
    const stored=snapshot===null?null:parseExactCadSnapshot(snapshot);
    if(head.format==='v1'){
      const project={...head.project,revision:head.revision+1,
        updatedAt:new Date().toISOString(),
        ...afterRevisionCommit(head.project,head.revision)};
      if(stored===null)delete project.exactCad;
      else project.exactCad=stored;
      const saved=this.publishLegacy(project,source);
      return exactCadView(id,saved.revision,'v1',saved.exactCad??null);
    }
    const candidate=structuredClone(head.branch);
    if(stored===null)delete candidate.document.metadata.exactCad;
    else candidate.document.metadata.exactCad=stored;
    const saved=this.publishNative(id,'v2',head.revision,candidate,source);
    return exactCadView(id,saved.document.metadata.revision,'v2',
      saved.document.metadata.exactCad??null);
  }
  exactCadGet(id:string,revision?:number){
    const head=this.activeHead(id);
    const project=revision===undefined?this.get(id):this.getVersion(id,revision);
    return exactCadView(id,project.revision,head.format,project.exactCad??null);
  }
  async exactCadSet(id:string,baseRevision:number,document:CadDocument){
    const initial=this.exactCadWriteHead(id,baseRevision);
    const stored=await replayExactCadDocument(document);
    // Replay yields to the kernel process. Re-read the same authoritative
    // format and revision before saving, so a concurrent commit is a conflict.
    const current=this.exactCadWriteHead(id,baseRevision,initial.format);
    return this.persistExactCad(id,current,stored,'exact-cad-set');
  }
  async exactCadPatch(id:string,baseRevision:number,patch:CadParameterPatch){
    const initial=this.exactCadWriteHead(id,baseRevision);
    const existing=initial.format==='v1'?initial.project.exactCad:
      initial.branch.document.metadata.exactCad;
    if(!existing)
      throw new ExactCadError('exact_cad_not_found','当前项目修订没有精确 CAD 文档',404);
    const document=patchExactCadDocument(parseExactCadSnapshot(existing).document,patch);
    const stored=await replayExactCadDocument(document);
    const current=this.exactCadWriteHead(id,baseRevision,initial.format);
    return this.persistExactCad(id,current,stored,'exact-cad-patch');
  }
  exactCadClear(id:string,baseRevision:number){
    const initial=this.exactCadWriteHead(id,baseRevision);
    const current=this.exactCadWriteHead(id,baseRevision,initial.format);
    const existing=current.format==='v1'?current.project.exactCad:
      current.branch.document.metadata.exactCad;
    if(!existing)
      throw new ExactCadError('exact_cad_not_found','当前项目修订没有精确 CAD 文档',404);
    return this.persistExactCad(id,current,null,'exact-cad-clear');
  }
  async exactCadStep(id:string,revision:number,outputId:string){
    const project=this.getVersion(id,revision);
    const snapshot=project.exactCad;
    if(!snapshot)
      throw new ExactCadError('exact_cad_not_found','此项目修订没有精确 CAD 文档',404);
    return replayExactCadStep(id,revision,outputId,snapshot);
  }
  async exactCadMesh(id:string,revision:number,outputId:string){
    const project=this.getVersion(id,revision);
    const snapshot=project.exactCad;
    if(!snapshot)
      throw new ExactCadError('exact_cad_not_found','此项目修订没有精确 CAD 文档',404);
    return replayExactCadMesh(id,revision,outputId,snapshot);
  }
  private renderHeadMesh(head:ReturnType<ModraService['activeHead']>){
    return head.format==='v2'?this.renderNative(head.branch).mesh:this.render(head.project).mesh;
  }
  export(id:string,format:ExportFormat,selected?:ExportComponent){
    return this.exportCurrent(id,format,selected).buffer;
  }
  exportCurrent(id:string,format:ExportFormat,selected?:ExportComponent,revision?:number,expectedDigest?:string){
    const head=this.activeHead(id);
    this.requireRevision(head.revision,revision);
    const digest=this.headDigest(head);
    if(expectedDigest!==undefined&&expectedDigest!==digest)throw new ConflictError(head.revision);
    if(head.format==='v2'&&!selected)return {...this.exportNative(head.branch,format),digest};
    const project=head.format==='v2'?this.nativeAsProject(head.branch):head.project;
    if(selected){
      const object=project.objects.find(o=>o.id===selected.objectId);
      if(object?.kind!=='latticeTower'||!towerLayerKinds.includes(selected.component)){
        throw new Error('只能独立导出有效的建筑网架构件');
      }
      if(object.visible===false||(object.towerLayers?.[selected.component]?.visible===false)){
        throw new Error('不可导出已隐藏的构件');
      }
      if(selected.floor!==undefined){
        if(selected.component!=='floors'||!Number.isInteger(selected.floor)||
          selected.floor<1||selected.floor>(object.tower?.floorCount??72)){
          throw new Error('楼层独立导出参数无效');
        }
        if(object.towerFloorOverrides?.[String(selected.floor)]?.visible===false){
          throw new Error('不可导出已隐藏的楼层');
        }
      }
    }
    const rendered=this.render(project);
    if(!rendered.quality.valid)throw new Error('导出失败：模型拓扑质量不符合要求');
    return {revision:project.revision,digest,buffer:exportMesh(rendered.mesh,format,selected)};
  }
  // Read a committed snapshot in the requested store, never through the active
  // primary pointer. A dropped/recreated native fork may reuse revision numbers.
  private readSnapshot(id:string,source:'v1'|'v2',revision:number){
    const native=source==='v2'?this.instanceRepo.readVersion(id,revision):undefined;
    const project=native?this.nativeAsProject(native):this.repo.getVersion(id,revision);
    if(project.id!==id||project.revision!==revision)throw new Error('历史快照与指定项目或版本不符');
    const digest=createHash('sha256').update(JSON.stringify(native??project)).digest('hex');
    return {native,project,digest};
  }
  private historicalMesh({native,project}:ReturnType<ModraService['readSnapshot']>){
    this.checkEstimatedComplexity(project);
    // Do not call render(project): it also publishes latest-rebuild diagnostics.
    const result=native?(this.nativeTemplates.render(native)??this.instanceCache.render(project)):
      this.meshCache.render(project);
    if(!result.quality.valid)throw new Error('历史版本导出失败：模型拓扑质量不符合要求');
    return result.mesh;
  }
  compareVersions(id:string,input:ComparisonInput){
    const args=validateComparison(input);
    const before=this.readSnapshot(id,args.source,args.fromRevision);
    const after=args.toRevision===args.fromRevision?before:this.readSnapshot(id,args.source,args.toRevision);
    return compareSnapshots(args,before,after);
  }
  describeVersionExport(id:string,source:'v1'|'v2',revision:number){
    const snapshot=this.readSnapshot(id,source,revision);
    this.historicalMesh(snapshot);
    return {projectId:id,source,revision,digest:snapshot.digest};
  }
  exportVersion(id:string,source:'v1'|'v2',revision:number,format:'glb'|'obj'|'stl',expectedDigest?:string){
    const snapshot=this.readSnapshot(id,source,revision);
    if(expectedDigest!==undefined&&expectedDigest!==snapshot.digest)return null;
    return exportMesh(this.historicalMesh(snapshot),format);
  }
  inspect(id:string){
    const project=this.get(id);
    const mesh=this.mesh(id);
    const usedTools=new Set(project.objects.flatMap(o=>o.modifiers?.map(m=>m.toolId)??[]));
    return {projectId:id,revision:project.revision,groups:project.groups??[],
      brepShells:project.brepShells??[],
      dependencies:this.dependencies(id).edges,objects:project.objects.map(o=>({
      id:o.id,name:o.name,kind:o.kind,params:o.params,position:o.position,
      rotation:o.rotation,scale:o.scale,
      ...(o.kind==='latticeTower'?{
        tower:o.tower,
        towerTemplate:o.towerTemplate??'canton',
        towerLayers:o.towerLayers??{},
        towerFloorOverrides:o.towerFloorOverrides??{},
        components:towerLayerKinds.map(key=>{
          const parts=mesh.parts.filter(part=>part.ownerId===o.id&&part.component===key);
          const style=o.towerLayers?.[key]??towerLayerDefaults[key];
          return {key,name:towerLayerNames[key],visible:style.visible,
            color:style.color,opacity:style.opacity,
            triangles:parts.reduce((total,part)=>total+part.indices.length/3,0)};
        }),
        floors:Array.from({length:o.tower?.floorCount??72},(_,index)=>{
          const floor=index+1;
          const override=o.towerFloorOverrides?.[String(floor)]??{};
          const meshPart=mesh.parts.find(part=>part.ownerId===o.id&&part.floor===floor);
          return {floor,visible:override.visible!==false&&o.towerLayers?.floors?.visible!==false,
            ...override,triangles:meshPart?meshPart.indices.length/3:0};
        })
      }:{}),
      ...(['extrusion','profile','revolve','sweep'].includes(o.kind)?{
        sketch:o.sketch,sketchHoles:o.sketchHoles??[],
        sketchConstraints:o.sketchConstraints??[]} :{}),
      ...(o.path?{path:o.path}:{}),
      ...(o.sections?{sections:o.sections}:{}),
      ...(o.nurbsCurve?{
        nurbsCurve:o.nurbsCurve,
        parameterDomain:[o.nurbsCurve.knots[o.nurbsCurve.degree],
          o.nurbsCurve.knots[o.nurbsCurve.controls.length]]
      }:{}),
      ...(o.nurbsSurface?{
        nurbsSurface:o.nurbsSurface,
        topology:brepTopology(o.id,o.nurbsSurface),
        parameterDomain:{
          u:[o.nurbsSurface.knotsU[o.nurbsSurface.degreeU],
            o.nurbsSurface.knotsU[o.nurbsSurface.controls.length]],
          v:[o.nurbsSurface.knotsV[o.nurbsSurface.degreeV],
            o.nurbsSurface.knotsV[o.nurbsSurface.controls[0].length]]
        }
      }:{}),
      ...(o.profileRef?{profileRef:o.profileRef}:{}),
      ...(o.pathRef?{pathRef:o.pathRef}:{}),
      ...(o.loftRefs?{loftRefs:o.loftRefs}:{}),
      visible:o.visible,role:usedTools.has(o.id)?'boolean_tool':
        o.kind==='nurbsCurve'?'parametric_curve':
        o.kind==='nurbsSurface'?'parametric_surface':'solid',
      modifiers:o.modifiers??[]
    })),triangles:mesh.triangles,bounds:mesh.bounds,
      quality:this.quality(id).quality};
  }
  objectMesh(id:string,objectId:string){
    const project=this.get(id);
    const object=evaluateGeometry(project).find(item=>item.id===objectId);
    if(!object)throw new Error('对象不存在');
    const {profileRef:_,pathRef:__,loftRefs:___,...standalone}=object;
    return meshFor({...project,objects:[{...standalone,visible:true,modifiers:[]}]});
  }
  dependencies(id:string){
    const project=this.get(id);
    const graph=buildFeatureGraph(project);
    return {revision:graph.revision,
      nodes:graph.nodes.filter(node=>node.entity==='object')
        .map(({id,name,kind})=>({id,name,kind})),
      edges:graph.edges.filter(edge=>edge.role!=='surface')};
  }
  modelDocument(id:string,objectId?:string){
    const document=this.repo.primaryMode(id)==='v2'?
      this.instanceRepo.read(id).document:normalizeProject(this.repo.get(id));
    if(!objectId)return document;
    const scene=document.scene.find(node=>node.id===objectId);
    const geometry=document.geometry.find(item=>item.id===scene?.geometryId);
    if(!scene||!geometry)throw new Error('模型文档中不存在该对象');
    return {
      schemaVersion:document.schemaVersion,
      projectId:document.metadata.id,revision:document.metadata.revision,
      geometry,scene,
      features:{
        sources:document.features.sources.filter(source=>
          source.targetId===objectId||source.sourceId===objectId),
        booleans:document.features.booleans.filter(step=>
          step.targetId===objectId||step.toolId===objectId)
      },
      shells:document.shells?.filter(shell=>shell.objectIds.includes(objectId))??[]
    };
  }
  sceneHierarchy(id:string){
    return this.repo.primaryMode(id)==='v2'?
      this.nativeSceneHierarchy(id):buildSceneHierarchy(normalizeProject(this.repo.get(id)));
  }
  /** IFC references are a v1-only read-only attachment: the exact source bytes
   * and validated parser output sit in the project directory by content
   * digest, while the committed snapshot carries only immutable metadata. */
  private ifcReferenceProject(id:string,revision?:number){
    const head=this.activeHead(id);
    this.requireRevision(head.revision,revision);
    return head.format==='v2'?this.nativeAsProject(head.branch):head.project;
  }
  private findIfcReference(project:Project,referenceId:string){
    const reference=project.ifcReferences?.find(item=>item.id===referenceId);
    if(!reference)throw new Error('IFC 参考模型不存在');
    return reference;
  }
  ifcReferenceDetail(id:string,referenceId:string,revision:number|undefined,
    offset:number,limit:number):IfcReferenceDetail{
    if(!Number.isInteger(offset)||offset<0||!Number.isInteger(limit)||limit<1||limit>100)
      throw new Error('IFC 参考模型分页参数无效');
    const project=this.ifcReferenceProject(id,revision);
    const reference=this.findIfcReference(project,referenceId);
    const meta=readIfcReferenceMeta(this.repo.readIfcReferenceMeta(id,reference.digest),
      reference.digest,reference.byteLength);
    return {projectId:id,revision:project.revision,reference,spatial:meta.spatial,
      elements:{total:meta.elements.length,offset,
        items:meta.elements.slice(offset,offset+limit) as IfcReferenceDetail['elements']['items']}};
  }
  ifcReferenceMesh(id:string,referenceId:string,revision?:number){
    const project=this.ifcReferenceProject(id,revision);
    const reference=this.findIfcReference(project,referenceId);
    return readIfcReferenceMesh(this.repo.readIfcReferenceDocument(id,reference.digest),
      reference.id,reference.digest,reference.byteLength);
  }
  ifcReferenceSource(id:string,referenceId:string,revision?:number){
    const project=this.ifcReferenceProject(id,revision);
    const reference=this.findIfcReference(project,referenceId);
    return {reference,revision:project.revision,
      buffer:this.repo.readIfcReferenceSource(id,reference.digest,reference.byteLength)};
  }
  private ifcWriteHead(id:string,revision:number,format?:'v1'|'v2'){
    const head=this.activeHead(id);
    if(format!==undefined&&head.format!==format)throw new ConflictError(head.revision);
    this.requireRevision(head.revision,revision);
    return head;
  }
  private persistIfcReferences(id:string,head:ReturnType<ModraService['activeHead']>,
    references:IfcReferenceSummary[],source:string){
    if(head.format==='v2'){
      const candidate=structuredClone(head.branch);
      if(references.length)candidate.document.metadata.ifcReferences=references;
      else delete candidate.document.metadata.ifcReferences;
      return this.publishNative(id,'v2',head.revision,candidate,source).document.metadata.revision;
    }
    const candidate:Project={...head.project,revision:head.revision+1,
      updatedAt:new Date().toISOString(),...afterRevisionCommit(head.project,head.revision)};
    if(references.length)candidate.ifcReferences=references;
    else delete candidate.ifcReferences;
    return this.publishLegacy(candidate,source).revision;
  }
  async ifcImport(id:string,baseRevision:number,fileName:string|undefined,bytes:Uint8Array){
    if(!(bytes instanceof Uint8Array))throw new IfcImportError('ifc_import_invalid_body',
      'IFC 导入需要原始文件字节',400);
    const before=this.ifcWriteHead(id,baseRevision);
    const parsed=await parseIfcBytes(bytes);
    const head=this.ifcWriteHead(id,baseRevision,before.format);
    const references=(head.format==='v2'?head.branch.document.metadata:head.project).ifcReferences??[];
    const digest=parsed.summary.digest;
    if(references.some(item=>item.digest===digest))
      throw new IfcImportError('ifc_reference_duplicate','该 IFC 文件内容已附加为参考模型',409);
    if(references.length>=16)
      throw new IfcImportError('ifc_reference_limit','每个项目最多附加 16 个 IFC 参考模型',409);
    const reference:IfcReferenceSummary={id:crypto.randomUUID(),fileName:safeIfcFileName(fileName,digest),
      importedAt:new Date().toISOString(),...parsed.summary};
    this.repo.saveIfcReference(id,digest,Buffer.from(bytes),parsed.document,parsed.metaDocument);
    const revision=this.persistIfcReferences(id,head,[...references,reference],'ifc-import');
    return {projectId:id,revision,reference};
  }
  async ifcEdit(id:string,baseRevision:number,referenceId:string,operations:IfcEditOperation[]){
    const before=this.ifcWriteHead(id,baseRevision);
    const original=this.findIfcReference(this.ifcReferenceProject(id,baseRevision),referenceId);
    const source=this.repo.readIfcReferenceSource(id,original.digest,original.byteLength);
    const {bytes,parsed}=await editIfcBytes(source,operations);
    const head=this.ifcWriteHead(id,baseRevision,before.format);
    const references=(head.format==='v2'?head.branch.document.metadata:head.project).ifcReferences??[];
    if(references.find(item=>item.id===referenceId)?.digest!==original.digest)
      throw new ConflictError(head.revision);
    const digest=parsed.summary.digest;
    if(references.some(item=>item.id!==referenceId&&item.digest===digest))
      throw new IfcImportError('ifc_reference_duplicate','编辑结果与另一参考模型内容重复',409);
    const reference:IfcReferenceSummary={...original,...parsed.summary};
    this.repo.saveIfcReference(id,digest,Buffer.from(bytes),parsed.document,parsed.metaDocument);
    const revision=this.persistIfcReferences(id,head,references.map(item=>
      item.id===referenceId?reference:item),'ifc-reference-edit');
    return {projectId:id,revision,reference};
  }
  ifcRemoveReference(id:string,baseRevision:number,referenceId:string){
    const head=this.ifcWriteHead(id,baseRevision);
    const references=(head.format==='v2'?head.branch.document.metadata:head.project).ifcReferences??[];
    if(!references.some(item=>item.id===referenceId))throw new Error('IFC 参考模型不存在');
    const revision=this.persistIfcReferences(id,head,references.filter(item=>item.id!==referenceId),
      'ifc-reference-remove');
    return {projectId:id,revision,removed:true};
  }
  migrateRevisionV2(id:string,revision:number){
    return this.repo.migrateVersionV2(id,revision);
  }
  readMigrationV2(id:string,revision:number){
    return this.repo.readVersionV2(id,revision);
  }
  rollbackMigrationV2(id:string,revision:number){
    return this.repo.rollbackVersionV2(id,revision);
  }
  featureGraph(id:string,changedIds:string[]=[]){
    return this.headFeatureGraph(this.activeHead(id),changedIds);
  }
  private headFeatureGraph(head:ReturnType<ModraService['activeHead']>,changedIds:string[]=[]){
    const graph=head.format==='v2'?buildFeatureGraphFromDocument(head.branch.document):
      buildFeatureGraph(head.project);
    return {...graph,impact:changedIds.length?affectedFeatures(graph,changedIds):null};
  }
  /** One revision-bound workbench read: every projection below is derived from
   * the same head, and the expensive mesh stays deferred to its own
   * revision-bound read. A stale `revision` is a 409, never another snapshot.
   */
  workbenchSnapshot(id:string,revision?:number):WorkbenchSnapshot{
    const head=this.activeHead(id);
    this.requireRevision(head.revision,revision);
    if(head.format==='v2')
      return {projectId:id,format:'v2',revision:head.revision,
        legacyRevision:head.project.revision,project:this.nativeAsProject(head.branch),
        versions:null,geometryStatus:null,featureGraph:null,meshDeferred:true};
    return {projectId:id,format:'v1',revision:head.revision,
      legacyRevision:head.project.revision,project:head.project,
      versions:this.headVersions(head),geometryStatus:this.headQuality(head),
      featureGraph:this.headFeatureGraph(head),meshDeferred:true};
  }
  featureRebuildPlan(id:string,fromRevision:number){
    if(this.repo.primaryMode(id)==='v2')
      throw new Error('v2 主格式请使用原生几何影响分析，旧版重建计划不可跨格式比较');
    const current=this.repo.get(id);
    const before=this.repo.getVersion(id,fromRevision);
    return {revision:current.revision,fromRevision,
      ...planFeatureRebuild(before,current)};
  }
  previewMesh(id:string,previewId:string){
    this.sweep();
    const preview=this.previews.get(previewId);
    if(!preview||preview.projectId!==id)throw new Error('预览不存在或已过期');
    const current=this.writableLegacyHead(id);
    this.requireRevision(current.revision,preview.baseRevision);
    return preview.mesh;
  }
  cancelPreview(id:string,previewId:string){
    const preview=this.previews.get(previewId);
    if(preview?.projectId===id)this.previews.delete(previewId);
  }
  private discardPreviews(projectId:string){
    for(const [id,preview] of this.previews)if(preview.projectId===projectId)this.previews.delete(id);
  }
  private sweep(){
    for(const [id,p] of this.previews)if(Date.now()-p.createdAt>1200000)this.previews.delete(id);
  }
}

export class ConflictError extends Error{
  constructor(readonly actualRevision:number){
    super('项目版本已变化，请重新加载后操作');
    this.name='ConflictError';
  }
}
