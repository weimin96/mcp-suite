import express,{type ErrorRequestHandler} from 'express';
import {createHmac,randomBytes,timingSafeEqual} from 'node:crypto';
import {resolve} from 'node:path';
import {existsSync} from 'node:fs';
import {z,ZodError} from 'zod';
import {ConflictError} from './service.js';
import {createRemoteService} from './remote-service.js';
import {handleMcp} from './mcp.js';
import {ApiKeyRepository,type AuthenticatedApiKey} from './api-keys.js';
import {ControlPlane} from './control-plane.js';
import {controlProducts} from '@mcp-suite/control-contracts';
import {currentSpaceId,runInSpace,scopedEventName} from './request-context.js';
import {RuntimeMonitor} from './monitor.js';
import {encodeMeshBinary,towerLayerKinds} from '@modra/shared';

const app=express();
const host=process.env.HOST??'127.0.0.1';
const port=Number(process.env.PORT??3211);
const workerCount=Number(process.env.MODRA_WORKERS??2);
if(!Number.isInteger(workerCount)||workerCount<1||workerCount>16)
  throw new Error('MODRA_WORKERS 必须是 1–16 之间的整数');
const service=createRemoteService({workerCount,projectRoot:process.env.MODRA_PROJECT_ROOT});
const legacyToken=process.env.MODRA_API_TOKEN;
const adminToken=process.env.MODRA_ADMIN_TOKEN||legacyToken;
const apiKeys=new ApiKeyRepository(process.env.MODRA_API_KEYS_FILE);
const monitor=new RuntimeMonitor();
const control=new ControlPlane(process.env,apiKeys);
const independentAdmin=process.env.MODRA_ADMIN_TOKEN&&process.env.MODRA_ADMIN_TOKEN!==legacyToken
  ?process.env.MODRA_ADMIN_TOKEN:undefined;
const adminScopeId=independentAdmin?'control:'+createHmac('sha256',independentAdmin).update('admin-session-v1').digest('hex'):'admin';
const controlMode=()=>control.configured||apiKeys.hasMapGrants();
const localOnly=['127.0.0.1','localhost','::1'].includes(host);
if(!localOnly&&!adminToken&&!apiKeys.hasEnabledKeys())
  throw new Error('远程监听必须配置 MODRA_ADMIN_TOKEN 或预先创建 API Key');
if(legacyToken&&legacyToken.length<24)throw new Error('MODRA_API_TOKEN 至少需要 24 个字符');
if(adminToken&&adminToken.length<24)throw new Error('MODRA_ADMIN_TOKEN 至少需要 24 个字符');
const equals=(a:string,b:string)=>{
  const left=Buffer.from(a);const right=Buffer.from(b);
  return left.length===right.length && timingSafeEqual(left,right);
};
type SessionPrincipal={spaceId:string;keyId:string;admin:boolean;expiresAt:number};
const sessionSecret=process.env.MODRA_SESSION_SECRET||adminToken||legacyToken||
  randomBytes(32).toString('hex');
const sign=(value:string)=>createHmac('sha256',sessionSecret).update(value).digest('hex');
const issueSession=(principal:Omit<SessionPrincipal,'expiresAt'>)=>{
  const payload=Buffer.from(JSON.stringify({...principal,
    expiresAt:Date.now()+86400000})).toString('base64url');
  return payload+'.'+sign(payload);
};
const readSession=(cookie:string|undefined):SessionPrincipal|null=>{
  if(!cookie)return null;
  const match=/(?:^|;\s*)modra_session=([^;]+)/.exec(cookie);
  if(!match)return null;
  const [payload,signature]=match[1].split('.');
  if(!payload||!equals(signature??'',sign(payload)))return null;
  try{
    const value=JSON.parse(Buffer.from(payload,'base64url').toString('utf8')) as SessionPrincipal;
    if(!value||typeof value.spaceId!=='string'||typeof value.keyId!=='string'||
      typeof value.admin!=='boolean'||!Number.isSafeInteger(value.expiresAt)||
      value.expiresAt<=Date.now())return null;
    if(value.admin)return value.spaceId==='default'&&adminToken&&(value.keyId===adminScopeId||(!controlMode()&&value.keyId==='admin'))?value:null;
    if(value.keyId==='legacy')return legacyToken&&value.spaceId==='default'?value:null;
    return apiKeys.matchesSession(value.keyId,value.spaceId)?value:null;
  }catch{return null;}
};
const authenticateApiKey=(credential:string):AuthenticatedApiKey|null=>{
  if(legacyToken&&equals(credential,legacyToken))
    return {id:'legacy',spaceId:'default'};
  return apiKeys.authenticate(credential);
};

