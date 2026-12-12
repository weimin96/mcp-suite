import {operationsSchema} from './ifc-editor.js';
import {artifactOptions,artifactTypes,headSource,snapshotDigest} from './artifact-contract.js';
import {GeometryUnavailableError} from './geometry-capability.js';
import {IfcImportError,IFC_IMPORT_MAX_BYTES} from './ifc-import.js';
import express,{type ErrorRequestHandler} from 'express';
import {randomBytes} from 'node:crypto';
import {resolve} from 'node:path';
import {existsSync} from 'node:fs';
import {z,ZodError} from 'zod';
import {validateSharePublicBase} from '@mcp-suite/share-contracts';
import {validateComparison} from './version-comparison.js';
import {ConflictError,type ProjectChange,type RevisionStream} from './service.js';
import {createRemoteService} from './remote-service.js';
import {handleMcp} from './mcp.js';
import {ExactCadError} from './exact-cad.js';
import {requestSpace} from './request-context.js';
import type {ScopedModraService} from './worker-commands.js';
import {RuntimeMonitor} from './monitor.js';
import {encodeMeshBinary,towerLayerKinds} from '@modra/shared';

import {ControlError,readControlConfig} from '@mcp-suite/control-client';
import {asAsync,authorizePath} from './http-auth.js';
import {nativeConfig,installNativeRuntime,nativeWorkbenchUrl} from './native-runtime.js';
import {installManagedRuntime} from './managed-runtime.js';
import {installStandaloneManagement} from './standalone-management.js';
import {ProductShareService} from './share-service.js';
import {installShareRoutes,sendShareError} from './share-routes.js';

const app=express();
const host=process.env.HOST??'127.0.0.1';
const port=Number(process.env.PORT??3211);
const workerCount=Number(process.env.MODRA_WORKERS??2);
if(!Number.isInteger(workerCount)||workerCount<1||workerCount>16)
  throw new Error('MODRA_WORKERS 必须是 1–16 之间的整数');
const sharePublicOrigin=(()=>{
  const raw=process.env.MODRA_PUBLIC_ORIGIN;
  if(!raw)return undefined;
  try{return validateSharePublicBase(raw);}
  catch{throw new Error('MODRA_PUBLIC_ORIGIN 必须是含协议且不含凭据、查询和片段的 HTTP(S) 公开地址');}
})();
const shareSessionSecret=(()=>{
  const secret=process.env.MODRA_SHARE_SESSION_SECRET??process.env.MODRA_SESSION_SECRET;
  if(secret!==undefined&&secret.length<24)throw new Error('MODRA_SHARE_SESSION_SECRET 至少需要 24 个字符');
  return secret??randomBytes(32).toString('hex');
})();
const native=nativeConfig(process.env);
const pool=createRemoteService({workerCount,projectRoot:native?.projectRoot??process.env.MODRA_PROJECT_ROOT});
const controlConfig=readControlConfig(process.env);
const shares=new ProductShareService(controlConfig,sharePublicOrigin);
const monitor=new RuntimeMonitor();
app.disable('x-powered-by');
const startHeartbeat=controlConfig?installManagedRuntime(app,controlConfig):null;
if(native)installNativeRuntime(app,native.secret);
else if(!controlConfig)installStandaloneManagement(app,pool,monitor,host);
const revisionSchema=z.number().int().positive();
const formats=z.enum(['glb','obj','stl']);
const projectId=(req:express.Request)=>z.string().uuid().parse(req.params.id);
const modelRoute=(handler:(service:ScopedModraService,req:express.Request,res:express.Response)=>unknown)=>
  asAsync((req,res)=>handler(pool.forSpace(requestSpace(res)),req,res));

