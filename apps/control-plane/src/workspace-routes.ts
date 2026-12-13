import express,{type Express,type Request,type RequestHandler,type Response} from 'express';
import type {GatewayTrace} from './plugin-gateway-trace.js';
import {authenticated} from './adapter-access.js';
import {Fault} from './model.js';
import {gatewayCredential} from './plugin-access.js';
import {deliver,listArtifacts,lookup,registerArtifact,visibleArtifact} from './workspace-artifacts.js';
import {catalog,contract} from './workspace-catalog.js';
import {WorkspaceTransfers,execute} from './workspace-execution.js';
import {fields,granted,pluginId,project,projectHeader,revision,saveProject,scoped,uuid,type WorkspaceContext,type WorkspaceKey} from './workspace-policy.js';
import {approve,cancel,createRun,recentRuns,viewRun} from './workspace-runs.js';

function expected(req:Request){
  return revision(fields(req.body,['expectedRevision']).expectedRevision);
}
function offset(req:Request){
  if(req.query.offset===undefined)return 0;
  if(typeof req.query.offset!=='string'||!/^(0|[1-9]\d{0,5})$/.test(req.query.offset))throw new Fault(400,'页起点无效');
  return Number(req.query.offset);
}
function signal(res:Response){
  const abort=new AbortController();
  res.once('close',()=>{if(!res.writableFinished)abort.abort();});
  return AbortSignal.any([abort.signal,AbortSignal.timeout(60_000)]);
}

type WorkspaceHost=WorkspaceContext&{gateway:{
  workspaceTrace:RequestHandler;
  forWorkspace:(trace:GatewayTrace)=>WorkspaceContext['gateway'];
}};