const streamsByKey=new Map<string,Set<express.Response>>();
const closeStreams=(id:string)=>{for(const res of streamsByKey.get(id)??[])res.end();};
app.disable('x-powered-by');
// No cookies or user/legacy tokens authorize service-to-service requests.
const authorizePath='/api/control/v1/authorize';
app.post(authorizePath,express.json({limit:'4kb'}),(req,res)=>{
  res.set('Cache-Control','no-store');
  if(req.get('origin')){res.status(403).json({error:'浏览器调用不受支持'});return;}
  const product=req.body?.product;
  if(product!=='cesium'&&product!=='openlayers'){res.status(400).json({error:'不支持的产品'});return;}
  const result=control.authorize(product,req.get('authorization'),req.body?.apiKey);
  if(result.status!==200){res.status(result.status).json({error:'授权未通过'});return;}
  res.json({spaceId:result.spaceId});
});
app.use(express.json({limit:'2mb'}));
app.post('/api/login',(req,res)=>{
  if(typeof req.body?.token!=='string'){
    res.status(401).json({error:'访问密钥无效'});return;
  }
  const credential=req.body.token as string;
  const principal=adminToken&&equals(credential,adminToken)
    ?{spaceId:'default',keyId:adminScopeId,admin:true}
    :(()=>{const key=authenticateApiKey(credential);return key?
      {spaceId:key.spaceId,keyId:key.id,admin:false}:null;})();
  if(!principal){res.status(401).json({error:'访问密钥无效'});return;}
  const secure=process.env.MODRA_SECURE_COOKIE==='true'||req.secure;
  res.cookie('modra_session',issueSession(principal),{
    httpOnly:true,sameSite:'strict',secure,path:'/',maxAge:86400000
  });
  res.json({authenticated:true});
});
app.use((req,res,next)=>{
  if(!req.path.startsWith('/api/')&&req.path!=='/mcp')return next();
  const origin=req.get('origin');
  if(origin){
    try{
      const url=new URL(origin);
      if(!['localhost','127.0.0.1','::1'].includes(url.hostname)&&url.host!==req.get('host')){
        res.status(403).json({error:'非法请求来源'});return;
      }
    }catch {res.status(403).json({error:'非法请求来源'});return;}
  }
  if(req.path==='/api/health'||req.path==='/api/login'||req.path.startsWith('/api/admin/'))
    return next();
  const bearer=req.get('authorization')?.startsWith('Bearer ')
    ?req.get('authorization')!.slice(7):undefined;
  const principal=bearer?authenticateApiKey(bearer):
    req.path==='/mcp'?null:readSession(req.get('cookie'));
  const authRequired=Boolean(bearer||adminToken||legacyToken||apiKeys.hasRecords()||!localOnly);
  if(!principal&&authRequired){res.status(401).json({error:'需要认证'});return;}
  const principalIsAdmin=principal!==null&&'admin' in principal&&principal.admin;
  const principalKeyId=principal&&('keyId' in principal?principal.keyId:principal.id);
  if(principal&&!principalIsAdmin&&principalKeyId!=='legacy'){
    const spaceId=principal.spaceId;
    if(req.path.endsWith('/events')){
      const responseSet=streamsByKey.get(principalKeyId!)??new Set<express.Response>();
      streamsByKey.set(principalKeyId!,responseSet);
      responseSet.add(res);
      res.once('close',()=>{
        responseSet.delete(res);
        if(!responseSet.size)streamsByKey.delete(principalKeyId!);
      });
    }
    if(req.path==='/mcp'){
      const finish=monitor.beginProtocol(spaceId);
      res.once('finish',()=>finish(res.statusCode<400));
      res.once('close',()=>finish(res.writableFinished&&res.statusCode<400));
    }
    else{
      const projectId=/^\/api\/projects\/([0-9a-f-]{36})(?:\/|$)/.exec(req.path)?.[1];
      const connection=req.path.endsWith('/events');
      const mutatesProject=Boolean(projectId&&['POST','PUT','PATCH','DELETE'].includes(req.method)&&
        !req.path.endsWith('/preview'));
      const label=connection?'实时模型连接':`${req.method} ${req.path.replace(/[0-9a-f-]{36}/g,':id')}`;
      const finish=monitor.beginHttp(spaceId,{
        kind:connection?'connection':'http',label,projectId
      });
      let finished=false;
      const finishRequest=(success:boolean)=>{
        if(finished)return;finished=true;finish(success);
        if(success&&mutatesProject&&projectId)monitor.clearPreview(spaceId,projectId);
      };
      res.once('finish',()=>finishRequest(res.statusCode<400));
      res.once('close',()=>finishRequest(connection||(res.writableFinished&&res.statusCode<400)));
    }
  }
  runInSpace(principal?.spaceId??'default',next);
});