app.get('/api/health',(_req,res)=>res.json({status:'ok',engine:'rust-modra-kernel',management:native?'native':controlConfig?'central':'local'}));
app.get('/api/projects',modelRoute(async(service,_req,res)=>res.json(await service.list())));
app.post('/api/projects',modelRoute(async(service,req,res)=>res.status(201).json(await service.create(z.string().max(120).optional().parse(req.body?.name)))));
app.get('/api/projects/:id',modelRoute(async(service,req,res)=>res.json(await service.get(projectId(req)))));
app.post('/api/projects/:id/share',modelRoute(async(service,req,res)=>{
  const revision=req.body?.revision===undefined?undefined:revisionSchema.parse(req.body.revision);
  const title=z.string().trim().min(1).max(120).optional().parse(req.body?.title);
  const expiresAt=z.string().max(40).nullable().optional().parse(req.body?.expiresAt);
  res.set('Cache-Control','no-store');
  try{res.status(201).json(await shares.create(service,projectId(req),{revision,title,expiresAt},req));}
  catch(error){if(!sendShareError(res,error))throw error;}
}));
app.get('/api/projects/:id/primary-format',modelRoute(async(service,req,res)=>
  res.json(await service.primaryStatus(projectId(req)))));
app.post('/api/projects/:id/primary-format/v2',modelRoute(async(service,req,res)=>
  res.json(await service.activatePrimaryV2(projectId(req),
    revisionSchema.parse(req.body?.legacyRevision),
    revisionSchema.parse(req.body?.nativeRevision)))));
app.post('/api/projects/:id/primary-format/v1',modelRoute(async(service,req,res)=>
  res.json(await service.rollbackPrimaryV1(projectId(req),
    revisionSchema.parse(req.body?.nativeRevision)))));
app.get('/api/projects/:id/legacy/versions/:revision',modelRoute(async(service,req,res)=>
  res.json(await service.legacyVersion(projectId(req),
    revisionSchema.parse(z.coerce.number().parse(req.params.revision))))));
app.delete('/api/projects/:id',modelRoute(async(service,req,res)=>{await service.deleteProject(projectId(req));res.status(204).end();}));
const expectedVersion=(req:express.Request)=>req.query.revision===undefined?
  undefined:revisionSchema.parse(z.coerce.number().parse(req.query.revision));
// One revision-bound workbench read: format, project, history, diagnostics and
// feature graph come from a single head. Only the mesh is deferred to
// `/mesh.bin?revision=`, which is served against the same revision.
app.get('/api/projects/:id/workbench',modelRoute(async(service,req,res)=>{
  const snapshot=await service.workbenchSnapshot(projectId(req),expectedVersion(req));
  res.set('Cache-Control','no-store').json(snapshot);
}));
// A native v2 instance branch is an explicit fork from the current v1 project
// revision. Its versions and geometry are independent of project.json.
app.post('/api/projects/:id/native-instances',modelRoute(async(service,req,res)=>
  res.status(201).json(await service.nativeCreate(projectId(req)))));
app.get('/api/projects/:id/native-instances',modelRoute(async(service,req,res)=>
  res.json(await service.nativeRead(projectId(req)))));
app.post('/api/projects/:id/native-instances/commands',modelRoute(async(service,req,res)=>{
  res.json(await service.nativeCommit(projectId(req),
    revisionSchema.parse(req.body?.baseRevision),req.body?.commands));
}));
app.post('/api/projects/:id/native-instances/restore',modelRoute(async(service,req,res)=>{
  res.json(await service.nativeRestore(projectId(req),
    revisionSchema.parse(req.body?.baseRevision),
    revisionSchema.parse(req.body?.targetRevision)));
}));
for(const direction of ['undo','redo'] as const){
  app.post('/api/projects/:id/native-instances/'+direction,modelRoute(async(service,req,res)=>{
    res.json(await service.nativeTravel(projectId(req),
      revisionSchema.parse(req.body?.baseRevision),direction));
  }));
}
app.delete('/api/projects/:id/native-instances',modelRoute(async(service,req,res)=>{
  res.json(await service.nativeDrop(projectId(req),
    revisionSchema.parse(req.body?.baseRevision)));
}));
app.get('/api/projects/:id/native-instances/history',modelRoute(async(service,req,res)=>{
  const offset=z.coerce.number().int().min(0).default(0).parse(req.query.offset);
  const limit=z.coerce.number().int().min(1).max(100).default(50).parse(req.query.limit);
  res.json(await service.nativeHistory(projectId(req),offset,limit));
}));
async function streamRevisions(service:ScopedModraService,req:express.Request,res:express.Response,stream:RevisionStream){
  const id=projectId(req);
  let initialized=false;
  const send=(event:ProjectChange)=>{
    if(res.writableEnded||res.destroyed)return;
    if(!res.write(`event: revision\ndata: ${JSON.stringify(event)}\n\n`))res.end();
  };
  const unsubscribe=service.subscribe(id,stream,event=>{if(initialized)send(event);});
  res.once('close',unsubscribe);
  try{
    // The read is queued on the same owner as writes. Events delivered before
    // its reply are reflected by this snapshot, including primary rollback.
    const snapshot=await service.revisionSnapshot(id,stream);
    if(res.writableEnded||res.destroyed){unsubscribe();return;}
    res.set({'Content-Type':'text/event-stream','Cache-Control':'no-store','Connection':'keep-alive'});
    res.flushHeaders();
    initialized=true;
    send(snapshot);
  }catch(error){
    unsubscribe();
    throw error;
  }
}
app.get('/api/projects/:id/native-instances/events',modelRoute((service,req,res)=>
  streamRevisions(service,req,res,'native')));
