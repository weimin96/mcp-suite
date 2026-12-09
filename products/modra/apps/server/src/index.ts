import express,{type ErrorRequestHandler} from 'express';
import {resolve} from 'node:path';
import {existsSync} from 'node:fs';
import {z,ZodError} from 'zod';
import {validateComparison} from './version-comparison.js';
import {ConflictError} from './service.js';
import {createRemoteService} from './remote-service.js';
import {handleMcp} from './mcp.js';
import {currentSpaceId,scopedEventName} from './request-context.js';
import {RuntimeMonitor} from './monitor.js';
import {encodeMeshBinary,towerLayerKinds} from '@modra/shared';

import {ControlError,readControlConfig} from '@mcp-suite/control-client';
import {asAsync,authorizePath} from './http-auth.js';
import {installManagedRuntime} from './managed-runtime.js';
import {installStandaloneManagement} from './standalone-management.js';

const app=express();
const host=process.env.HOST??'127.0.0.1';
const port=Number(process.env.PORT??3211);
const workerCount=Number(process.env.MODRA_WORKERS??2);
if(!Number.isInteger(workerCount)||workerCount<1||workerCount>16)
  throw new Error('MODRA_WORKERS 必须是 1–16 之间的整数');
const service=createRemoteService({workerCount,projectRoot:process.env.MODRA_PROJECT_ROOT});
const controlConfig=readControlConfig(process.env);
const monitor=new RuntimeMonitor();
app.disable('x-powered-by');
const startHeartbeat=controlConfig?installManagedRuntime(app,controlConfig):null;
if(!controlConfig)installStandaloneManagement(app,service,monitor,host);
const revisionSchema=z.number().int().positive();
const formats=z.enum(['glb','obj','stl']);
const projectId=(req:express.Request)=>z.string().uuid().parse(req.params.id);

app.get('/api/health',(_req,res)=>res.json({status:'ok',engine:'rust-modra-kernel',management:controlConfig?'central':'local'}));
app.get('/api/projects',asAsync(async(_req,res)=>res.json(await service.list())));
app.post('/api/projects',asAsync(async(req,res)=>res.status(201).json(await service.create(z.string().max(120).optional().parse(req.body?.name)))));
app.get('/api/projects/:id',asAsync(async(req,res)=>res.json(await service.get(projectId(req)))));
app.get('/api/projects/:id/primary-format',asAsync(async(req,res)=>
  res.json(await service.primaryStatus(projectId(req)))));
app.post('/api/projects/:id/primary-format/v2',asAsync(async(req,res)=>
  res.json(await service.activatePrimaryV2(projectId(req),
    revisionSchema.parse(req.body?.legacyRevision),
    revisionSchema.parse(req.body?.nativeRevision)))));
app.post('/api/projects/:id/primary-format/v1',asAsync(async(req,res)=>
  res.json(await service.rollbackPrimaryV1(projectId(req),
    revisionSchema.parse(req.body?.nativeRevision)))));
app.get('/api/projects/:id/legacy/versions/:revision',asAsync(async(req,res)=>
  res.json(await service.legacyVersion(projectId(req),
    revisionSchema.parse(z.coerce.number().parse(req.params.revision))))));
app.delete('/api/projects/:id',asAsync(async(req,res)=>{await service.deleteProject(projectId(req));res.status(204).end();}));
const expectedVersion=(req:express.Request)=>req.query.revision===undefined?
  undefined:revisionSchema.parse(z.coerce.number().parse(req.query.revision));
// A native v2 instance branch is an explicit fork from the current v1 project
// revision. Its versions and geometry are independent of project.json.
app.post('/api/projects/:id/native-instances',asAsync(async(req,res)=>
  res.status(201).json(await service.nativeCreate(projectId(req)))));
app.get('/api/projects/:id/native-instances',asAsync(async(req,res)=>
  res.json(await service.nativeRead(projectId(req)))));