const isControlAdmin=(req:express.Request)=>{
  if(!independentAdmin)return false;
  const bearer=req.get('authorization');
  if(bearer)return equals(bearer,'Bearer '+independentAdmin);
  const session=readSession(req.get('cookie'));
  return Boolean(session?.admin&&session.keyId===adminScopeId);
};
const requireAdmin=(req:express.Request,res:express.Response,next:express.NextFunction)=>{
  const bearer=req.get('authorization')?.startsWith('Bearer ')
    ?req.get('authorization')!.slice(7):undefined;
  const authorized=Boolean(adminToken&&bearer&&equals(bearer,adminToken));
  const session=readSession(req.get('cookie'));
  if(!adminToken||(!authorized&&!session?.admin)||(controlMode()&&!isControlAdmin(req))){
    res.status(401).json({error:'需要管理密钥'});return;
  }
  next();
};

const asAsync=(fn:(req:express.Request,res:express.Response)=>unknown)=>
  (req:express.Request,res:express.Response,next:express.NextFunction)=>{
    Promise.resolve().then(()=>fn(req,res)).catch(next);
  };
const grantsSchema=z.array(z.enum(controlProducts)).min(1).max(controlProducts.length)
  .refine(items=>new Set(items).size===items.length,'产品授权不可重复');
