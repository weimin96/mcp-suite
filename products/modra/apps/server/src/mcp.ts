import {operationsSchema} from './ifc-editor.js';
import {artifactPath,svgView,tileSize,type ProjectArtifact} from './artifact-contract.js';
import {cadCommands,cadStepInput,cadSelector,cadIntersection} from './cad-kernel.js';
import {GeometryUnavailableError} from './geometry-capability.js';
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {StreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import type {Request,Response} from 'express';
import {z} from 'zod';
import {
  booleanOperations,createObject,createTowerFromTemplate,exactCadStepPath,placeNewObject,
  primitiveKinds,towerLayerKinds,towerTemplateIds,towerTemplates,versionExportPath
} from '@modra/shared';
import {commandSchema,objectSchema,towerFloorOverridesSchema,towerLayersSchema,towerSchema} from './domain.js';
import type {ScopedModraService} from './worker-commands.js';
import {describeAgentContract,modelExecuteInput} from './model-execute.js';
import {instanceCommandsSchema} from './native-instances.js';
import {comparisonInput,validateComparison} from './version-comparison.js';
import {IFC_MCP_BASE64_MAX} from './ifc-import.js';
import type {RuntimeMonitor} from './monitor.js';
import {workContract,workVersionContract} from './work-contract.js';
import type {ProductShareService} from './share-service.js';
import type {CadDocument,CadParameterPatch} from '@modra/cad-features';

const jsonResult=(data:ToolValue):CallToolResult=>({
  content:[{type:'text' as const,text:JSON.stringify(data)}]
});
type ToolValue=unknown;
export type ShareToolContext={product:ProductShareService;request:Request};

const compactTools=new Set(['project_list','project_create','model_execute','model_agent_inspect',
  'model_validate','model_describe']);
export function mcpServer(service:ScopedModraService,monitor?:RuntimeMonitor,shareContext?:ShareToolContext,
  compact=false,openWorkbench?:()=>string){
  const server=new McpServer({name:'modra',version:'0.1.0'});
  const tool=<T extends Record<string,z.ZodTypeAny>>(name:string,description:string,inputSchema:T,handler:(args:z.infer<z.ZodObject<T>>)=>ToolValue|Promise<ToolValue>)=>{
    if(compact&&!compactTools.has(name)&&name!=='open_workbench')return;
    const shape:Record<string,z.ZodTypeAny>=inputSchema;
    server.registerTool(name,{description,inputSchema:shape},async (args):Promise<CallToolResult>=>{
      const values=args as z.infer<z.ZodObject<T>>;
      const projectId=typeof (values as {projectId?:unknown}).projectId==='string'?
        (values as {projectId:string}).projectId:undefined;
      const finish=monitor?.beginTool(service.spaceId,{label:name,projectId});
      try{
        const result=await handler(values);
        const response=jsonResult(result);
        const resultValue=result&&typeof result==='object'?result as Record<string,unknown>:null;
        const baseRevision=typeof (values as {baseRevision?:unknown}).baseRevision==='number'?
          (values as {baseRevision:number}).baseRevision:
          typeof resultValue?.baseRevision==='number'?resultValue.baseRevision:undefined;
        if(projectId&&typeof resultValue?.previewId==='string'&&baseRevision!==undefined)
          monitor?.recordPreview(service.spaceId,projectId,resultValue.previewId,baseRevision);
        else if(projectId&&baseRevision!==undefined&&typeof resultValue?.revision==='number'&&
          resultValue.revision>baseRevision)
          monitor?.clearPreview(service.spaceId,projectId);
        finish?.(true);
        return response;
      }catch(error){
        finish?.(false);
        return {isError:true,content:[{type:'text' as const,text:error instanceof Error?error.message:String(error)}],
          ...(error instanceof GeometryUnavailableError?{structuredContent:{code:error.code}}:{})};
      }
    });
  };
  const projectId=z.string().uuid().describe('项目 UUID');
  const revision=z.number().int().positive().describe('预期项目版本号，用于检测并发冲突');
  const commandsResult=async(projectId:string,baseRevision:number,commands:unknown[],preview:boolean)=>{
    if(preview){
      const p=await service.preview(projectId,baseRevision,commands);
      return {previewId:p.previewId,triangles:p.mesh.triangles,bounds:p.mesh.bounds};
    }
    const p=await service.commit(projectId,baseRevision,'mcp',{commands});
    return {projectId,revision:p.revision,objects:p.objects.length};
  };
  if(openWorkbench)tool('open_workbench','打开当前授权空间的 Modra 建模工作台（一次性应用入口）',{},()=>({viewerUrl:openWorkbench()}));
  tool('project_list','列出全部可用建模项目',{},async()=>
    (await service.list()).map(p=>({id:p.id,name:p.name,revision:p.revision,updatedAt:p.updatedAt})));
  tool('project_create','创建参数化 3D 项目，初始包含一个立方体',{name:z.string().min(1).max(120).default('未命名项目')},
    ({name})=>service.create(name));
  tool('project_get','读取项目结构、参数、对象 ID 和当前版本',{projectId},({projectId})=>service.get(projectId));
  tool('work_list','列出当前资源空间中的全部作品。作品 ID 就是项目 ID；新会话可由此重新发现作品，无需依赖之前的聊天记录',{},
    async()=>(await service.list()).map(project=>workContract(project,service.spaceId)));
  tool('work_get','读取作品元数据、当前版本和项目结构。workId 与项目 ID 相同，headRevision 是可直接继续的最新版本',{
    workId:z.string().uuid().describe('作品 ID（等于项目 ID）')
  },async({workId})=>{
    const project=await service.get(workId);
    const versions=await service.versions(workId);
    const head=versions.find(item=>item.revision===project.revision);
    return {work:workContract(project,service.spaceId),version:workVersionContract(project,head),project,versions};
  });
  tool('work_open','按作品 ID 和已保存版本号重新打开固定 revision 的项目快照；不会切换到其他版本，也不会修改当前项目',{
    workId:z.string().uuid().describe('作品 ID（等于项目 ID）'),
    revision:z.number().int().positive().describe('已保存的项目版本号')
  },async({workId,revision})=>{
    const head=await service.get(workId);
    const project=await service.getVersion(workId,revision);
    const versions=await service.versions(workId);
    return {work:workContract(head,service.spaceId),version:workVersionContract(project,
      versions.find(item=>item.revision===revision)),project};
  });
  if(!openWorkbench)tool('work_share_create','为固定项目 revision 创建匿名只读分享链接。快照独立于项目后续修改；明文 token 只在本次响应返回一次，不写入日志',{
    workId:z.string().uuid().describe('作品 ID（等于项目 ID）'),
    revision:z.number().int().positive().optional().describe('要分享的已保存版本，默认当前版本'),
    title:z.string().trim().min(1).max(120).optional(),
    expiresAt:z.string().max(40).nullable().optional()
  },async({workId,revision,title,expiresAt})=>{
    if(!shareContext)throw new Error('分享服务未配置');
    return shareContext.product.create(service,workId,{revision,title,expiresAt},shareContext.request);
  });
  tool('model_primary_status','查询项目当前权威模型格式与当前版本。v2 激活后，原生实例分支为唯一可写模型；旧 v1 快照保留',{
    projectId
  },({projectId})=>service.primaryStatus(projectId));
  tool('model_primary_activate_v2','在验证来源版本和几何质量后显式切换为原生 v2 主格式。旧 v1 保留只读，不会丢失共享实例',{
    projectId,legacyRevision:revision,nativeRevision:revision
  },({projectId,legacyRevision,nativeRevision})=>
    service.activatePrimaryV2(projectId,legacyRevision,nativeRevision));
  tool('model_primary_rollback_v1','显式恢复 v1 为主格式，保留全部 v2 快照和历史。切换前须确认 v2 新改动不会显示在旧版编辑器中',{
    projectId,nativeRevision:revision
  },({projectId,nativeRevision})=>
    service.rollbackPrimaryV1(projectId,nativeRevision));
  tool('model_legacy_snapshot','只读查询原始 v1 历史快照，即使 v2 已成为主格式也不会投影成 v2；用于迁移校验和回退审计',{
    projectId,revision
  },({projectId,revision})=>service.legacyVersion(projectId,revision));
  tool('tower_template_list','列出内置建筑概念模板及可配置参数（不依赖外部模型）',
    {},()=>towerTemplates.map(({id,name,description,tower})=>({id,name,description,tower})));
  tool('model_inspect','查询模型对象、三角面数量与尺寸包围盒',{projectId},({projectId})=>service.inspect(projectId));
  tool('model_dependency_graph','获取参数化特征引用及布尔依赖的有向图',{
    projectId
  },({projectId})=>service.dependencies(projectId));
  tool('model_feature_graph','查看项目完整参数化特征 DAG、稳定布尔特征 ID、共享几何来源、B-rep 壳体依赖和确定性重建顺序；可指定 changedIds 获取传递影响范围',{
    projectId,changedIds:z.array(z.string().uuid()).max(200).optional()
  },({projectId,changedIds})=>service.featureGraph(projectId,changedIds??[]));
  tool('model_feature_rebuild_plan','比较某一历史版本与当前版本，返回变化源、受影响几何对象、壳体及布尔特征 ID。不会修改项目',{
    projectId,fromRevision:z.number().int().positive()
  },({projectId,fromRevision})=>service.featureRebuildPlan(projectId,fromRevision));
  tool('model_document_inspect','按 Geometry Definition、Feature Definition、Scene Node 三层查看内部模型文档 v2；这是兼容旧项目快照的只读视图。可指定 objectId 仅返回该对象和相关特征。不会更改或升级磁盘存储格式',{
    projectId,objectId:z.string().uuid().optional()
  },({projectId,objectId})=>service.modelDocument(projectId,objectId));
  tool('model_scene_hierarchy','查看对象、逻辑分组、布尔工具所有者和 B-rep 壳体引用的场景层级；当前坐标为绝对值，尚不支持持久化共享几何实例或组级层次变换',{
    projectId
  },({projectId})=>service.sceneHierarchy(projectId));
  tool('model_native_branch_create','从当前 v1 项目显式创建独立持久化的 v2 原生实例分支，不修改旧项目或其历史；分支拥有独立版本号',{
    projectId
  },({projectId})=>service.nativeCreate(projectId));
  tool('model_native_branch_inspect','读取持久化 v2 原生实例文档，检查多个场景对象是否共享单个几何定义',{
    projectId
  },({projectId})=>service.nativeRead(projectId));
  tool('model_native_commands','在原生 v2 分支中原子执行实例创建、独立场景变换、共享几何更新、显式解除共享或实例删除。Profile/Path/Loft 实例保持源引用；Boolean 目标实例复制独立工具节点与特征步骤，当前仅支持平移、不支持独立旋转/缩放；带分支版本比较并保存历史，不影响 v1 项目',{
    projectId,baseRevision:revision,commands:instanceCommandsSchema
  },({projectId,baseRevision,commands})=>service.nativeCommit(projectId,baseRevision,commands));
  tool('model_native_scene_hierarchy','查询 v2 原生实例的实际 geometryId 共享关系、分组和布尔工具逻辑层级',{
    projectId
  },({projectId})=>service.nativeSceneHierarchy(projectId));
  tool('model_native_feature_graph','查询原生 v2 分支中按独立场景实例 ID 表示的源、布尔和 B-rep 特征依赖',{
    projectId
  },({projectId})=>service.nativeFeatureGraph(projectId));
  tool('model_native_geometry_impact','查询某个共享 Geometry Definition 的所有场景实例及其下游 Profile/Path/Loft/Boolean/B-rep 依赖，返回按拓扑顺序排列的保守重建范围；只读，不修改文档',{
    projectId,geometryId:z.string().uuid()
  },({projectId,geometryId})=>service.nativeGeometryImpact(projectId,geometryId));
  tool('model_native_mesh_status','实时生成 v2 实例分支的完整可见网格，返回版本、三角面、质量与缓存命中信息',{
    projectId
  },async({projectId})=>{
    const result=await service.nativeMesh(projectId);
    return {revision:result.revision,triangles:result.mesh.triangles,
      bounds:result.mesh.bounds,parts:result.mesh.parts.map(part=>({
        id:part.id,name:part.name,color:part.color,triangles:part.indices.length/3
      })),quality:result.quality,stats:result.stats};
  });
  tool('model_native_export','按原生 v2 分支当前版本导出所有可见实例的 GLB/OBJ/STL；仅验证质量合格时返回下载路径',{
    projectId,format:z.enum(['glb','obj','stl'])
  },async({projectId,format})=>{
    const result=await service.nativeExport(projectId,format);
    return {projectId,revision:result.revision,format,
      downloadPath:'/api/projects/'+projectId+'/native-instances/export?format='+format+
        '&revision='+result.revision};
  });
  tool('model_native_branch_history','分页查询持久化原生实例分支历史，只读取轻量元数据，不加载全部模型快照',{
    projectId,offset:z.number().int().min(0).default(0),
    limit:z.number().int().min(1).max(100).default(50)
  },({projectId,offset,limit})=>service.nativeHistory(projectId,offset,limit));
  tool('model_native_branch_restore','将原生实例分支的历史版本恢复为一个新的修订号，不修改已有历史或旧项目',{
    projectId,baseRevision:revision,targetRevision:revision
  },({projectId,baseRevision,targetRevision})=>
    service.nativeRestore(projectId,baseRevision,targetRevision));
  tool('model_native_branch_undo','撤销原生 v2 实例分支的上一项提交，生成新版本并保留可重做历史；不修改 v1 项目',{
    projectId,baseRevision:revision
  },({projectId,baseRevision})=>service.nativeTravel(projectId,baseRevision,'undo'));
  tool('model_native_branch_redo','重做原生 v2 实例分支撤销的提交，生成新版本；不修改 v1 项目',{
    projectId,baseRevision:revision
  },({projectId,baseRevision})=>service.nativeTravel(projectId,baseRevision,'redo'));
  tool('model_migration_v2_create','显式生成指定已提交历史版本的 v2 模型文档旁路文件；逐项校验摘要及无损还原，不替换原始项目快照或当前版本',{
    projectId,revision:z.number().int().positive()
  },({projectId,revision})=>service.migrateRevisionV2(projectId,revision));
  tool('model_migration_v2_check','校验指定版本的 v2 迁移旁路文件是否与原始已提交快照完全匹配',{
    projectId,revision:z.number().int().positive()
  },({projectId,revision})=>service.readMigrationV2(projectId,revision));
  tool('model_migration_v2_rollback','显式删除指定版本的 v2 迁移旁路文件，不修改原始项目与历史版本',{
    projectId,revision:z.number().int().positive()
  },({projectId,revision})=>service.rollbackMigrationV2(projectId,revision));
  tool('model_geometry_quality','获取拓扑质量报告、异常对象定位与增量网格缓存命中统计',{
    projectId
  },({projectId})=>service.quality(projectId));
  tool('model_nurbs_evaluate','使用 Rust f64 有理 B 样条内核在原始节点参数域对曲线/曲面求值，返回局部坐标（不是三角网格采样）',{
    projectId,objectId:z.string().uuid(),u:z.number().finite(),
    v:z.number().finite().optional()
  },({projectId,objectId,u,v})=>service.nurbsPoint(projectId,objectId,u,v));
  tool('model_brep_topology','查看 NURBS 曲面开放壳的面、修剪环、定向边和顶点关系及稳定标识。尚不支持实体拓扑缝合',{
    projectId,objectId:z.string().uuid()
  },({projectId,objectId})=>service.brep(projectId,objectId));
  tool('model_brep_sewing','对已保存的 B-rep 壳体重新计算 Rust f64 世界坐标边界采样，报告跨曲面共享边、开放边、非流形、方向及 G0/G1 近似连续性。闭合候选不是实体有效性保证',{
    projectId,shellId:z.string().uuid()
  },({projectId,shellId})=>service.brepShell(projectId,shellId));
  tool('model_brep_shell_topology','构建 NURBS 壳体的统一面-环-半边-共享边-顶点拓扑图，报告顶点流形性、Euler 示性数和实体候选几何验证；不会修改源曲面或焊接网格',{
    projectId,shellId:z.string().uuid()
  },({projectId,shellId})=>service.brepShellTopology(projectId,shellId));
  tool('model_brep_shell_export','使用 Rust f64 NURBS 内核按共享边约束生成支持凹轮廓和内孔的曲面网格，内部自适应细分；仅在整体网格封闭、流形、有向体积为正且自交检查完成并通过时提供 GLB/OBJ/STL 下载链接。不会修改原始项目',{
    projectId,shellId:z.string().uuid(),format:z.enum(['glb','obj','stl'])
  },async({projectId,shellId,format})=>{
    const summary=await service.brepShellMeshSummary(projectId,shellId);
    return {...summary,format,
      downloadPath:`/api/projects/${projectId}/brep-shells/${shellId}/export?format=${format}&revision=${summary.revision}`};
  });
  tool('model_brep_shell_create','创建由两个以上 NURBS 曲面构成的可持久化 B-rep 壳体分析组；不改变或焊接曲面原始几何',{
    projectId,baseRevision:revision,name:z.string().trim().min(1).max(80),
    objectIds:z.array(z.string().uuid()).min(2).max(16),
    tolerance:z.number().min(0.000001).max(1).default(0.001),
    preview:z.boolean().default(false)
  },({projectId,baseRevision,name,objectIds,tolerance,preview})=>{
    const shell={id:crypto.randomUUID(),name,objectIds,tolerance};
    return commandsResult(projectId,baseRevision,[{op:'shell_create',shell}],preview);
  });
  tool('model_brep_shell_update','更新 B-rep 壳体成员或世界空间缝合容差（mm），下次查询将重新评估最新曲面',{
    projectId,baseRevision:revision,shellId:z.string().uuid(),
    name:z.string().trim().min(1).max(80).optional(),
    tolerance:z.number().min(0.000001).max(1).optional(),
    objectIds:z.array(z.string().uuid()).min(2).max(16).optional(),
    preview:z.boolean().default(false)
  },({projectId,baseRevision,shellId,preview,...patch})=>
    commandsResult(projectId,baseRevision,[{op:'shell_update',id:shellId,patch}],preview));
  tool('model_brep_shell_remove','移除 B-rep 壳体分析组，不删除组内曲面',{
    projectId,baseRevision:revision,shellId:z.string().uuid(),
    preview:z.boolean().default(false)
  },({projectId,baseRevision,shellId,preview})=>
    commandsResult(projectId,baseRevision,[{op:'shell_remove',id:shellId}],preview));
  tool('model_add_primitive','创建基础实体、草图拉伸、NURBS 曲线/曲面，或可编辑建筑网架塔。NURBS 参数为 degree/knots/controls（曲线）及 degreeU/degreeV/knotsU/knotsV/controls（曲面），默认先预览',{
    projectId,baseRevision:revision,kind:z.enum(primitiveKinds),
    template:z.enum(towerTemplateIds).optional(),
    name:z.string().min(1).max(80).optional(),
    params:objectSchema.shape.params.partial().optional(),
    sketch:objectSchema.shape.sketch.optional(),
    sketchHoles:objectSchema.shape.sketchHoles.optional(),
    sketchConstraints:objectSchema.shape.sketchConstraints.optional(),
    path:objectSchema.shape.path.optional(),
    nurbsCurve:objectSchema.shape.nurbsCurve.optional(),
    nurbsSurface:objectSchema.shape.nurbsSurface.optional(),
    sections:objectSchema.shape.sections.optional(),
    profileRef:objectSchema.shape.profileRef.optional(),
    pathRef:objectSchema.shape.pathRef.optional(),
    loftRefs:objectSchema.shape.loftRefs.optional(),
    tower:towerSchema.partial().optional(),
    towerLayers:towerLayersSchema.optional(),
    towerFloorOverrides:towerFloorOverridesSchema.optional(),
    position:objectSchema.shape.position.optional(),
    preview:z.boolean().default(true)
  },async({projectId,baseRevision,kind,template,name,params,sketch,sketchHoles,sketchConstraints,path,sections,nurbsCurve,nurbsSurface,profileRef,pathRef,loftRefs,tower,towerLayers,towerFloorOverrides,position,preview})=>{
    if(template&&kind!=='latticeTower')throw new Error('建筑模板仅支持 latticeTower');
    const object=kind==='latticeTower'&&template?createTowerFromTemplate(template,name):createObject(kind,name);
    Object.assign(object.params,params??{});
    if(sketch)object.sketch=sketch;
    if(sketchHoles)object.sketchHoles=sketchHoles;
    if(sketchConstraints)object.sketchConstraints=sketchConstraints;
    if(path)object.path=path;
    if(nurbsCurve)object.nurbsCurve=nurbsCurve;
    if(nurbsSurface)object.nurbsSurface=nurbsSurface;
    if(sections)object.sections=sections;
    if(profileRef)object.profileRef=profileRef;
    if(pathRef)object.pathRef=pathRef;
    if(loftRefs)object.loftRefs=loftRefs;
    if(tower)object.tower={...object.tower!,...tower};
    if(towerLayers)object.towerLayers={...object.towerLayers,...towerLayers};
    if(towerFloorOverrides)object.towerFloorOverrides=towerFloorOverrides;
    if(position)object.position=position;
    else placeNewObject(object,(await service.get(projectId)).objects.length);
    const commands=[{op:'add' as const,object}];
    if(preview){
      const result=await service.preview(projectId,baseRevision,commands);
      return {previewId:result.previewId,object,triangles:result.mesh.triangles};
    }
    const project=await service.commit(projectId,baseRevision,'mcp',{commands});
    return {projectId,revision:project.revision,object};
  });
  tool('model_update_object','通过对象 ID 修改参数、位置、旋转或颜色。默认先预览',{
    projectId,baseRevision:revision,objectId:z.string().uuid(),
    name:z.string().min(1).max(80).optional(),
    params:objectSchema.shape.params.partial().optional(),
    sketch:objectSchema.shape.sketch.optional(),
    sketchHoles:objectSchema.shape.sketchHoles.optional(),
    sketchConstraints:objectSchema.shape.sketchConstraints.optional(),
    path:objectSchema.shape.path.optional(),
    nurbsCurve:objectSchema.shape.nurbsCurve.optional(),
    nurbsSurface:objectSchema.shape.nurbsSurface.optional(),
    sections:objectSchema.shape.sections.optional(),
    profileRef:objectSchema.shape.profileRef.nullable().optional(),
    pathRef:objectSchema.shape.pathRef.nullable().optional(),
    loftRefs:objectSchema.shape.loftRefs.nullable().optional(),
    tower:towerSchema.partial().optional(),
    towerLayers:towerLayersSchema.optional(),
    towerFloorOverrides:towerFloorOverridesSchema.optional(),
    position:objectSchema.shape.position.optional(),
    rotation:objectSchema.shape.rotation.optional(),
    scale:objectSchema.shape.scale.optional(),
    color:objectSchema.shape.color.optional(),
    visible:z.boolean().optional(),preview:z.boolean().default(true)
  },async({projectId,baseRevision,objectId,params,sketch,sketchHoles,sketchConstraints,path,sections,nurbsCurve,nurbsSurface,profileRef,pathRef,loftRefs,tower,towerLayers,towerFloorOverrides,preview,...patch})=>{
    const original=(await service.get(projectId)).objects.find(o=>o.id===objectId);
    if(!original)throw new Error('对象不存在');
    const values=Object.fromEntries(Object.entries(patch).filter(([,v])=>v!==undefined));
    if(!params&&!sketch&&!sketchHoles&&!sketchConstraints&&!path&&!sections&&!nurbsCurve&&!nurbsSurface&&profileRef===undefined&&pathRef===undefined&&loftRefs===undefined&&!tower&&!towerLayers&&!towerFloorOverrides&&Object.keys(values).length===0)throw new Error('至少提供一个需要修改的字段');
    const commands=[{op:'update' as const,id:objectId,patch:{
      ...values,...(params?{params:{...original.params,...params}}:{}),
      ...(sketch?{sketch}:{}),
      ...(sketchHoles?{sketchHoles}:{}),
      ...(sketchConstraints?{sketchConstraints}:{}),
      ...(path?{path}:{}),
      ...(nurbsCurve?{nurbsCurve}:{}),
      ...(nurbsSurface?{nurbsSurface}:{}),
      ...(sections?{sections}:{}),
      ...(profileRef!==undefined?{profileRef}:{}),
      ...(pathRef!==undefined?{pathRef}:{}),
      ...(loftRefs!==undefined?{loftRefs}:{}),
      ...(tower?{tower:{...original.tower,...tower}}:{}),
      ...(towerLayers?{towerLayers:{...original.towerLayers,...towerLayers}}:{}),
      ...(towerFloorOverrides?{towerFloorOverrides:{...original.towerFloorOverrides,...towerFloorOverrides}}:{})
    }}];
    if(preview){
      const result=await service.preview(projectId,baseRevision,commands);
      return {previewId:result.previewId,object:result.project.objects.find(o=>o.id===objectId),triangles:result.mesh.triangles};
    }
    const result=await service.commit(projectId,baseRevision,'mcp',{commands});
    return {projectId,revision:result.revision,object:result.objects.find(o=>o.id===objectId)};
  });
  tool('model_boolean','在目标对象上添加可编辑布尔特征。工具对象保留在项目中，但从最终渲染和导出中排除',{
    projectId,baseRevision:revision,
    targetId:z.string().uuid(),toolId:z.string().uuid(),
    operation:z.enum(booleanOperations),preview:z.boolean().default(true)
  },async({projectId,baseRevision,targetId,toolId,operation,preview})=>{
    const featureId=crypto.randomUUID();
    const commands=[{op:'add_boolean' as const,targetId,toolId,operation,featureId}];
    if(preview){
      const p=await service.preview(projectId,baseRevision,commands);
      return {previewId:p.previewId,featureId,triangles:p.mesh.triangles,bounds:p.mesh.bounds};
    }
    const result=await service.commit(projectId,baseRevision,'mcp',{commands});
    return {projectId,revision:result.revision,featureId};
  });
  tool('model_remove_boolean','从目标对象移除可编辑布尔特征',{
    projectId,baseRevision:revision,targetId:z.string().uuid(),featureId:z.string().uuid(),
    preview:z.boolean().default(true)
  },async({projectId,baseRevision,targetId,featureId,preview})=>{
    const commands=[{op:'remove_boolean' as const,targetId,featureId}];
    if(preview){
      const p=await service.preview(projectId,baseRevision,commands);
      return {previewId:p.previewId,triangles:p.mesh.triangles};
    }
    const result=await service.commit(projectId,baseRevision,'mcp',{commands});
    return {projectId,revision:result.revision};
  });
  tool('model_boolean_enable','保留布尔特征和工具对象，启用或停用其几何作用；禁用后原始工具和特征 ID 不变，支持历史恢复',{
    projectId,baseRevision:revision,targetId:z.string().uuid(),
    featureId:z.string().uuid(),enabled:z.boolean(),preview:z.boolean().default(false)
  },({projectId,baseRevision,targetId,featureId,enabled,preview})=>
    commandsResult(projectId,baseRevision,[{
      op:'set_boolean_enabled',targetId,featureId,enabled
    }],preview));
  tool('model_boolean_move','上移或下移目标对象的一个布尔特征，变更实际 CSG 求值顺序，稳定保留特征 ID',{
    projectId,baseRevision:revision,targetId:z.string().uuid(),
    featureId:z.string().uuid(),direction:z.enum(['up','down']),
    preview:z.boolean().default(false)
  },({projectId,baseRevision,targetId,featureId,direction,preview})=>
    commandsResult(projectId,baseRevision,[{
      op:'move_boolean_feature',targetId,featureId,direction
    }],preview));
  tool('model_array','沿指定 XYZ 步进复制对象。带布尔特征的对象会独立复制切割工具',{
    projectId,baseRevision:revision,objectId:z.string().uuid(),
    count:z.number().int().min(1).max(20),offset:objectSchema.shape.position,
    preview:z.boolean().default(true)
  },({projectId,baseRevision,objectId,count,offset,preview})=>
    commandsResult(projectId,baseRevision,[{op:'array',id:objectId,count,offset}],preview));
  tool('model_group_create','将多个普通对象组织成可整体平移的分组',{
    projectId,baseRevision:revision,name:z.string().trim().min(1).max(80),
    objectIds:z.array(z.string().uuid()).min(2).max(50),preview:z.boolean().default(true)
  },async({projectId,baseRevision,name,objectIds,preview})=>{
    const groupId=crypto.randomUUID();
    return {groupId,...await commandsResult(projectId,baseRevision,
      [{op:'group_create',id:groupId,name,objectIds}],preview)};
  });
  tool('model_group_move','整体平移分组，布尔切割工具同步移动',{
    projectId,baseRevision:revision,groupId:z.string().uuid(),offset:objectSchema.shape.position,
    preview:z.boolean().default(true)
  },({projectId,baseRevision,groupId,offset,preview})=>
    commandsResult(projectId,baseRevision,[{op:'group_move',id:groupId,offset}],preview));
  tool('model_group_remove','解除对象分组，不删除任何实体',{
    projectId,baseRevision:revision,groupId:z.string().uuid(),preview:z.boolean().default(true)
  },({projectId,baseRevision,groupId,preview})=>
    commandsResult(projectId,baseRevision,[{op:'group_remove',id:groupId}],preview));
  tool('model_execute','在当前权威格式中原子执行建模批次。选择器针对基准版本，新对象使用批次别名。默认预览，显式 commit 才持久化',{
    projectId,baseRevision:revision,...modelExecuteInput
  },({projectId,baseRevision,...input})=>service.agentExecute(projectId,baseRevision,input));
  tool('model_agent_inspect','分页读取权威版本和对象标识、名称、类型及世界坐标。v2 包含几何定义 ID',{
    projectId,offset:z.number().int().min(0).max(200).default(0),
    limit:z.number().int().min(1).max(100).default(30)
  },({projectId,offset,limit})=>service.agentInspect(projectId,offset,limit));
  tool('model_validate','检查当前权威模型的几何质量，可指定版本',{
    projectId,revision:revision.optional()
  },({projectId,revision})=>service.agentValidate(projectId,revision));
  tool('model_describe','查询批次操作、格式差异、对象选择器及限制',{},describeAgentContract);
  tool('model_preview','预演一组建模命令，进行几何校验，不会保存修改',{
    projectId,baseRevision:revision,commands:z.array(commandSchema).min(1).max(80)
  },async({projectId,baseRevision,commands})=>{
    const p=await service.preview(projectId,baseRevision,commands);
    return {previewId:p.previewId,baseRevision:p.baseRevision,objects:p.project.objects,triangles:p.mesh.triangles,bounds:p.mesh.bounds};
  });
  tool('model_commit','提交此前的建模预览；也可以直接提交结构化命令，必须带正确版本号',{
    projectId,baseRevision:revision,previewId:z.string().uuid().optional(),
    commands:z.array(commandSchema).min(1).max(80).optional()
  },async({projectId,baseRevision,previewId,commands})=>{
    const p=await service.commit(projectId,baseRevision,'mcp',{previewId,commands});
    return {projectId:p.id,revision:p.revision,objects:p.objects.length};
  });
  const artifactResult=async(projectId:string,artifact:ProjectArtifact)=>{
    const {buffer:_,...result}=await service.projectArtifact(projectId,artifact);
    return {...result,downloadPath:artifactPath(projectId,artifact,result)};
  };
  tool('model_render','生成权威已保存模型的四视图 PNG（俯视、正视、右视、轴测）并返回受版本保护的下载路径',{
    projectId,tileSize:tileSize.default(512)
  },({projectId,tileSize})=>artifactResult(projectId,{format:'png',tileSize}));
  tool('model_engineering_drawing','生成正交网格投影 SVG，标注投影外包尺寸（毫米），显示三角网格边线',{
    projectId,view:svgView.default('front')
  },({projectId,view})=>artifactResult(projectId,{format:'svg',view}));
  tool('model_export_3mf','导出权威已保存模型的 3MF 网格，单位为毫米，开口网格可作为曲面导出',{
    projectId
  },({projectId})=>artifactResult(projectId,{format:'3mf'}));
  tool('model_export_ifc','导出当前权威已保存模型的 IFC4 三角网格（毫米制 Z-up），返回受版本保护的下载路径',{
    projectId
  },({projectId})=>artifactResult(projectId,{format:'ifc'}));
  tool('model_ifc_import','将 IFC4 STEP 文件作为项目版本的只读参考模型附加：保存真实源字节、IfcOpenShell 剖分网格和属性/空间语义，不生成参数化对象。MCP 内联 Base64 上限约 1.1 MiB；更大的文件请使用 HTTP 上传',{
    projectId,baseRevision:revision,
    fileName:z.string().trim().min(1).max(160).optional(),
    contentBase64:z.string().min(1).max(IFC_MCP_BASE64_MAX)
      .regex(/^[A-Za-z0-9+/]+={0,2}$/,'IFC 内容必须是 Base64 数据')
  },async({projectId,baseRevision,fileName,contentBase64})=>{
    const result=await service.ifcImport(projectId,baseRevision,fileName,
      Buffer.from(contentBase64,'base64'));
    return {...result,downloadPath:'/api/projects/'+projectId+'/ifc-references/'+
      result.reference.id+'/source?revision='+result.revision};
  });
  tool('model_ifc_reference_inspect','分页读取 IFC 参考模型的空间树、构件、属性集、类型对象和数量；不返回顶点数组',{
    projectId,referenceId:z.string().uuid(),revision:revision.optional(),
    offset:z.number().int().min(0).default(0),
    limit:z.number().int().min(1).max(100).default(50)
  },({projectId,referenceId,revision,offset,limit})=>
    service.ifcReferenceDetail(projectId,referenceId,revision,offset,limit));
  tool('model_ifc_reference_source','返回 IFC 参考模型原始文件字节的受版本保护下载路径；不会重新序列化文件',{
    projectId,referenceId:z.string().uuid(),revision:revision.optional()
  },async({projectId,referenceId,revision})=>{
    const result=await service.ifcReferenceSource(projectId,referenceId,revision);
    return {reference:result.reference,revision:result.revision,byteLength:result.reference.byteLength,
      downloadPath:'/api/projects/'+projectId+'/ifc-references/'+result.reference.id+
        '/source?revision='+result.revision};
  });
  tool('model_ifc_reference_edit','修改 IFC 构件名称、描述、标记和已有标量属性；保持几何、实体身份及空间结构，并提交新版本',{
    projectId,baseRevision:revision,referenceId:z.string().uuid(),operations:operationsSchema
  },async({projectId,baseRevision,referenceId,operations})=>{
    const result=await service.ifcEdit(projectId,baseRevision,referenceId,operations);
    return {...result,downloadPath:'/api/projects/'+projectId+'/ifc-references/'+referenceId+
      '/source?revision='+result.revision};
  });
  tool('model_ifc_reference_remove','从项目当前版本移除 IFC 参考模型并提交新版本；历史版本和不可变源文件保留',{
    projectId,baseRevision:revision,referenceId:z.string().uuid()
  },({projectId,baseRevision,referenceId})=>
    service.ifcRemoveReference(projectId,baseRevision,referenceId));
  tool('model_clearance','分页计算可见对象的近似包围盒间隙（毫米）；重叠或接触仅指包围盒关系',{
    projectId,thresholdMm:z.number().nonnegative().default(0),
    offset:z.number().int().nonnegative().max(32640).default(0),
    limit:z.number().int().min(1).max(500).default(100)
  },({projectId,thresholdMm,offset,limit})=>service.projectClearance(projectId,thresholdMm,offset,limit));
  tool('model_cad_inspect','在独立 OCCT 8.0.2 会话中执行显式毫米制 Z-up 命令，支持精确属性、变换、最短距离、拓扑选择和相交体积',{
    projectId,commands:cadCommands,stepBase64:cadStepInput.optional(),
    selection:cadSelector.optional(),intersection:cadIntersection.optional()
  },({projectId,commands,stepBase64,selection,intersection})=>
    service.cadInspect(projectId,commands,stepBase64,selection,intersection));
  tool('model_export_step','从已保存项目精确导出方盒、球体、圆柱、圆锥、圆管、圆环及受支持的布尔结果，支持平移、正缩放和旋转。使用 OCCT 8.0.2 和毫米制 Z-up',{
    projectId,objectId:z.string().uuid()
  },({projectId,objectId})=>artifactResult(projectId,{format:'step',objectId}));
  const exactCadDocument=z.record(z.string(),z.unknown())
    .describe('有界精确 CAD 特征文档 v1（mm、Z-up），由现有编译器完整校验');
  const exactCadPatch=z.record(z.string(),z.unknown())
    .describe('类型化参数补丁：kind、featureId、params；不能修改 ID 或特征类型');
  tool('model_exact_cad_get','读取当前或指定项目修订绑定的精确 CAD 特征文档、真实 OCCT 输出体积/面积/包围盒和拓扑计数。普通参数化网格不在此响应中',{
    projectId,revision:revision.optional()
  },({projectId,revision})=>service.exactCadGet(projectId,revision));
  tool('model_exact_cad_set','用完整精确 CAD 特征文档替换项目修订绑定值。提交前在独立 OCCT 进程真实重放并测量；普通参数化网格、质量和 GLB/OBJ/STL 导出保持不变',{
    projectId,baseRevision:revision,document:exactCadDocument
  },({projectId,baseRevision,document})=>service.exactCadSet(projectId,baseRevision,
    document as unknown as CadDocument));
  tool('model_exact_cad_patch','按稳定 featureId 和 kind 应用类型化参数补丁，重新校验并真实重放精确 CAD 文档；不能修改 ID、kind 或引入悬空/循环依赖',{
    projectId,baseRevision:revision,patch:exactCadPatch
  },({projectId,baseRevision,patch})=>service.exactCadPatch(projectId,baseRevision,
    patch as unknown as CadParameterPatch));
  tool('model_exact_cad_clear','从项目新修订中移除精确 CAD 文档，不删除普通网格对象或历史版本',{
    projectId,baseRevision:revision
  },({projectId,baseRevision})=>service.exactCadClear(projectId,baseRevision));
  tool('model_exact_cad_step','按已提交修订和输出 ID 使用真实 OCCT 内核重新生成精确 STEP，返回受版本保护的下载路径；不会返回或伪造三角网格',{
    projectId,revision,outputId:z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
  },async({projectId,revision,outputId})=>{
    const result=await service.exactCadStep(projectId,revision,outputId);
    return {projectId,revision,outputId,featureId:result.featureId,
      byteLength:result.buffer.byteLength,
      downloadPath:exactCadStepPath(projectId,revision,outputId)};
  });
  tool('model_export','导出项目 GLB、OBJ 或 STL，也可指定 objectId + component 单独导出建筑构件',{
    projectId,format:z.enum(['glb','obj','stl']),
    objectId:z.string().uuid().optional(),
    component:z.enum(towerLayerKinds).optional(),
    floor:z.number().int().min(1).max(120).optional()
  },async({projectId,format,objectId,component,floor})=>{
    if(Boolean(component)!==Boolean(objectId))throw new Error('独立导出必须同时提供 objectId 与 component');
    if(floor!==undefined&&component!=='floors')throw new Error('仅楼层构件支持 floor 参数');
    const {revision,digest}=await service.exportCurrent(projectId,format,objectId&&component?{objectId,component,floor}:undefined);
    const query=new URLSearchParams({format});
    if(objectId&&component){query.set('objectId',objectId);query.set('component',component);}
    if(floor!==undefined)query.set('floor',String(floor));
    query.set('revision',String(revision));
    query.set('digest',digest);
    return {projectId,revision,format,downloadPath:`/api/projects/${projectId}/export?${query}`};
  });
  tool('model_version_compare','只读比较两个已保存版本的场景对象（新增、删除、字段变化），非完整项目或网格差异。v2 先用 model_native_branch_history 获取两个 sha256。可通过 offset/limit 分页。',{
    projectId,...comparisonInput
  },async({projectId,...input})=>{
    const result=await service.compareVersions(projectId,validateComparison(input));
    if(!result)throw new Error('历史快照已经变化，请刷新历史记录');
    return result;
  });
  tool('model_version_export','只读导出指定历史版本的完整模型，不恢复项目。v1 为旧版历史，v2 为原生实例分支历史；同一版本号可以指向不同模型。',{
    projectId,source:z.enum(['v1','v2']),revision:z.number().int().positive().describe('要导出的已保存版本号，不是当前版本号'),format:z.enum(['glb','obj','stl'])
  },async({projectId,source,revision,format})=>{
    const snapshot=await service.describeVersionExport(projectId,source,revision);
    return {...snapshot,format,downloadPath:versionExportPath(projectId,revision,format,{source,digest:snapshot.digest})};
  });
  tool('project_history','读取已保存的模型版本历史',{projectId},
    ({projectId})=>service.versions(projectId));
  tool('project_undo','撤销最后一次提交并保存新版本',{projectId,baseRevision:revision},
    async({projectId,baseRevision})=>{
      const p=await service.travel(projectId,baseRevision,'undo');
      return {projectId,revision:p.revision,objects:p.objects.length};
    });
  tool('project_redo','重做最近一次撤销并保存新版本',{projectId,baseRevision:revision},
    async({projectId,baseRevision})=>{
      const p=await service.travel(projectId,baseRevision,'redo');
      return {projectId,revision:p.revision,objects:p.objects.length};
    });
  return server;
}

// SDK-provided Streamable HTTP transport; no custom JSON-RPC implementation.
// Stateless requests share the durable project store, not protocol sessions.
export async function handleMcp(service:ScopedModraService,req:Request,res:Response,monitor?:RuntimeMonitor,shareContext?:ShareToolContext,openWorkbench?:()=>string){
  const compact=req.body?.method==='tools/list'&&req.get('x-modra-tool-profile')==='compact';
  const server=mcpServer(service,monitor,shareContext,compact,openWorkbench);
  const transport=new StreamableHTTPServerTransport({
    sessionIdGenerator:undefined,
    enableJsonResponse:true
  });
  res.once('close',()=>{void transport.close();void server.close();});
  try{
    await server.connect(transport);
    await transport.handleRequest(req,res,req.body);
  }catch(error){
    console.error('MCP request failed',error);
    if(!res.headersSent)res.status(500).json({jsonrpc:'2.0',error:{code:-32603,message:'MCP 服务内部错误'},id:null});
  }
}