app.post('/api/projects/:id/native-instances/commands',asAsync(async(req,res)=>{
  res.json(await service.nativeCommit(projectId(req),
    revisionSchema.parse(req.body?.baseRevision),req.body?.commands));
}));
app.post('/api/projects/:id/native-instances/restore',asAsync(async(req,res)=>{
  res.json(await service.nativeRestore(projectId(req),
    revisionSchema.parse(req.body?.baseRevision),
    revisionSchema.parse(req.body?.targetRevision)));
}));
for(const direction of ['undo','redo'] as const){
  app.post('/api/projects/:id/native-instances/'+direction,asAsync(async(req,res)=>{
    res.json(await service.nativeTravel(projectId(req),
      revisionSchema.parse(req.body?.baseRevision),direction));
  }));
}
app.delete('/api/projects/:id/native-instances',asAsync(async(req,res)=>{
  res.json(await service.nativeDrop(projectId(req),
    revisionSchema.parse(req.body?.baseRevision)));
}));
app.get('/api/projects/:id/native-instances/history',asAsync(async(req,res)=>{
  const offset=z.coerce.number().int().min(0).default(0).parse(req.query.offset);
  const limit=z.coerce.number().int().min(1).max(100).default(50).parse(req.query.limit);
  res.json(await service.nativeHistory(projectId(req),offset,limit));
}));
app.get('/api/projects/:id/native-instances/events',asAsync(async(req,res)=>{
  const id=projectId(req);
  const eventName=scopedEventName(currentSpaceId(),id+':native');
  await service.get(id);
  const nativeRevision=async()=>{
    try{return (await service.nativeRead(id)).document.metadata.revision;}
    catch(error){
      if(error instanceof Error&&error.message.includes('原生实例分支不存在'))return 0;
      throw error;
    }
  };
  await nativeRevision();
  if(res.writableEnded||res.destroyed)return;
  res.set({'Content-Type':'text/event-stream','Cache-Control':'no-store','Connection':'keep-alive'});
  res.flushHeaders();
  const listener=(event:unknown)=>res.write(
    `event: revision\ndata: ${JSON.stringify(event)}\n\n`);
  service.changes.on(eventName,listener);
  req.on('close',()=>service.changes.off(eventName,listener));
  // Read once more after attaching the listener so a commit in the
  // subscribe window is covered by either the event or this snapshot.
  try{
    const revision=await nativeRevision();
    if(res.writableEnded||res.destroyed)return;
    res.write(`event: revision\ndata: ${JSON.stringify({
      projectId:id,revision,source:'connect'
    })}\n\n`);
  }catch(error){
    service.changes.off(eventName,listener);
    if(res.writableEnded||res.destroyed)return;
    res.write(`event: error\ndata: ${JSON.stringify({
      error:error instanceof Error?error.message:'原生分支读取失败'
    })}\n\n`);
    res.end();
  }
}));
app.get('/api/projects/:id/native-instances/scene-hierarchy',asAsync(async(req,res)=>{
  const hierarchy=await service.nativeSceneHierarchy(projectId(req));
  const expected=expectedVersion(req);
  if(expected!==undefined&&hierarchy.revision!==expected)
    throw new ConflictError(hierarchy.revision);
  res.json(hierarchy);
}));
app.get('/api/projects/:id/native-instances/brep-shells/:shellId/sewing',asAsync(async(req,res)=>{
  const id=projectId(req),shellId=z.string().uuid().parse(req.params.shellId);
  const report=await service.nativeBrepShell(id,shellId);
  const revision=expectedVersion(req);
  if(revision!==undefined&&report.revision!==revision)
    throw new ConflictError(report.revision);
  res.set('Cache-Control','no-store').json(report);
}));
app.get('/api/projects/:id/native-instances/brep-shells/:shellId/mesh-status',asAsync(async(req,res)=>{
  const id=projectId(req),shellId=z.string().uuid().parse(req.params.shellId);
  const report=await service.nativeBrepShellMeshSummary(id,shellId);
  const revision=expectedVersion(req);
  if(revision!==undefined&&report.revision!==revision)
    throw new ConflictError(report.revision);
  res.set('Cache-Control','no-store').json(report);
}));
app.get('/api/projects/:id/native-instances/brep-shells/:shellId/export',asAsync(async(req,res)=>{
  const id=projectId(req),shellId=z.string().uuid().parse(req.params.shellId);
  const format=formats.parse(req.query.format);
  const revision=revisionSchema.parse(z.coerce.number().parse(req.query.revision));
  const current=await service.nativeRead(id);
  if(current.document.metadata.revision!==revision)
    throw new ConflictError(current.document.metadata.revision);
  const output=await service.nativeExportBrepShell(id,shellId,format);
  const latest=await service.nativeRead(id);
  if(latest.document.metadata.revision!==revision)
    throw new ConflictError(latest.document.metadata.revision);
  res.set({'Content-Type':{glb:'model/gltf-binary',obj:'text/plain; charset=utf-8',stl:'model/stl'}[format],
    'Cache-Control':'no-store',
    'Content-Disposition':`attachment; filename="native-shell-v${revision}-${shellId}.${format}"`});
  res.send(output);
}));
app.get('/api/projects/:id/native-instances/feature-graph',asAsync(async(req,res)=>{
  const graph=await service.nativeFeatureGraph(projectId(req));
  const expected=expectedVersion(req);
  if(expected!==undefined&&graph.revision!==expected)
    throw new ConflictError(graph.revision);
  res.json(graph);
}));
app.get('/api/projects/:id/native-instances/geometry-impact',asAsync(async(req,res)=>{
  const geometryId=z.string().uuid().parse(req.query.geometryId);
  const impact=await service.nativeGeometryImpact(projectId(req),geometryId);
  const expected=expectedVersion(req);
  if(expected!==undefined&&impact.revision!==expected)
    throw new ConflictError(impact.revision);
  res.json(impact);
}));
app.get('/api/projects/:id/native-instances/objects',asAsync(async(req,res)=>{
  // Ephemeral v1-shaped input for the Web/Three.js renderer only. These
  // expanded values are never written to the native branch snapshot.
  const result=await service.nativeObjects(projectId(req));
  const expected=expectedVersion(req);
  if(expected!==undefined&&result.revision!==expected)
    throw new ConflictError(result.revision);
  res.json(result);
}));
app.get('/api/projects/:id/native-instances/render-plan',asAsync(async(req,res)=>{
  const result=await service.nativeRenderPlan(projectId(req));
  const expected=expectedVersion(req);
  if(expected!==undefined&&result.revision!==expected)
    throw new ConflictError(result.revision);
  res.set('Cache-Control','no-store');
  res.json(result);
}));
app.get('/api/projects/:id/native-instances/mesh',asAsync(async(req,res)=>{
  const result=await service.nativeMesh(projectId(req));
  const expected=expectedVersion(req);
  if(expected!==undefined&&result.revision!==expected)
    throw new ConflictError(result.revision);
  res.json(result);
}));
app.get('/api/projects/:id/native-instances/mesh.bin',asAsync(async(req,res)=>{
  const result=await service.nativeMesh(projectId(req));
  const expected=expectedVersion(req);
  if(expected!==undefined&&result.revision!==expected)
    throw new ConflictError(result.revision);
  res.set({'Content-Type':'application/octet-stream','Cache-Control':'no-store'});
  res.send(Buffer.from(encodeMeshBinary(result.mesh)));
}));
app.get('/api/projects/:id/native-instances/export',asAsync(async(req,res)=>{
  const format=formats.parse(req.query.format);
  const result=await service.nativeExport(projectId(req),format);
  const expected=expectedVersion(req);
  if(expected!==undefined&&result.revision!==expected)
    throw new ConflictError(result.revision);
  res.set('Content-Type',{
    glb:'model/gltf-binary',obj:'text/plain; charset=utf-8',stl:'model/stl'
  }[format]);
  res.set('Content-Disposition',
    'attachment; filename="native-instances-v'+result.revision+'.'+format+'"');
  res.send(Buffer.from(result.buffer));
}));
const checkVersion=async(id:string,revision:number|undefined)=>{
  if(revision===undefined)return;
  const project=await service.get(id);
  if(project.revision!==revision)throw new ConflictError(project.revision);
};
app.get('/api/projects/:id/mesh',asAsync(async(req,res)=>{
  const id=projectId(req),revision=expectedVersion(req);
  const mesh=await service.mesh(id);
  await checkVersion(id,revision);
  res.json(mesh);
}));
app.get('/api/projects/:id/mesh.bin',asAsync(async(req,res)=>{
  const id=projectId(req),revision=expectedVersion(req);
  const mesh=await service.mesh(id);
  await checkVersion(id,revision);
  const binary=encodeMeshBinary(mesh);
  res.set({'Content-Type':'application/octet-stream','Cache-Control':'no-store'});
  res.send(Buffer.from(binary));
}));
app.get('/api/projects/:id/objects/:objectId/mesh',asAsync(async(req,res)=>
  res.json(await service.objectMesh(projectId(req),z.string().uuid().parse(req.params.objectId)))));