app.get('/api/admin/keys',requireAdmin,(_req,res)=>res.json(apiKeys.list()));
app.post('/api/admin/keys',requireAdmin,asAsync(async(req,res)=>{
  const name=z.string().trim().min(1).max(80).parse(req.body?.name);
  const grants=grantsSchema.default(['modra']).parse(req.body?.grants);
  if(grants.some(g=>g!=='modra')&&(!independentAdmin||!isControlAdmin(req))){
    res.status(403).json({error:'修改跨产品授权需要独立管理密钥'});return;
  }
  res.set('Cache-Control','no-store').status(201).json(apiKeys.create(name,grants));
}));
app.patch('/api/admin/keys/:id/grants',requireAdmin,asAsync(async(req,res)=>{
  if(!isControlAdmin(req)){res.status(403).json({error:'修改产品授权需要独立管理密钥'});return;}
  const id=z.string().uuid().parse(req.params.id),grants=grantsSchema.parse(req.body?.grants);
  const key=apiKeys.setGrants(id,grants);
  if(!grants.includes('modra'))closeStreams(id);
  res.json(key);
}));
app.post('/api/admin/keys/:id/rotate',requireAdmin,asAsync(async(req,res)=>{
  const id=z.string().uuid().parse(req.params.id),result=apiKeys.rotate(id);
  closeStreams(id);res.set('Cache-Control','no-store').json(result);
}));
app.delete('/api/admin/keys/:id',requireAdmin,asAsync(async(req,res)=>{
  const id=z.string().uuid().parse(req.params.id),result=apiKeys.disable(id);
  closeStreams(id);res.json(result);
}));
app.get('/api/admin/monitor',requireAdmin,asAsync(async(_req,res)=>{
  const now=Date.now();
  const customers=await Promise.all(apiKeys.listCustomers().map(async customer=>{
    const runtime=monitor.snapshot(customer.id);
    let projects:Awaited<ReturnType<typeof service.list>>=[];
    let projectError:string|undefined;
    try{if(customer.grants.includes('modra'))projects=await runInSpace(customer.id,()=>service.list());}
    catch(error){
      projects=[];
      projectError=error instanceof Error?error.message:'项目列表读取失败';
    }
    const active=runtime.activeRequests;
    const recent=runtime.lastSeenAt!==null&&now-Date.parse(runtime.lastSeenAt)<=60000;
    const status=!customer.enabled?'disabled':active.length?'processing':
      runtime.activeConnections.length||recent?'active':'offline';
    return {...customer,...runtime,status,
      projects:projects.map(project=>{
        const activity=active.filter(item=>item.projectId===project.id);
        const recentlyUpdated=now-Date.parse(project.updatedAt)<=10*60*1000;
        const preview=runtime.previews.find(item=>item.projectId===project.id)??null;
        return {id:project.id,name:project.name,revision:project.revision,
          objectCount:project.objects.length,createdAt:project.createdAt,
          updatedAt:project.updatedAt,preview,
          status:activity.length?'processing':preview?'preview':
            recentlyUpdated?'recent':'idle',activeRequests:activity};
      }),...(projectError?{projectError}:{})};
  }));
  const lastModraActivity=customers.reduce<string|null>((latest,c)=>
    c.lastSeenAt&&(!latest||c.lastSeenAt>latest)?c.lastSeenAt:latest,null);
  const runtimes=await control.summaries(lastModraActivity);
  res.set('Cache-Control','no-store').json({
    startedAt:monitor.startedAt,generatedAt:new Date().toISOString(),customers,runtimes
  });
}));
app.get('/api/admin/monitor/:customerId/projects/:projectId/mesh.bin',requireAdmin,asAsync(async(req,res)=>{
  const customerId=z.string().uuid().parse(req.params.customerId);
  const id=z.string().uuid().parse(req.params.projectId);
  const spaceId=apiKeys.customerSpace(customerId);
  if(!spaceId){res.status(404).json({error:'客户不存在'});return;}
  const previewId=z.string().uuid().optional().parse(req.query.previewId);
  let mesh;
  try{
    mesh=await runInSpace(spaceId,()=>previewId?
      service.previewMesh(id,previewId):service.mesh(id));
  }catch(error){
    if(previewId)monitor.clearPreview(spaceId,id,previewId);
    throw error;
  }
  res.set({'Content-Type':'application/octet-stream','Cache-Control':'no-store'});
  res.send(Buffer.from(encodeMeshBinary(mesh)));
}));
const revisionSchema=z.number().int().positive();
const formats=z.enum(['glb','obj','stl']);
const projectId=(req:express.Request)=>z.string().uuid().parse(req.params.id);

app.get('/api/health',(_req,res)=>res.json({status:'ok',engine:'rust-modra-kernel'}));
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
  monitor.recordPreview(currentSpaceId(),id,preview.previewId,preview.baseRevision);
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

app.post('/mcp',asAsync((req,res)=>handleMcp(service,req,res,monitor)));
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
  if(req.path===authorizePath){res.status(err?.type==='entity.too.large'?413:err instanceof SyntaxError?400:500)
    .json({error:'授权请求失败'});return;}
  const status=err instanceof ConflictError?409:err instanceof ZodError?400:
    err instanceof Error&&(/不存在|找不到|尚未生成|没有需要回滚/.test(err.message))?404:400;
  res.status(status).json({error:err instanceof Error?err.message:'未知错误',
    ...(err instanceof ConflictError?{actualRevision:err.actualRevision}:{})});
};
app.use(errorHandler);

const server=app.listen(port,host,()=>{
  const address=server.address();
  console.log(`Modra API + MCP listening at http://${host}:${typeof address==='object'&&address?address.port:port}`);
});