app.get('/api/projects/:id/native-instances/scene-hierarchy',modelRoute(async(service,req,res)=>{
  const hierarchy=await service.nativeSceneHierarchy(projectId(req));
  const expected=expectedVersion(req);
  if(expected!==undefined&&hierarchy.revision!==expected)
    throw new ConflictError(hierarchy.revision);
  res.json(hierarchy);
}));
app.get('/api/projects/:id/native-instances/brep-shells/:shellId/sewing',modelRoute(async(service,req,res)=>{
  const id=projectId(req),shellId=z.string().uuid().parse(req.params.shellId);
  const report=await service.nativeBrepShell(id,shellId);
  const revision=expectedVersion(req);
  if(revision!==undefined&&report.revision!==revision)
    throw new ConflictError(report.revision);
  res.set('Cache-Control','no-store').json(report);
}));
app.get('/api/projects/:id/native-instances/brep-shells/:shellId/mesh-status',modelRoute(async(service,req,res)=>{
  const id=projectId(req),shellId=z.string().uuid().parse(req.params.shellId);
  const report=await service.nativeBrepShellMeshSummary(id,shellId);
  const revision=expectedVersion(req);
  if(revision!==undefined&&report.revision!==revision)
    throw new ConflictError(report.revision);
  res.set('Cache-Control','no-store').json(report);
}));
app.get('/api/projects/:id/native-instances/brep-shells/:shellId/export',modelRoute(async(service,req,res)=>{
  const id=projectId(req),shellId=z.string().uuid().parse(req.params.shellId);
  const format=formats.parse(req.query.format);
  const revision=revisionSchema.parse(z.coerce.number().parse(req.query.revision));
  const output=await service.nativeExportBrepShell(id,shellId,format,revision);
  res.set({'Content-Type':{glb:'model/gltf-binary',obj:'text/plain; charset=utf-8',stl:'model/stl'}[format],
    'Cache-Control':'no-store',
    'Content-Disposition':`attachment; filename="native-shell-v${revision}-${shellId}.${format}"`});
  res.send(output);
}));
app.get('/api/projects/:id/native-instances/feature-graph',modelRoute(async(service,req,res)=>{
  const graph=await service.nativeFeatureGraph(projectId(req));
  const expected=expectedVersion(req);
  if(expected!==undefined&&graph.revision!==expected)
    throw new ConflictError(graph.revision);
  res.json(graph);
}));
app.get('/api/projects/:id/native-instances/geometry-impact',modelRoute(async(service,req,res)=>{
  const geometryId=z.string().uuid().parse(req.query.geometryId);
  const impact=await service.nativeGeometryImpact(projectId(req),geometryId);
  const expected=expectedVersion(req);
  if(expected!==undefined&&impact.revision!==expected)
    throw new ConflictError(impact.revision);
  res.json(impact);
}));
app.get('/api/projects/:id/native-instances/objects',modelRoute(async(service,req,res)=>{
  // Ephemeral v1-shaped input for the Web/Three.js renderer only. These
  // expanded values are never written to the native branch snapshot.
  const result=await service.nativeObjects(projectId(req));
  const expected=expectedVersion(req);
  if(expected!==undefined&&result.revision!==expected)
    throw new ConflictError(result.revision);
  res.json(result);
}));
app.get('/api/projects/:id/native-instances/render-plan',modelRoute(async(service,req,res)=>{
  const result=await service.nativeRenderPlan(projectId(req));
  const expected=expectedVersion(req);
  if(expected!==undefined&&result.revision!==expected)
    throw new ConflictError(result.revision);
  res.set('Cache-Control','no-store');
  res.json(result);
}));
app.get('/api/projects/:id/native-instances/mesh',modelRoute(async(service,req,res)=>{
  const result=await service.nativeMesh(projectId(req),expectedVersion(req));
  res.json(result);
}));
app.get('/api/projects/:id/native-instances/mesh.bin',modelRoute(async(service,req,res)=>{
  const result=await service.nativeMesh(projectId(req),expectedVersion(req));
  res.set({'Content-Type':'application/octet-stream','Cache-Control':'no-store'});
  res.send(Buffer.from(encodeMeshBinary(result.mesh)));
}));
app.get('/api/projects/:id/native-instances/export',modelRoute(async(service,req,res)=>{
  const format=formats.parse(req.query.format);
  const result=await service.nativeExport(projectId(req),format,expectedVersion(req));
  res.set('Content-Type',{
    glb:'model/gltf-binary',obj:'text/plain; charset=utf-8',stl:'model/stl'
  }[format]);
  res.set('Content-Disposition',
    'attachment; filename="native-instances-v'+result.revision+'.'+format+'"');
  res.send(Buffer.from(result.buffer));
}));
app.get('/api/projects/:id/mesh',modelRoute(async(service,req,res)=>{
  const id=projectId(req),revision=expectedVersion(req);
  const mesh=await service.mesh(id,revision);
  res.json(mesh);
}));
app.get('/api/projects/:id/mesh.bin',modelRoute(async(service,req,res)=>{
  const id=projectId(req),revision=expectedVersion(req);
  const mesh=await service.mesh(id,revision);
  const binary=encodeMeshBinary(mesh);
  res.set({'Content-Type':'application/octet-stream','Cache-Control':'no-store'});
  res.send(Buffer.from(binary));
}));
app.get('/api/projects/:id/objects/:objectId/mesh',modelRoute(async(service,req,res)=>
  res.json(await service.objectMesh(projectId(req),z.string().uuid().parse(req.params.objectId)))));