export function mountWorkspace(app:Express,context:WorkspaceHost,admin:string){
  const {store}=context;
  const transfers=new WorkspaceTransfers();
  const manage='/api/admin/workspaces/:spaceId';
  const json=express.json({limit:'32kb',strict:true});
  app.use(manage,(req,_res,next)=>{
    if(!authenticated(req.get('authorization'),admin))throw new Fault(401,'管理凭据无效');
    next();
  },json);
  app.get(manage,(req,res)=>{
    const id=uuid(req.params.spaceId);
    res.json(store.pluginAccessRead(db=>({...project(db,id),runs:recentRuns(db,id,undefined,offset(req))})));
  });
  app.put(manage,(req,res)=>res.json(store.pluginAccessWrite(db=>saveProject(db,uuid(req.params.spaceId),req.body))));
  app.post(manage+'/runs/:runId/approve',(req,res)=>{
    res.json(store.pluginAccessWrite(db=>approve(db,uuid(req.params.spaceId),uuid(req.params.runId),expected(req))));
  });

  const path='/api/workspace/v1';
  const trace=(res:Response):GatewayTrace=>res.locals.gatewayTrace;
  const request=(res:Response,method:string):WorkspaceContext=>{
    const call=trace(res);
    call.method(method);
    return {store,license:context.license,trace:call,gateway:context.gateway.forWorkspace(call),discovery:context.discovery};
  };
  const send=(res:Response,value:unknown)=>{trace(res).responding();res.json(value);};
  app.use(path,context.gateway.workspaceTrace,(req,res,next)=>{
    if(req.get('origin')!==undefined)throw new Fault(403,'项目协作仅接受服务端请求');
    if(Object.keys(req.query).some(k=>k!=='offset'||req.method!=='GET'||!['/runs','/artifacts'].includes(req.path)))throw new Fault(400,'不接受此查询参数');
    res.set('Cache-Control','no-store');
    next();
  });
  app.get(path+'/input',async(req,res)=>{
    if(req.method!=='GET')throw new Fault(405,'请使用 GET 取件');
    trace(res).method('input');
    await transfers.redeem(req.get('authorization'),signal(res),res);
  });
  app.use(path,(req,res,next)=>{
    const key=trace(res).sync('identity',()=>gatewayCredential(store,req.get('authorization')));
    if(key.kind!=='plugin'||key.sourceId||!key.spaceId)throw new Fault(403,'需要已绑定 Space 的普通插件密钥');
    res.locals.workspaceKey=key;
    next();
  },json);
  const key=(res:Response):WorkspaceKey=>res.locals.workspaceKey;
  app.get(path+'/project',(_req,res)=>send(res,scoped(request(res,'read'),key(res),false,undefined,(db,who)=>{
    const {name,description,revision}=projectHeader(db,who.spaceId);
    return {spaceId:who.spaceId,memberId:who.memberId,role:who.role,grants:[...who.grants.keys()],name,description,revision};
  })));
  app.get(path+'/capabilities',async(_req,res)=>send(res,await catalog(request(res,'discover'),key(res),undefined,signal(res))));
  app.post(path+'/capabilities/search',async(req,res)=>send(res,await catalog(request(res,'capabilities/search'),key(res),fields(req.body,['query','pluginId','tags','limit','mode']),signal(res))));
  app.get(path+'/capabilities/:pluginId/:name',async(req,res)=>{
    send(res,await contract(request(res,'capabilities/contract'),key(res),pluginId(req.params.pluginId),String(req.params.name),signal(res)));
  });
  const artifacts=path+'/artifacts',version=artifacts+'/:artifactId/revisions/:revision';
  app.get(artifacts,(req,res)=>send(res,scoped(request(res,'read'),key(res),false,undefined,(db,who)=>listArtifacts(db,who,offset(req)))));
  app.put(artifacts+'/:artifactId',async(req,res)=>{
    send(res.status(201),await registerArtifact(request(res,'artifacts/register'),key(res),uuid(req.params.artifactId),req.body,req.get('x-mcp-artifact-key'),signal(res)));
  });
  app.get([version,version+'/content'],async(req,res)=>{
    const id=uuid(req.params.artifactId),v=String(req.params.revision);
    if(!/^[1-9]\d{0,15}$/.test(v))throw new Fault(400,'制品版本无效');
    const download=req.path.replace(/\/$/,'').endsWith('/content');
    const current=request(res,download?'download':'read');
    const item=scoped(current,key(res),false,undefined,(db,who)=>{
      const found=lookup(db,who.spaceId,id,revision(Number(v)));
      granted(who,found.ref.producer,found.owner);
      return found;
    });
    if(!download){send(res,visibleArtifact(item));return;}
    const guard=()=>scoped(current,key(res),false,undefined,(_db,who)=>{granted(who,item.ref.producer,item.owner);});
    await deliver(current,key(res),item,req.get('x-mcp-artifact-key'),signal(res),guard,res);
  });
  const runs=path+'/runs',run=runs+'/:runId';
  app.get(runs,(req,res)=>send(res,scoped(request(res,'read'),key(res),false,undefined,(db,who)=>recentRuns(db,who.spaceId,who,offset(req)))));
  app.put(run,(req,res)=>send(res,scoped(request(res,'runs/create'),key(res),true,'editor',(db,who)=>createRun(db,who,uuid(req.params.runId),req.body))));
  app.get(run,(req,res)=>send(res,scoped(request(res,'read'),key(res),false,undefined,(db,who)=>viewRun(db,who,uuid(req.params.runId)))));
  app.post(run+'/approve',(req,res)=>send(res,scoped(request(res,'runs/approve'),key(res),true,'approver',(db,who)=>approve(db,who.spaceId,uuid(req.params.runId),expected(req),who))));
  app.post(run+'/cancel',(req,res)=>send(res,scoped(request(res,'runs/cancel'),key(res),true,'editor',(db,who)=>cancel(db,who,uuid(req.params.runId),expected(req)))));
  for(const action of ['advance','reconcile']){
    app.post(run+'/'+action,async(req,res)=>{
      send(res,await execute(request(res,action),transfers,key(res),uuid(req.params.runId),expected(req),action==='reconcile',req.get('x-mcp-artifact-key'),signal(res)));
    });
  }
}