app.get('/api/projects/:id/inspect',asAsync(async(req,res)=>res.json(await service.inspect(projectId(req)))));
app.get('/api/projects/:id/dependencies',asAsync(async(req,res)=>
  res.json(await service.dependencies(projectId(req)))));
app.get('/api/projects/:id/scene-hierarchy',asAsync(async(req,res)=>{
  const id=projectId(req),hierarchy=await service.sceneHierarchy(id);
  const revision=expectedVersion(req);
  if(revision!==undefined&&hierarchy.revision!==revision)
    throw new ConflictError(hierarchy.revision);
  res.json(hierarchy);
}));
app.get('/api/projects/:id/model-document',asAsync(async(req,res)=>{
  const id=projectId(req),revision=expectedVersion(req);
  const objectId=req.query.objectId===undefined?undefined:
    z.string().uuid().parse(req.query.objectId);
  const document=await service.modelDocument(id,objectId);
  const actual='metadata' in document?document.metadata.revision:document.revision;
  if(revision!==undefined&&actual!==revision)throw new ConflictError(actual);
  res.json(document);
}));
// Explicit sidecar migration. The committed v1 head and historical snapshot
// remain authoritative; no implicit migration is performed during reads.
app.get('/api/projects/:id/versions/:revision/migration-v2',asAsync(async(req,res)=>
  res.json(await service.readMigrationV2(projectId(req),
    revisionSchema.parse(z.coerce.number().parse(req.params.revision))))));