app.get('/api/projects/:id/inspect',modelRoute(async(service,req,res)=>res.json(await service.inspect(projectId(req)))));
app.get('/api/projects/:id/dependencies',modelRoute(async(service,req,res)=>
  res.json(await service.dependencies(projectId(req)))));
app.get('/api/projects/:id/scene-hierarchy',modelRoute(async(service,req,res)=>{
  const id=projectId(req),hierarchy=await service.sceneHierarchy(id);
  const revision=expectedVersion(req);
  if(revision!==undefined&&hierarchy.revision!==revision)
    throw new ConflictError(hierarchy.revision);
  res.json(hierarchy);
}));
app.get('/api/projects/:id/model-document',modelRoute(async(service,req,res)=>{
  const id=projectId(req),revision=expectedVersion(req);
  const objectId=req.query.objectId===undefined?undefined:
    z.string().uuid().parse(req.query.objectId);
  const document=await service.modelDocument(id,objectId);
  const actual='metadata' in document?document.metadata.revision:document.revision;
  if(revision!==undefined&&actual!==revision)throw new ConflictError(actual);
  res.json(document);
}));
// Exact CAD is revision metadata, not render geometry. Both the v1 project
// snapshot and the v2 ModelDocument metadata carry the same optional value;
// every write is replayed by the real OCCT CLI before a new revision exists.
const exactCadOutputId=z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const exactCadBaseRevision=(req:express.Request)=>revisionSchema.parse(
  req.body?.baseRevision??z.coerce.number().parse(req.query.baseRevision));
