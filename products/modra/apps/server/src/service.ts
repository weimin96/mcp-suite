import {EventEmitter} from 'node:events';
import {createHash} from 'node:crypto';
import {
  towerLayerDefaults,towerLayerKinds,towerLayerNames,
  type MeshQualityReport,type MeshResult,type Project,type TowerLayerKind
} from '@modra/shared';
import {applyCommands,newProject,verifyProject} from './domain.js';
import {evaluateNurbs,exportMesh,kernelSignature,meshFor} from './kernel.js';
import {dependencyIds,evaluateGeometry} from './geometry-dependencies.js';
import {buildFeatureGraph,buildFeatureGraphFromDocument,affectedFeatures,planFeatureRebuild} from './feature-graph.js';
import {normalizeProject} from './model-document.js';
import {buildSceneHierarchy} from './scene-hierarchy.js';
import {MeshCache,type MeshEvaluationStats} from './mesh-cache.js';
import {NativeTemplateCache} from './native-template-cache.js';
import {brepTopology} from './brep-topology.js';
import {inspectShell,prepareShellMesh} from './brep-shell.js';
import {ProjectRepository} from './repository.js';
import {NativeInstanceRepository} from './native-instance-repository.js';
import {applyInstanceCommands,instanceCommandsSchema} from './native-instances.js';
import {materializeSharedObjects} from './model-document.js';
import type {InstanceCommand,InstanceBranch} from '@modra/shared';
import {compareSnapshots,validateComparison,type ComparisonInput} from './version-comparison.js';
import {afterRevisionCommit,planRevisionTravel} from './version-travel.js';

type Preview={id:string;projectId:string;baseRevision:number;candidate:Project;mesh:MeshResult;createdAt:number};