app.post('/api/projects/:id/versions/:revision/migration-v2',asAsync(async(req,res)=>
  res.status(201).json(await service.migrateRevisionV2(projectId(req),
    revisionSchema.parse(z.coerce.number().parse(req.params.revision))))));
app.delete('/api/projects/:id/versions/:revision/migration-v2',asAsync(async(req,res)=>
  res.json(await service.rollbackMigrationV2(projectId(req),
    revisionSchema.parse(z.coerce.number().parse(req.params.revision))))));
app.get('/api/projects/:id/feature-graph',asAsync(async(req,res)=>{
  const id=projectId(req);
  const revision=expectedVersion(req);
  const changed=z.array(z.string().uuid()).max(200)
    .parse(req.query.changed===undefined?[]:
      (Array.isArray(req.query.changed)?req.query.changed:[req.query.changed]));
  const graph=await service.featureGraph(id,changed);
  if(revision!==undefined&&graph.revision!==revision)throw new ConflictError(graph.revision);
  res.json(graph);
}));
app.get('/api/projects/:id/feature-rebuild-plan',asAsync(async(req,res)=>{
  const id=projectId(req),from=revisionSchema.parse(z.coerce.number().parse(req.query.fromRevision));
  const plan=await service.featureRebuildPlan(id,from);
  const revision=expectedVersion(req);
  if(revision!==undefined&&plan.revision!==revision)throw new ConflictError(plan.revision);
  res.json(plan);
}));
app.get('/api/projects/:id/geometry-status',asAsync(async(req,res)=>{
  const id=projectId(req),result=await service.quality(id),revision=expectedVersion(req);
  if(revision!==undefined&&result.revision!==revision)
    throw new ConflictError(result.revision);
  await checkVersion(id,revision);
  res.json(result);
}));
app.get('/api/projects/:id/objects/:objectId/nurbs/evaluate',asAsync(async(req,res)=>{
  const u=z.coerce.number().finite().parse(req.query.u);
  const v=req.query.v===undefined?undefined:z.coerce.number().finite().parse(req.query.v);
  res.json(await service.nurbsPoint(projectId(req),
    z.string().uuid().parse(req.params.objectId),u,v));
}));
app.get('/api/projects/:id/objects/:objectId/brep',asAsync(async(req,res)=>
  res.json(await service.brep(projectId(req),z.string().uuid().parse(req.params.objectId)))));