app.get('/api/projects/:id/exact-cad',modelRoute(async(service,req,res)=>{
  res.set('Cache-Control','no-store').json(await service.exactCadGet(projectId(req),
    expectedVersion(req)));
}));
app.post('/api/projects/:id/exact-cad',modelRoute(async(service,req,res)=>{
  const result=await service.exactCadSet(projectId(req),
    revisionSchema.parse(req.body?.baseRevision),req.body?.document);
  res.set('Cache-Control','no-store').status(201).json(result);
}));
app.patch('/api/projects/:id/exact-cad',modelRoute(async(service,req,res)=>{
  const result=await service.exactCadPatch(projectId(req),
    revisionSchema.parse(req.body?.baseRevision),req.body?.patch);
  res.set('Cache-Control','no-store').json(result);
}));
app.delete('/api/projects/:id/exact-cad',modelRoute(async(service,req,res)=>{
  const result=await service.exactCadClear(projectId(req),exactCadBaseRevision(req));
  res.set('Cache-Control','no-store').json(result);
}));
app.get('/api/projects/:id/exact-cad/step',modelRoute(async(service,req,res)=>{
  const revision=revisionSchema.parse(z.coerce.number().parse(req.query.revision));
  const outputId=exactCadOutputId.parse(req.query.outputId);
  const result=await service.exactCadStep(projectId(req),revision,outputId);
  res.set({'Content-Type':'model/step','Cache-Control':'no-store',
    'X-Content-Type-Options':'nosniff',
    'Content-Disposition':`attachment; filename="exact-cad-r${revision}-${outputId}.step"`});
  res.send(Buffer.from(result.buffer));
}));
app.get('/api/projects/:id/exact-cad/mesh.bin',modelRoute(async(service,req,res)=>{
  const revision=revisionSchema.parse(z.coerce.number().parse(req.query.revision));
  const outputId=exactCadOutputId.parse(req.query.outputId);
  const result=await service.exactCadMesh(projectId(req),revision,outputId);
  res.set({'Content-Type':'application/octet-stream','Cache-Control':'no-store',
    'X-Content-Type-Options':'nosniff'});
  res.send(Buffer.from(encodeMeshBinary(result.mesh)));
}));
// IFC4 reference attachment. The body is exact file bytes, never a path. The
// parser runs inside the project worker with its own bounded process limits.
app.post('/api/projects/:id/ifc-references',
  express.raw({type:['application/octet-stream','application/x-step','application/ifc'],
    limit:IFC_IMPORT_MAX_BYTES}),
  modelRoute(async(service,req,res)=>{
    if(!Buffer.isBuffer(req.body))
      throw new IfcImportError('ifc_import_invalid_body',
        '请以 application/octet-stream 上传 IFC 文件字节',415);
    const result=await service.ifcImport(projectId(req),
      revisionSchema.parse(z.coerce.number().parse(req.query.revision)),
      z.string().max(160).optional().parse(req.query.fileName),req.body);
    res.status(201).json(result);
  }));
app.get('/api/projects/:id/ifc-references/:referenceId',modelRoute(async(service,req,res)=>{
  const revision=expectedVersion(req);
  const offset=z.coerce.number().int().min(0).default(0).parse(req.query.offset);
  const limit=z.coerce.number().int().min(1).max(100).default(50).parse(req.query.limit);
  res.set('Cache-Control','no-store').json(await service.ifcReferenceDetail(projectId(req),
    z.string().uuid().parse(req.params.referenceId),revision,offset,limit));
}));
app.get('/api/projects/:id/ifc-references/:referenceId/mesh.bin',modelRoute(async(service,req,res)=>{
  const mesh=await service.ifcReferenceMesh(projectId(req),
    z.string().uuid().parse(req.params.referenceId),expectedVersion(req));
  res.set({'Content-Type':'application/octet-stream','Cache-Control':'no-store'});
  res.send(Buffer.from(encodeMeshBinary(mesh)));
}));
app.get('/api/projects/:id/ifc-references/:referenceId/source',modelRoute(async(service,req,res)=>{
  const result=await service.ifcReferenceSource(projectId(req),
    z.string().uuid().parse(req.params.referenceId),expectedVersion(req));
  const ascii=`ifc-${result.reference.digest.slice(0,8)}.ifc`;
  res.set({'Content-Type':'application/x-step','Cache-Control':'private, no-store',
    'X-Content-Type-Options':'nosniff',
    'Content-Disposition':`attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(result.reference.fileName)}`});
  res.send(result.buffer);
}));
app.patch('/api/projects/:id/ifc-references/:referenceId',modelRoute(async(service,req,res)=>
  res.set('Cache-Control','no-store').json(await service.ifcEdit(projectId(req),
    revisionSchema.parse(req.body.baseRevision),z.string().uuid().parse(req.params.referenceId),
    operationsSchema.parse(req.body.operations)))));
