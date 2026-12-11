import express from 'express';
import {createHmac,randomBytes} from 'node:crypto';
import {z} from 'zod';
import {encodeMeshBinary} from '@modra/shared';
import {controlProducts} from '@mcp-suite/control-contracts';
import {ApiKeyRepository,type AuthenticatedApiKey} from './api-keys.js';
import {ControlPlane} from './control-plane.js';
import {DEFAULT_SPACE_ID} from './request-context.js';
import type {ModraWorkerPool} from './remote-service.js';
import type {ScopedModraService} from './worker-commands.js';
import type {RuntimeMonitor} from './monitor.js';
import {asAsync,authorizePath,createSessionCookies,equals,productOriginAllowed,type SessionPrincipal} from './http-auth.js';

// Compatibility boundary: never mounted or initialized in externally managed mode.
export function installStandaloneManagement(app:express.Express,pool:ModraWorkerPool,monitor:RuntimeMonitor,host:string){
  const legacyToken=process.env.MODRA_API_TOKEN;
  const adminToken=process.env.MODRA_ADMIN_TOKEN||legacyToken;
  const apiKeys=new ApiKeyRepository(process.env.MODRA_API_KEYS_FILE);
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
  const sessionSecret=process.env.MODRA_SESSION_SECRET||adminToken||legacyToken||randomBytes(32).toString('hex');
  const cookies=createSessionCookies(sessionSecret);
  const readSession=(cookie:string|undefined):SessionPrincipal|null=>{
    const value=cookies.read(cookie);
    if(!value)return null;
    if(value.admin)return value.spaceId==='default'&&adminToken&&(value.keyId===adminScopeId||(!controlMode()&&value.keyId==='admin'))?value:null;
    if(value.keyId==='legacy')return legacyToken&&value.spaceId==='default'?value:null;
    return apiKeys.matchesSession(value.keyId,value.spaceId)?value:null;
  };
  const authenticateApiKey=(credential:string):AuthenticatedApiKey|null=>{
    if(legacyToken&&equals(credential,legacyToken))return {id:'legacy',spaceId:'default'};
    return apiKeys.authenticate(credential);
  };

  const streamsByKey=new Map<string,Set<express.Response>>();
  const closeStreams=(id:string)=>{for(const res of streamsByKey.get(id)??[])res.end();};
  // No cookies or user/legacy tokens authorize service-to-service requests.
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
    cookies.issue(req,res,principal);
    res.json({authenticated:true});
  });
  app.use((req,res,next)=>{
    if(!req.path.startsWith('/api/')&&req.path!=='/mcp')return next();
    if(!productOriginAllowed(req,res))return;
    if(req.path.startsWith('/api/share/'))return next();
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
    res.locals.modraSpaceId=principal?.spaceId??DEFAULT_SPACE_ID;
    next();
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
      let projects:Awaited<ReturnType<ScopedModraService['list']>>=[];
      let projectError:string|undefined;
      try{if(customer.grants.includes('modra'))projects=await pool.forSpace(customer.id).list();}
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
      const service=pool.forSpace(spaceId);
      mesh=await (previewId?service.previewMesh(id,previewId):service.mesh(id));
    }catch(error){
      if(previewId)monitor.clearPreview(spaceId,id,previewId);
      throw error;
    }
    res.set({'Content-Type':'application/octet-stream','Cache-Control':'no-store'});
    res.send(Buffer.from(encodeMeshBinary(mesh)));
  }));
}