app.get('/api/projects/:id/brep-shells/:shellId/sewing',asAsync(async(req,res)=>{
  res.json(await service.brepShell(projectId(req),z.string().uuid().parse(req.params.shellId)));
}));
app.get('/api/projects/:id/brep-shells/:shellId/topology',asAsync(async(req,res)=>{
  res.json(await service.brepShellTopology(projectId(req),z.string().uuid().parse(req.params.shellId)));
}));
app.get('/api/projects/:id/brep-shells/:shellId/mesh-status',asAsync(async(req,res)=>{
  const result=await service.brepShellMeshSummary(projectId(req),
    z.string().uuid().parse(req.params.shellId));
  res.set('Cache-Control','no-store').json(result);
}));
app.get('/api/projects/:id/brep-shells/:shellId/mesh.bin',asAsync(async(req,res)=>{
  const prepared=await service.brepShellMesh(projectId(req),
    z.string().uuid().parse(req.params.shellId));
  res.set({'Content-Type':'application/octet-stream','Cache-Control':'no-store'});
  res.send(Buffer.from(encodeMeshBinary(prepared.mesh)));
}));
app.get('/api/projects/:id/brep-shells/:shellId/export',asAsync(async(req,res)=>{
  const format=formats.parse(req.query.format);
  const requestedRevision=revisionSchema.parse(z.coerce.number().parse(req.query.revision));
  const projectIdValue=projectId(req);
  const shellId=z.string().uuid().parse(req.params.shellId);
  const project=await service.get(projectIdValue);
  if(project.revision!==requestedRevision)throw new ConflictError(project.revision);
  const output=await service.exportBrepShell(projectIdValue,shellId,format);
  const actual=await service.get(projectIdValue);
  if(actual.revision!==requestedRevision)throw new ConflictError(actual.revision);
  const type={glb:'model/gltf-binary',obj:'text/plain; charset=utf-8',stl:'model/stl'}[format];
  res.set({'Content-Type':type,'Cache-Control':'no-store',
    'Content-Disposition':`attachment; filename="shell-v${requestedRevision}-${shellId}.${format}"`});
  res.send(output);
}));
app.get('/api/projects/:id/versions',asAsync(async(req,res)=>res.json(await service.versions(projectId(req)))));
app.get('/api/projects/:id/versions/:revision',asAsync(async(req,res)=>
  res.json(await service.getVersion(projectId(req),Number(req.params.revision)))));
app.post('/api/projects/:id/preview',asAsync(async(req,res)=>{
  const id=projectId(req);
  const preview=await service.preview(id,revisionSchema.parse(req.body?.baseRevision),req.body?.commands);
  if(!controlConfig)monitor.recordPreview(currentSpaceId(),id,preview.previewId,preview.baseRevision);
  res.json({previewId:preview.previewId,baseRevision:preview.baseRevision,project:preview.project,
    triangles:preview.mesh.triangles,bounds:preview.mesh.bounds});
}));
app.get('/api/projects/:id/previews/:previewId/mesh.bin',asAsync(async(req,res)=>{
  const mesh=await service.previewMesh(projectId(req),z.string().uuid().parse(req.params.previewId));
  res.set({'Content-Type':'application/octet-stream','Cache-Control':'no-store'});
  res.send(Buffer.from(encodeMeshBinary(mesh)));
}));
app.delete('/api/projects/:id/previews/:previewId',asAsync(async(req,res)=>{
  await service.cancelPreview(projectId(req),z.string().uuid().parse(req.params.previewId));
  res.status(204).end();
}));
app.post('/api/projects/:id/commit',asAsync(async(req,res)=>res.json(await service.commit(
  projectId(req),revisionSchema.parse(req.body?.baseRevision),'web',
  {previewId:req.body?.previewId,commands:req.body?.commands}
))));
app.post('/api/projects/:id/restore',asAsync(async(req,res)=>res.json(await service.restore(
  projectId(req),revisionSchema.parse(req.body?.baseRevision),
  revisionSchema.parse(req.body?.targetRevision)
))));
app.post('/api/projects/:id/undo',asAsync(async(req,res)=>res.json(await service.travel(
  projectId(req),revisionSchema.parse(req.body?.baseRevision),'undo'
))));
app.post('/api/projects/:id/redo',asAsync(async(req,res)=>res.json(await service.travel(
  projectId(req),revisionSchema.parse(req.body?.baseRevision),'redo'
))));
app.get('/api/projects/:id/version-comparison',asAsync(async(req,res)=>{
  const numeric=(name:string)=>req.query[name]===undefined?undefined:
    Number(z.string().regex(/^\d+$/).parse(req.query[name]));
  const args=validateComparison({...req.query,fromRevision:numeric('fromRevision'),toRevision:numeric('toRevision'),
    offset:numeric('offset'),limit:numeric('limit')});
  res.set('Cache-Control','private, no-store');
  const result=await service.compareVersions(projectId(req),args);
  if(!result){res.status(409).json({error:'历史快照已经变化，请刷新历史记录'});return;}
  res.json(result);
}));
app.get('/api/projects/:id/versions/:revision/export',asAsync(async(req,res)=>{
  const id=projectId(req),revision=revisionSchema.parse(Number(req.params.revision));
  const format=formats.parse(req.query.format),source=z.enum(['v1','v2']).parse(req.query.source);
  const sha=z.string().regex(/^[a-f0-9]{64}$/);
  const digest=source==='v2'?sha.parse(req.query.digest):sha.optional().parse(req.query.digest);
  res.set('Cache-Control','private, no-store');
  const output=await service.exportVersion(id,source,revision,format,digest);
  if(output===null){res.status(409).json({error:'历史快照已经变化，请重新选择版本'});return;}
  res.set('Content-Type',{glb:'model/gltf-binary',obj:'text/plain; charset=utf-8',stl:'model/stl'}[format]);
  res.set('Content-Disposition',`attachment; filename="model-${source}-r${revision}.${format}"`);
  res.send(Buffer.from(output));
}));
app.get('/api/projects/:id/export',asAsync(async(req,res)=>{
  const format=formats.parse(req.query.format);
  const project=await service.get(projectId(req));
  const revision=expectedVersion(req);
  if(revision!==undefined&&revision!==project.revision)
    throw new ConflictError(project.revision);
  const selected=req.query.component===undefined?undefined:{
    objectId:z.string().uuid().parse(req.query.objectId),
    component:z.enum(towerLayerKinds).parse(req.query.component),
    floor:req.query.floor===undefined?undefined:z.coerce.number().int().positive().max(120).parse(req.query.floor)
  };
  const output=await service.export(project.id,format,selected);
  // Avoid handing an AI or a browser a mesh exported from a newer project
  // revision but labeled with the older project's version.
  await checkVersion(project.id,project.revision);
  const type={glb:'model/gltf-binary',obj:'text/plain; charset=utf-8',stl:'model/stl'}[format];
  res.set('Content-Type',type);
  res.set('Content-Disposition',`attachment; filename="model-v${project.revision}${selected?'-'+selected.component:''}${selected?.floor?'-F'+selected.floor:''}.${format}"`);
  res.send(output);
}));
app.get('/api/projects/:id/events',asAsync(async(req,res)=>{
  const project=await service.get(projectId(req));
  const eventName=scopedEventName(currentSpaceId(),project.id);
  if(res.writableEnded||res.destroyed)return;
  res.set({'Content-Type':'text/event-stream','Cache-Control':'no-store','Connection':'keep-alive'});
  res.flushHeaders();
  res.write(`event: revision\ndata: ${JSON.stringify({projectId:project.id,revision:project.revision,source:'connect'})}\n\n`);
  const listener=(event:unknown)=>res.write(`event: revision\ndata: ${JSON.stringify(event)}\n\n`);
  service.changes.on(eventName,listener);
  req.on('close',()=>service.changes.off(eventName,listener));
}));