app.delete('/api/projects/:id/ifc-references/:referenceId',modelRoute(async(service,req,res)=>
  res.json(await service.ifcRemoveReference(projectId(req),
    revisionSchema.parse(z.coerce.number().parse(req.query.revision)),
    z.string().uuid().parse(req.params.referenceId)))));
// Explicit sidecar migration. The committed v1 head and historical snapshot
// remain authoritative; no implicit migration is performed during reads.
app.get('/api/projects/:id/versions/:revision/migration-v2',modelRoute(async(service,req,res)=>
  res.json(await service.readMigrationV2(projectId(req),
    revisionSchema.parse(z.coerce.number().parse(req.params.revision))))));
app.post('/api/projects/:id/versions/:revision/migration-v2',modelRoute(async(service,req,res)=>
  res.status(201).json(await service.migrateRevisionV2(projectId(req),
    revisionSchema.parse(z.coerce.number().parse(req.params.revision))))));
app.delete('/api/projects/:id/versions/:revision/migration-v2',modelRoute(async(service,req,res)=>
  res.json(await service.rollbackMigrationV2(projectId(req),
    revisionSchema.parse(z.coerce.number().parse(req.params.revision))))));
app.get('/api/projects/:id/feature-graph',modelRoute(async(service,req,res)=>{
  const id=projectId(req);
  const revision=expectedVersion(req);
  const changed=z.array(z.string().uuid()).max(200)
    .parse(req.query.changed===undefined?[]:
      (Array.isArray(req.query.changed)?req.query.changed:[req.query.changed]));
  const graph=await service.featureGraph(id,changed);
  if(revision!==undefined&&graph.revision!==revision)throw new ConflictError(graph.revision);
  res.json(graph);
}));
app.get('/api/projects/:id/feature-rebuild-plan',modelRoute(async(service,req,res)=>{
  const id=projectId(req),from=revisionSchema.parse(z.coerce.number().parse(req.query.fromRevision));
  const plan=await service.featureRebuildPlan(id,from);
  const revision=expectedVersion(req);
  if(revision!==undefined&&plan.revision!==revision)throw new ConflictError(plan.revision);
  res.json(plan);
}));
app.get('/api/projects/:id/geometry-status',modelRoute(async(service,req,res)=>{
  res.json(await service.quality(projectId(req),expectedVersion(req)));
}));
app.get('/api/projects/:id/objects/:objectId/nurbs/evaluate',modelRoute(async(service,req,res)=>{
  const u=z.coerce.number().finite().parse(req.query.u);
  const v=req.query.v===undefined?undefined:z.coerce.number().finite().parse(req.query.v);
  res.json(await service.nurbsPoint(projectId(req),
    z.string().uuid().parse(req.params.objectId),u,v));
}));
app.get('/api/projects/:id/objects/:objectId/brep',modelRoute(async(service,req,res)=>
  res.json(await service.brep(projectId(req),z.string().uuid().parse(req.params.objectId)))));
app.get('/api/projects/:id/brep-shells/:shellId/sewing',modelRoute(async(service,req,res)=>{
  res.json(await service.brepShell(projectId(req),z.string().uuid().parse(req.params.shellId)));
}));
app.get('/api/projects/:id/brep-shells/:shellId/topology',modelRoute(async(service,req,res)=>{
  res.json(await service.brepShellTopology(projectId(req),z.string().uuid().parse(req.params.shellId)));
}));
app.get('/api/projects/:id/brep-shells/:shellId/mesh-status',modelRoute(async(service,req,res)=>{
  const result=await service.brepShellMeshSummary(projectId(req),
    z.string().uuid().parse(req.params.shellId));
  res.set('Cache-Control','no-store').json(result);
}));
app.get('/api/projects/:id/brep-shells/:shellId/mesh.bin',modelRoute(async(service,req,res)=>{
  const prepared=await service.brepShellMesh(projectId(req),
    z.string().uuid().parse(req.params.shellId));
  res.set({'Content-Type':'application/octet-stream','Cache-Control':'no-store'});
  res.send(Buffer.from(encodeMeshBinary(prepared.mesh)));
}));
app.get('/api/projects/:id/brep-shells/:shellId/export',modelRoute(async(service,req,res)=>{
  const format=formats.parse(req.query.format);
  const requestedRevision=revisionSchema.parse(z.coerce.number().parse(req.query.revision));
  const projectIdValue=projectId(req);
  const shellId=z.string().uuid().parse(req.params.shellId);
  const output=await service.exportBrepShell(projectIdValue,shellId,format,requestedRevision);
  const type={glb:'model/gltf-binary',obj:'text/plain; charset=utf-8',stl:'model/stl'}[format];
  res.set({'Content-Type':type,'Cache-Control':'no-store',
    'Content-Disposition':`attachment; filename="shell-v${requestedRevision}-${shellId}.${format}"`});
  res.send(output);
}));
app.get('/api/projects/:id/versions',modelRoute(async(service,req,res)=>res.json(await service.versions(projectId(req)))));
app.get('/api/projects/:id/versions/:revision',modelRoute(async(service,req,res)=>
  res.json(await service.getVersion(projectId(req),Number(req.params.revision)))));
