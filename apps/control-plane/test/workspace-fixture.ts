import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {TestContext} from 'node:test';
import express from 'express';
import {validatePluginManifest} from '@mcp-suite/control-contracts/plugin-manifest';
import {makeApp} from '../src/app.js';
import {Store} from '../src/db.js';
import {digest} from '../src/model.js';
import {issuePluginKey} from '../src/plugin-access.js';
import {PluginRuntimeController} from '../src/plugin-runtime.js';
import type {DiscoveryModel} from '../src/workspace-semantic.js';

export const mime={map:'application/geo+json',model:'model/gltf-binary',slides:'application/vnd.openxmlformats-officedocument.presentationml.presentation'};
export const ids=['studio.map','studio.model','studio.slides'];
export const base='/api/workspace/v1';
const admin='fixture-project-admin-'+randomUUID();
const ticket='fixture-file-'+randomUUID();
const geo='{"type":"FeatureCollection","features":[]}';
async function listen(t:TestContext,app:express.Express){
  const server=app.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));});
  const address=server.address();
  assert.ok(address&&typeof address==='object');
  return 'http://127.0.0.1:'+address.port;
}
function declaration(plugin:string){
  const from=plugin===ids[1]?mime.map:mime.model,to=plugin===ids[1]?mime.model:mime.slides;
  const schema={type:'object'};
  return [
    {name:'workspace_artifact_ticket',annotations:{readOnlyHint:true},inputSchema:schema,outputSchema:schema},
    {name:'workspace_result',annotations:{readOnlyHint:true},inputSchema:schema,outputSchema:schema},
    {name:'workspace_transform',annotations:{idempotentHint:true,destructiveHint:false},inputSchema:schema,outputSchema:schema,
      _meta:{'mcp-suite.io/workspace':{version:1,conversions:[{from,to}]}}},
  ];
}
type File={type:string;content:string;space:string};
type Data={stepId:string;inputDigest:string;file:string;key:string};