export class ModraService {
  readonly changes=new EventEmitter();
  readonly previews=new Map<string,Preview>();
  readonly meshCache=new MeshCache();
  readonly instanceCache=new MeshCache();
  readonly nativeTemplates=new NativeTemplateCache();
  readonly instanceRepo:NativeInstanceRepository;
  private latest=new Map<string,{
    stats:MeshEvaluationStats;revision:number;quality:MeshQualityReport;signature:string
  }>();
  private lastRebuild=new Map<string,{objectIds:string[];revision:number}>();
  constructor(readonly repo=new ProjectRepository()){
    this.instanceRepo=new NativeInstanceRepository(repo.root);
  }
  primaryStatus(id:string){
    const format=this.repo.primaryMode(id);
    const legacyRevision=this.repo.get(id).revision;
    if(format==='v1')return {projectId:id,format,revision:legacyRevision,legacyRevision};
    const branch=this.instanceRepo.read(id);
    if(branch.sourceRevision!==legacyRevision)
      throw new Error('v2 权威分支来源版本与旧项目不一致');
    return {projectId:id,format,revision:branch.document.metadata.revision,legacyRevision};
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
    const result=this.primaryStatus(id);
    this.changes.emit(id,{...result,source:'primary-activate'});
    this.changes.emit(id+':native',{...result,source:'primary-activate'});
    return result;
  }
  rollbackPrimaryV1(id:string,expectedNativeRevision:number){
    const status=this.primaryStatus(id);
    if(status.format!=='v2')throw new Error('项目未启用 v2 主格式');
    if(status.revision!==expectedNativeRevision)throw new ConflictError(status.revision);
    this.repo.rollbackPrimaryV1(id);
    const result=this.primaryStatus(id);
    this.changes.emit(id,{...result,source:'primary-rollback'});
    this.changes.emit(id+':native',{...result,source:'primary-rollback'});
    return result;
  }
  private legacyWritable(id:string){
    if(this.repo.primaryMode(id)==='v2')
      throw new Error('该项目正在使用 v2 主格式，请在原生实例工作台修改；旧版编辑操作已禁用');
  }
  private notifyNativeChange(id:string,revision:number,source:string){
    const event={projectId:id,revision,source};
    this.changes.emit(id+':native',event);
    if(this.repo.primaryMode(id)==='v2')
      this.changes.emit(id,{...event,format:'v2'});
  }
  nativeCreate(id:string){
    const branch=this.instanceRepo.create(this.repo.get(id));
    this.notifyNativeChange(id,branch.document.metadata.revision,'create');
    return branch;
  }
  nativeRead(id:string){return this.instanceRepo.read(id);}
  nativeHistory(id:string,offset=0,limit=50){
    return this.instanceRepo.history(id,offset,limit);
  }
  nativeCommit(id:string,revision:number,commands:InstanceCommand[]){
    const original=this.instanceRepo.read(id);
    if(original.document.metadata.revision!==revision)
      throw new ConflictError(original.document.metadata.revision);
    const next=applyInstanceCommands(original,instanceCommandsSchema.parse(commands));
    // Verify the resulting shape before publishing the branch head; failed
    // preview and quality checks must never advance the durable revision.
    const projected=this.nativeAsProject(next);
    this.checkEstimatedComplexity(projected);
    const rendered=this.nativeTemplates.render(next)??this.instanceCache.render(projected);
    this.checkRenderedQuality(rendered.mesh,rendered.quality);
    const committed=this.instanceRepo.commit(id,revision,next,'instance-commands');
    this.notifyNativeChange(id,committed.document.metadata.revision,'instance-commands');
    return committed;
  }
  nativeRestore(id:string,revision:number,targetRevision:number){
    const current=this.instanceRepo.read(id);
    if(current.document.metadata.revision!==revision)
      throw new ConflictError(current.document.metadata.revision);
    const target=this.instanceRepo.readVersion(id,targetRevision);
    const projected=this.nativeAsProject(target);
    this.checkEstimatedComplexity(projected);
    const result=this.nativeTemplates.render(target)??this.instanceCache.render(projected);
    this.checkRenderedQuality(result.mesh,result.quality);
    const committed=this.instanceRepo.restore(id,revision,targetRevision);
    this.notifyNativeChange(id,committed.document.metadata.revision,'restore');
    return committed;
  }
  nativeTravel(id:string,revision:number,direction:'undo'|'redo'){
    const current=this.instanceRepo.read(id);
    if(current.document.metadata.revision!==revision)
      throw new ConflictError(current.document.metadata.revision);
    const {targetRevision}=planRevisionTravel(current.history??{},revision,direction);
    const target=this.instanceRepo.readVersion(id,targetRevision);
    const projected=this.nativeAsProject(target);
    this.checkEstimatedComplexity(projected);
    const rendered=this.nativeTemplates.render(target)??this.instanceCache.render(projected);
    this.checkRenderedQuality(rendered.mesh,rendered.quality);
    const committed=this.instanceRepo.travel(id,revision,direction);
    this.notifyNativeChange(id,committed.document.metadata.revision,direction);
    return committed;
  }
  nativeDrop(id:string,revision:number){
    this.legacyWritable(id);
    const current=this.instanceRepo.read(id);
    if(current.document.metadata.revision!==revision)
      throw new ConflictError(current.document.metadata.revision);
    this.instanceRepo.drop(id,revision);
    this.instanceCache.clear();
    this.nativeTemplates.clear();
    this.changes.emit(id+':native',{projectId:id,revision:0,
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
  nativeExportBrepShell(id:string,shellId:string,format:'glb'|'obj'|'stl'){
    return exportMesh(prepareShellMesh(this.nativeShellProject(id),shellId).mesh,format);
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
  nativeMesh(id:string){
    const branch=this.instanceRepo.read(id);
    const rendered=this.nativeTemplates.render(branch)??
      this.instanceCache.render(this.nativeAsProject(branch));
    return {revision:branch.document.metadata.revision,
      mesh:rendered.mesh,quality:rendered.quality,stats:rendered.stats};
  }
  nativeRenderPlan(id:string){
    const branch=this.instanceRepo.read(id);
    const compact=this.nativeTemplates.plan(branch);
    if(compact)return compact;
    const result=this.nativeMesh(id);
    return {
      revision:result.revision,mode:'legacy' as const,
      mesh:result.mesh,triangles:result.mesh.triangles,
      bounds:result.mesh.bounds,generatedTemplates:0,reusedTemplates:0
    };
  }
  nativeExport(id:string,format:'glb'|'obj'|'stl'){
    const rendered=this.nativeMesh(id);
    if(!rendered.quality.valid)
      throw new Error('原生实例导出失败：模型拓扑质量不符合要求');
    return {revision:rendered.revision,buffer:exportMesh(rendered.mesh,format)};
  }
  list(){return this.repo.list().map(project=>this.repo.primaryMode(project.id)==='v2'?
    this.nativeAsProject(this.instanceRepo.read(project.id)):project)
    .sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt));}
  get(id:string){return this.repo.primaryMode(id)==='v2'?
    this.nativeAsProject(this.instanceRepo.read(id)):this.repo.get(id);}
  versions(id:string){
    if(this.repo.primaryMode(id)==='v1')return this.repo.versions(id);
    const history=this.instanceRepo.history(id,0,100);
    // The native repository pages metadata, so large native histories need
    // only an inexpensive metadata walk, not hundreds of mesh snapshots.
    const items=[...history.items];
    for(let offset=items.length;offset<history.total;offset+=100)
      items.push(...this.instanceRepo.history(id,offset,100).items);
    return items.map(item=>({revision:item.revision,updatedAt:item.updatedAt,
      objectCount:item.sceneCount,source:item.source}));
  }
  getVersion(id:string,revision:number){
    return this.repo.primaryMode(id)==='v2'?
      this.nativeAsProject(this.instanceRepo.readVersion(id,revision)):
      this.repo.getVersion(id,revision);
  }
  legacyVersion(id:string,revision:number){return this.repo.getVersion(id,revision);}
  private geometrySignature(project:Project){
    return createHash('sha256').update(kernelSignature())
      .update(JSON.stringify(project.objects)).digest('hex');
  }
  private render(project:Project){
    const result=this.meshCache.render(project);
    this.latest.set(project.id,{
      revision:project.revision,stats:result.stats,quality:result.quality,
      signature:this.geometrySignature(project)
    });
    if(result.stats.generated.length){
      this.lastRebuild.set(project.id,{
        objectIds:result.stats.generated,revision:project.revision
      });
    }
    return result;
  }
  mesh(id:string){return this.repo.primaryMode(id)==='v2'?
    this.nativeMesh(id).mesh:this.render(this.repo.get(id)).mesh;}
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
  exportBrepShell(projectId:string,shellId:string,format:'glb'|'obj'|'stl'){
    const prepared=this.brepShellMesh(projectId,shellId);
    return exportMesh(prepared.mesh,format);
  }
  quality(id:string){
    if(this.repo.primaryMode(id)==='v2'){
      const result=this.nativeMesh(id);
      return {revision:result.revision,quality:result.quality,
        cache:{hits:this.instanceCache.counters.hits,misses:this.instanceCache.counters.misses,
          entries:this.instanceCache.size,bytes:this.instanceCache.usedBytes},
        latestEvaluation:{revision:result.revision,stats:result.stats},
        lastRebuild:{revision:result.revision,objectIds:result.stats.generated}};
    }
    const project=this.repo.get(id);
    let previous=this.latest.get(id);
    if(!previous||previous.revision!==project.revision||
      previous.signature!==this.geometrySignature(project)){
      this.render(project);
      previous=this.latest.get(id)!;
    }
    return {revision:project.revision,quality:previous.quality,
      cache:{...this.meshCache.counters,entries:this.meshCache.size,
        bytes:this.meshCache.usedBytes},
      latestEvaluation:{revision:previous.revision,stats:previous.stats},
      lastRebuild:this.lastRebuild.get(id)??null};
  }
  create(name?:string){
    if(name && (name.length>120 || !name.trim()))throw new Error('无效的项目名称');
    const project=newProject(name?.trim());
    this.verify(project);
    this.repo.save(project,'create');
    return project;
  }
  verify(project:Project):MeshResult{
    verifyProject(project);
    this.checkEstimatedComplexity(project);
    const {mesh,quality}=this.render(project);
    this.checkRenderedQuality(mesh,quality);
    return mesh;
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
  preview(id:string,revision:number,commands:unknown){
    this.legacyWritable(id);
    this.sweep();
    if(this.previews.size>=32)throw new Error('待提交的预览数量已达上限');
    const current=this.repo.get(id);
    if(current.revision!==revision)throw new ConflictError(current.revision);
    const candidate=applyCommands(current,commands);
    const mesh=this.verify(candidate);
    const entry:Preview={
      id:crypto.randomUUID(),projectId:id,baseRevision:revision,
      candidate,mesh,createdAt:Date.now()
    };
    this.previews.set(entry.id,entry);
    return {previewId:entry.id,baseRevision:revision,project:candidate,mesh};
  }
  commit(id:string,revision:number,source:string,options:{previewId?:string;commands?:unknown}){
    this.legacyWritable(id);
    const current=this.repo.get(id);
    if(current.revision!==revision)throw new ConflictError(current.revision);
    let candidate:Project;
    if(options.previewId){
      const preview=this.previews.get(options.previewId);
      if(!preview||preview.projectId!==id||preview.baseRevision!==revision||Date.now()-preview.createdAt>1200000)
        throw new Error('预览已过期，请重新生成');
      candidate=preview.candidate;
    } else if(options.commands){
      candidate=applyCommands(current,options.commands);
    } else throw new Error('缺少预览标识或建模命令');
    this.verify(candidate);
    candidate.revision=current.revision+1;
    candidate.updatedAt=new Date().toISOString();
    Object.assign(candidate,afterRevisionCommit(current,current.revision));
    this.repo.save(candidate,source);
    if(options.previewId)this.previews.delete(options.previewId);
    this.changes.emit(id,{projectId:id,revision:candidate.revision,source});
    return candidate;
  }
  restore(id:string,revision:number,targetRevision:number){
    this.legacyWritable(id);
    const current=this.repo.get(id);
    if(current.revision!==revision)throw new ConflictError(current.revision);
    const original=this.repo.getVersion(id,targetRevision);
    const next:Project={...original,id,revision:revision+1,createdAt:current.createdAt,
      updatedAt:new Date().toISOString(),
      ...afterRevisionCommit(current,revision)};
    this.verify(next);
    this.repo.save(next,'restore');
    this.changes.emit(id,{projectId:id,revision:next.revision,source:'restore'});
    return next;
  }
  travel(id:string,revision:number,direction:'undo'|'redo'):Project{
    this.legacyWritable(id);
    const current=this.repo.get(id);
    if(current.revision!==revision)throw new ConflictError(current.revision);
    const {targetRevision,...history}=planRevisionTravel(current,revision,direction);
    const original=this.repo.getVersion(id,targetRevision);
    const next:Project={...original,id,createdAt:current.createdAt,
      revision:revision+1,updatedAt:new Date().toISOString(),
      ...history};
    this.verify(next);
    this.repo.save(next,direction);
    this.changes.emit(id,{projectId:id,revision:next.revision,source:direction});
    return next;
  }
  export(id:string,format:'glb'|'obj'|'stl',
    selected?:{objectId:string;component:TowerLayerKind;floor?:number}){
    if(this.repo.primaryMode(id)==='v2'&&!selected)return this.nativeExport(id,format).buffer;
    const project=this.get(id);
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
    return exportMesh(rendered.mesh,format,selected);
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
    const graph=this.repo.primaryMode(id)==='v2'?
      this.nativeFeatureGraph(id):buildFeatureGraph(this.repo.get(id));
    return {...graph,impact:changedIds.length?affectedFeatures(graph,changedIds):null};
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
    const current=this.repo.get(id);
    if(current.revision!==preview.baseRevision)
      throw new ConflictError(current.revision);
    return preview.mesh;
  }
  cancelPreview(id:string,previewId:string){
    const preview=this.previews.get(previewId);
    if(preview?.projectId===id)this.previews.delete(previewId);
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