app.post('/api/projects/:id/preview',modelRoute(async(service,req,res)=>{
  const id=projectId(req);
  const preview=await service.preview(id,revisionSchema.parse(req.body?.baseRevision),req.body?.commands);
  if(!controlConfig)monitor.recordPreview(service.spaceId,id,preview.previewId,preview.baseRevision);
  res.json({previewId:preview.previewId,baseRevision:preview.baseRevision,project:preview.project,
    triangles:preview.mesh.triangles,bounds:preview.mesh.bounds});
}));
app.get('/api/projects/:id/previews/:previewId/mesh.bin',modelRoute(async(service,req,res)=>{
  const mesh=await service.previewMesh(projectId(req),z.string().uuid().parse(req.params.previewId));
  res.set({'Content-Type':'application/octet-stream','Cache-Control':'no-store'});
  res.send(Buffer.from(encodeMeshBinary(mesh)));
}));
app.delete('/api/projects/:id/previews/:previewId',modelRoute(async(service,req,res)=>{
  await service.cancelPreview(projectId(req),z.string().uuid().parse(req.params.previewId));
  res.status(204).end();
}));
app.post('/api/projects/:id/commit',modelRoute(async(service,req,res)=>res.json(await service.commit(
  projectId(req),revisionSchema.parse(req.body?.baseRevision),'web',
  {previewId:req.body?.previewId,commands:req.body?.commands}
))));
app.post('/api/projects/:id/restore',modelRoute(async(service,req,res)=>res.json(await service.restore(
  projectId(req),revisionSchema.parse(req.body?.baseRevision),
  revisionSchema.parse(req.body?.targetRevision)
))));
app.post('/api/projects/:id/undo',modelRoute(async(service,req,res)=>res.json(await service.travel(
  projectId(req),revisionSchema.parse(req.body?.baseRevision),'undo'
))));
app.post('/api/projects/:id/redo',modelRoute(async(service,req,res)=>res.json(await service.travel(
  projectId(req),revisionSchema.parse(req.body?.baseRevision),'redo'
))));
app.get('/api/projects/:id/version-comparison',modelRoute(async(service,req,res)=>{
  const numeric=(name:string)=>req.query[name]===undefined?undefined:
    Number(z.string().regex(/^\d+$/).parse(req.query[name]));
  const args=validateComparison({...req.query,fromRevision:numeric('fromRevision'),toRevision:numeric('toRevision'),
    offset:numeric('offset'),limit:numeric('limit')});
  res.set('Cache-Control','private, no-store');
  const result=await service.compareVersions(projectId(req),args);
  if(!result){res.status(409).json({error:'历史快照已经变化，请刷新历史记录'});return;}
  res.json(result);
}));
app.get('/api/projects/:id/versions/:revision/export',modelRoute(async(service,req,res)=>{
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
app.get('/api/projects/:id/artifacts',modelRoute(async(service,req,res)=>{
  res.set('Cache-Control','private, no-store');
  const revision=revisionSchema.parse(expectedVersion(req));
  const source=headSource.parse(req.query.source),digest=snapshotDigest.optional().parse(req.query.digest);
  const artifact=artifactOptions(req.query);
  const output=await service.projectArtifact(projectId(req),artifact,{revision,source,digest},true);
  if(!output.buffer)throw new Error('几何产物为空');
  res.set('X-Content-Type-Options','nosniff');
  res.set('Content-Type',artifactTypes[artifact.format]);
  res.set('Content-Disposition',`attachment; filename="model-${source}-r${revision}.${artifact.format}"`);
  res.send(Buffer.from(output.buffer));
}));
app.get('/api/projects/:id/export',modelRoute(async(service,req,res)=>{
  const format=formats.parse(req.query.format);
  const id=projectId(req),revision=expectedVersion(req);
  const selected=req.query.component===undefined?undefined:{
    objectId:z.string().uuid().parse(req.query.objectId),
    component:z.enum(towerLayerKinds).parse(req.query.component),
    floor:req.query.floor===undefined?undefined:z.coerce.number().int().positive().max(120).parse(req.query.floor)
  };
  const digest=z.string().regex(/^[a-f0-9]{64}$/).optional().parse(req.query.digest);
  const output=await service.exportCurrent(id,format,selected,revision,digest);
  const type={glb:'model/gltf-binary',obj:'text/plain; charset=utf-8',stl:'model/stl'}[format];
  res.set('Content-Type',type);
  res.set('Content-Disposition',`attachment; filename="model-v${output.revision}${selected?'-'+selected.component:''}${selected?.floor?'-F'+selected.floor:''}.${format}"`);
  res.send(Buffer.from(output.buffer));
}));
app.get('/api/projects/:id/events',modelRoute((service,req,res)=>
  streamRevisions(service,req,res,'project')));

app.post('/mcp',modelRoute((service,req,res)=>handleMcp(service,req,res,
  controlConfig||native?undefined:monitor,
  controlConfig?{product:shares,request:req}:undefined,
  native?()=>nativeWorkbenchUrl(native.secret,res.locals.modraNativeIdentity):undefined)));
app.get('/mcp',(_req,res)=>res.set('Allow','POST').status(405).send('Method Not Allowed'));
app.delete('/mcp',(_req,res)=>res.set('Allow','POST').status(405).send('Method Not Allowed'));

// Anonymous share API. Mounted before the SPA catch-all and excluded from the
// normal product auth middleware; it can only read fixed share snapshots.
if(!native)installShareRoutes(app,pool,shares,{sessionSecret:shareSessionSecret});

const webDist=resolve(process.cwd(),'../web/dist');
if(existsSync(webDist)){
  app.get('/admin/keys',(_req,res)=>res.sendFile('index.html',{root:webDist}));
  app.get('/admin/monitor',(_req,res)=>res.sendFile('index.html',{root:webDist}));
  app.get('/share',(_req,res)=>res.set({'Cache-Control':'no-store','Referrer-Policy':'no-referrer'})
    .sendFile('index.html',{root:webDist}));
  app.use(express.static(webDist));
  app.get('/{*path}',(_req,res)=>res.sendFile(resolve(webDist,'index.html')));
}

const errorHandler:ErrorRequestHandler=(err,req,res,_next)=>{
  if(res.headersSent)return;
  if(err instanceof ControlError){
    res.set('Cache-Control','no-store');
    // A rejected Runtime adapter identity is an operator fault, never the user's Key being wrong.
    if(err.kind==='runtime-credential'){res.status(503).json({error:'统一管理中心服务凭据无效'});return;}
    if(err.kind==='user-credential'){res.status(401).json({error:'访问密钥无效或无产品授权'});return;}
    if(err.kind==='not-configured'){res.status(503).json({error:'统一管理中心未配置该服务'});return;}
    if(err.kind==='invalid-request'){res.status(400).json({error:'请求参数无效'});return;}
    res.status(err.status).json({error:err.status===503?'统一管理中心不可用':'访问密钥无效或无产品授权'});return;
  }
  if(req.path===authorizePath){res.status(err?.type==='entity.too.large'?413:err instanceof SyntaxError?400:500)
    .json({error:'授权请求失败'});return;}
  if(err instanceof IfcImportError){
    res.set('Cache-Control','no-store');
    res.status(err.status).json({error:err.message,code:err.code,
      ...(err.details===undefined?{}:{details:err.details})});return;
  }
  if(err?.type==='entity.too.large'){res.status(413).json({error:'请求内容超过允许大小'});return;}
  if(err instanceof ExactCadError){
    res.set('Cache-Control','no-store').status(err.status).json({error:err.message,code:err.code,
      ...(err.details===undefined?{}:{details:err.details})});return;
  }
  if(err instanceof GeometryUnavailableError){
    res.status(503).json({error:err.message,code:err.code});return;
  }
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