app.post('/mcp',asAsync((req,res)=>handleMcp(service,req,res,controlConfig?undefined:monitor)));
app.get('/mcp',(_req,res)=>res.set('Allow','POST').status(405).send('Method Not Allowed'));
app.delete('/mcp',(_req,res)=>res.set('Allow','POST').status(405).send('Method Not Allowed'));

const webDist=resolve(process.cwd(),'../web/dist');
if(existsSync(webDist)){
  app.get('/admin/keys',(_req,res)=>res.sendFile('index.html',{root:webDist}));
  app.get('/admin/monitor',(_req,res)=>res.sendFile('index.html',{root:webDist}));
  app.use(express.static(webDist));
  app.get('/{*path}',(_req,res)=>res.sendFile(resolve(webDist,'index.html')));
}

const errorHandler:ErrorRequestHandler=(err,req,res,_next)=>{
  if(res.headersSent)return;
  if(err instanceof ControlError){res.set('Cache-Control','no-store').status(err.status)
    .json({error:err.status===503?'统一管理中心不可用':'访问密钥无效或无产品授权'});return;}
  if(req.path===authorizePath){res.status(err?.type==='entity.too.large'?413:err instanceof SyntaxError?400:500)
    .json({error:'授权请求失败'});return;}
  const status=err instanceof ConflictError?409:err instanceof ZodError?400:
    err instanceof Error&&(/不存在|找不到|尚未生成|没有需要回滚/.test(err.message))?404:400;
  res.status(status).json({error:err instanceof Error?err.message:'未知错误',
    ...(err instanceof ConflictError?{actualRevision:err.actualRevision}:{})});
};
app.use(errorHandler);

const server=app.listen(port,host,()=>{
  if(startHeartbeat)server.once('close',startHeartbeat());
  const address=server.address();
  console.log(`Modra API + MCP listening at http://${host}:${typeof address==='object'&&address?address.port:port}`);
});