// Real HTTP listeners, MCP initialization and SQLite; only domain products and
// their binary payloads are synthetic. No business repository, live DB or Docker.
export async function fixture(t:TestContext, options:{
  discovery?:DiscoveryModel;
  tools?:(plugin:string)=>{name:string}[];
  observe?:(plugin:string,method:string,traceId?:string)=>void;
  beforeList?:(plugin:string)=>Promise<void>;
}={}){
  const root=await mkdtemp(join(tmpdir(),'mcp-workspace-'));
  const store=new Store(join(root,'control.sqlite'));
  await store.init();
  t.after(async()=>{await controller.close();await store.close();await rm(root,{recursive:true,force:true});});
  const files=new Map<string,File>(),products=new Map<string,Data>();
  const sessions=new Map<string,boolean>(),calls:string[]=[],redemptions:number[]=[];
  const controls={lost:false,corrupt:false,noRead:false,noContract:false,offline:'',detour:false,afterRead:()=>{}};
  let origin='';
  const upstream=express();
  upstream.use(express.json());
  upstream.get('/:plugin/health',(req,res)=>res.status(req.get('authorization')==='Bearer fixture-service-'+req.params.plugin?200:401).end());
  upstream.get('/:plugin/files/:file',(req,res)=>{
    options.observe?.(req.params.plugin,'artifact',req.get('x-mcp-trace-id'));
    if(req.get('authorization')!=='Bearer fixture-service-'+req.params.plugin||req.get('x-mcp-artifact-key')!==ticket)return res.status(403).end();
    const file=files.get(req.params.plugin+'/'+req.params.file);
    if(!file)return res.status(404).end();
    if(controls.detour)return res.redirect('/ignored');
    res.set({'x-mcp-artifact-space':file.space,'content-type':file.type}).end(file.content);
  });
  upstream.all('/:plugin/mcp',async(req,res)=>{
    const plugin=req.params.plugin;
    if(req.get('authorization')!=='Bearer fixture-service-'+plugin)return res.status(401).end();
    const sid=req.get('mcp-session-id'),body=req.body;
    options.observe?.(plugin,body?.method??req.method,req.get('x-mcp-trace-id'));
    const reply=(result:unknown)=>res.json({jsonrpc:'2.0',id:body.id,result});
    if(plugin===controls.offline)return res.status(503).end();
    if(body?.method==='initialize'){
      const id=randomUUID();
      sessions.set(id,false);
      res.set('mcp-session-id',id);
      return reply({protocolVersion:body.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:plugin,version:'1.0.0'}});
    }
    if(!sid||!sessions.has(sid))return res.status(404).end();
    if(req.method==='DELETE'){sessions.delete(sid);return res.status(204).end();}
    if(body.method==='notifications/initialized'){sessions.set(sid,true);return res.status(202).end();}
    if(!sessions.get(sid))return res.status(409).end();
    if(body.method==='tools/list'){
      // Runtime readiness performs its own independent MCP probe. Only
      // coordinate barriers on gateway requests, never on the health loop.
      if(req.get('x-mcp-trace-id'))await options.beforeList?.(plugin);
      if(options.tools)return reply({tools:options.tools(plugin)});
      const names=['查看规划地块范围','生成建筑物模型','生成规划汇报幻灯片'];
      const tags=['地图','建模','办公'];
      const tools=Array.from({length:180},(_,i)=>({name:'query_'+i,title:'独立工具 '+i,
        inputSchema:{type:'object',properties:{record:{type:'string'}}},description:'查询指定记录的摘要'}));
      return reply({tools:[...tools,...(controls.noContract?[]:declaration(plugin)),{name:'studio_summary',title:names[ids.indexOf(plugin)],
        inputSchema:{type:'object',properties:{subject:{type:'string'}}},_meta:{'mcp-suite.io/tags':[tags[ids.indexOf(plugin)]]}}]});
    }
    if(body.method!=='tools/call')return res.status(400).end();
    const {name,arguments:args}=body.params;
    if(options.tools){
      if(!options.tools(plugin).some(tool=>tool.name===name)||args?.probe!=='read-only')return res.status(400).end();
      calls.push(plugin+':'+name);
      return reply({content:[{type:'text',text:plugin+':'+name}]});
    }
    const space=req.get('x-mcp-workspace-space'),actor=req.get('x-mcp-workspace-key-id');
    if(!actor||!space||space!==(args.ref??args.input)?.spaceId)return res.status(403).end();
    calls.push(plugin+':'+name);
    if(name==='workspace_artifact_ticket'){
      const original=files.get(plugin+'/'+args.file);
      if(!original||original.space!==space)return res.status(403).end();
      return reply({content:[],structuredContent:{key:ticket}});
    }
    if(name==='workspace_result')return reply({content:[],structuredContent:products.get(args.stepId)});
    if(name!=='workspace_transform'||!args.transferToken||JSON.stringify(args).includes(ticket))return res.status(400).end();
    if(!controls.noRead){
      const headers={authorization:'Bearer '+args.transferToken};
      const response=await fetch(origin+base+'/input',{headers});
      const content=await response.text();
      redemptions.push(response.status);
      const duplicate=await fetch(origin+base+'/input',{headers});
      redemptions.push(duplicate.status);
      await duplicate.text();
      if(response.status!==200||'sha256:'+digest(content)!==args.input.digest)return reply({content:[],isError:true});
      controls.afterRead();
    }
    const file=args.stepId+(plugin===ids[1]?'.glb':'.pptx');
    const doc={type:args.outputType,space:args.input.spaceId,content:'fixture:'+plugin+':'+args.input.digest};
    files.set(plugin+'/'+file,doc);
    const out={stepId:args.stepId,inputDigest:args.input.digest,file,key:ticket};
    products.set(args.stepId,out);
    if(controls.lost){controls.lost=false;return res.status(503).end();}
    return reply({content:[],structuredContent:controls.corrupt?{...out,inputDigest:'wrong'}:out});
  });
  const backend=await listen(t,upstream);
  const controller=new PluginRuntimeController(store,{masterKey:randomBytes(32),retryDelaysMs:[]});
  function register(plugin:string){
    store.registerPlugin(validatePluginManifest({schemaVersion:1,id:plugin,version:'1.0.0',capabilities:['mcp'],
      runtime:{kind:'remote',url:backend+'/'+plugin+'/mcp',healthUrl:backend+'/'+plugin+'/health'},artifacts:{path:'/'+plugin+'/files'},
      config:[{key:'MCP_UPSTREAM_TOKEN',type:'secret'}]}));
    controller.config.update(plugin,{values:{MCP_UPSTREAM_TOKEN:'fixture-service-'+plugin}});
    store.setPluginDesiredState(plugin,'enabled');
  }
  for(const plugin of ids)register(plugin);
  const editor=issuePluginKey(store,'Editor',ids),spaceId=editor.record.spaceId;
  const viewer=issuePluginKey(store,'Viewer',ids,spaceId);
  const reviewer=issuePluginKey(store,'Approver',ids,spaceId);
  const narrow=issuePluginKey(store,'Scoped',[ids[1]],spaceId);
  const other=issuePluginKey(store,'Other',ids);
  const path='/api/admin/workspaces/'+spaceId;
  const members=[{keyId:editor.record.id,role:'editor'},{keyId:viewer.record.id,role:'viewer'},
    {keyId:reviewer.record.id,role:'approver'},{keyId:narrow.record.id,role:'editor'}];
  const file='district.geojson',inputId=randomUUID();
  files.set(ids[0]+'/'+file,{space:spaceId,type:mime.map,content:geo});
  const start=async()=>{
    controller.start();
    await Promise.all(ids.map(id=>controller.waitForState(id,'ready',4000)));
    origin=await listen(t,makeApp(store,{admin,tokens:new Map(),sharePublicBase:undefined,discovery:options.discovery},controller));};
  await start();
  const raw=async(path:string,token:string,method='GET',body?:unknown,headers:Record<string,string>={})=>
    fetch(origin+path,{method,headers:{authorization:'Bearer '+token,...(body===undefined?{}:{'content-type':'application/json'}),...headers},body:JSON.stringify(body)});
  async function api(path:string,token:string,method='GET',body?:unknown,status=200,headers?:Record<string,string>){
    const response=await raw(path,token,method,body,headers);
    const data=await response.json();
    assert.equal(response.status,status,method+' '+path+': '+JSON.stringify(data).slice(0,180));
    return data;
  }
  const save=await api(path,admin,'PUT',{expectedRevision:0,description:'测试片区',members});
  await api('/api/admin/workspaces/'+other.record.spaceId,admin,'PUT',{expectedRevision:0,description:'另一个项目',members:[{keyId:other.record.id,role:'editor'}]});
  const artifact=base+'/artifacts/'+inputId;
  const source={producer:ids[0],file,expectedRevision:0};
  const publish=()=>api(artifact,editor.key,'PUT',source,201,{'x-mcp-artifact-key':ticket});
  const plan={input:{artifactId:inputId,revision:1},steps:[{pluginId:ids[1],type:mime.model},{pluginId:ids[2],type:mime.slides}]};
  const runId=randomUUID(),run=base+'/runs/'+runId;
  return {get origin(){return origin;},store,api,raw,source,path,artifact,publish,register,editor,reviewer,viewer,narrow,other,admin,ticket,members,
    ready:(id:string)=>controller.waitForState(id,'ready',4000),
    save,files,geo,controls,plan,runId,run,spaceId,inputId,calls,redemptions,restart:async()=>{await controller.close();await store.close();await store.init();await start();}};
}
