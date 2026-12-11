import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {test,type TestContext} from 'node:test';
import type {ModelExecuteInput} from './model-execute.js';
import type {Project} from '@modra/shared';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {mcpServer} from './mcp.js';
import {createRemoteService} from './remote-service.js';
import {summarizeQuality} from './model-execute.js';
import {api,rootFor} from './test-http-fixture.js';

async function httpRpc(t:TestContext){
  const token=randomBytes(32).toString('hex');
  const req=await api(t,{MODRA_API_TOKEN:token});
  return async(method:string,params?:unknown,headers:Record<string,string>={})=>{
    const response=await req('/mcp','POST',token,{jsonrpc:'2.0',id:1,method,params},
      {accept:'application/json, text/event-stream',...headers});
    assert.equal(response.status,200,await response.clone().text());
    const message=await response.json();
    assert.ok(message.result,JSON.stringify(message.error));
    return message.result;
  };
}

async function memoryRpc(t:TestContext){
  const pool=createRemoteService({projectRoot:rootFor(t)});
  const clients:Client[]=[];
  t.after(async()=>{
    await Promise.all(clients.map(client=>client.close()));
    await pool.close();
  });
  const connect=async(compact:boolean)=>{
    const server=mcpServer(pool.forSpace('default'),undefined,undefined,compact);
    const [clientWire,serverWire]=InMemoryTransport.createLinkedPair();
    const client=new Client({name:'agent-regression',version:'1.0.0'});
    await server.connect(serverWire);
    await client.connect(clientWire);
    clients.push(client);
    return client;
  };
  const full=await connect(false);
  return async(method:string,params?:unknown,headers:Record<string,string>={})=>{
    if(method==='tools/list'){
      const client=headers['x-modra-tool-profile']==='compact'?await connect(true):full;
      return client.listTools();
    }
    assert.equal(method,'tools/call');
    return full.callTool(params as Parameters<Client['callTool']>[0]);
  };
}

async function fixture(t:TestContext,transport:'HTTP'|'in-memory'){
  const rpc=await (transport==='HTTP'?httpRpc(t):memoryRpc(t));
  const call=(name:string,args:Record<string,unknown>)=>rpc('tools/call',{name,arguments:args});
  const read=(result:{isError?:boolean;content:{text:string}[]})=>{
    assert.ok(!result.isError,result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  const project:Project=read(await call('project_create',{name:'bounded modeling'}));
  const execute=(commands:unknown,extra:Record<string,unknown>={})=>
    call('model_execute',{projectId:project.id,baseRevision:project.revision,commands,...extra});
  const get=(name:string)=>call(name,{projectId:project.id}).then(read);
  return {rpc,call,read,project,execute,get};
}

async function checksBatch(t:TestContext,transport:'HTTP'|'in-memory'){
  const {rpc,read,project,execute,get}=await fixture(t,transport);
  const {tools}=await rpc('tools/list');
  const toolNames=tools.map((tool:{name:string})=>tool.name);
  for(const name of ['model_execute','model_preview','model_commit','model_add_primitive','model_update_object','model_boolean'])
    assert.ok(toolNames.includes(name),name);
  const {inputSchema}=tools.find((tool:{name:string})=>tool.name==='model_execute');
  const commandsSchema=inputSchema.properties.commands;
  assert.equal(commandsSchema.minItems,1);
  assert.equal(commandsSchema.maxItems,80);
  const variants=commandsSchema.items.anyOf??commandsSchema.items.oneOf;
  assert.deepEqual(variants.map((variant:{properties:{op:{const:string}}})=>variant.properties.op.const),
    ['add','update','remove','boolean','instantiate','detach','geometry_update']);
  const compact=await rpc('tools/list',undefined,{'x-modra-tool-profile':'compact'});
  assert.deepEqual(compact.tools.map((tool:{name:string})=>tool.name).sort(),
    ['model_agent_inspect','model_describe','model_execute','model_validate','project_create','project_list']);
  assert.ok(JSON.stringify(compact.tools).length<JSON.stringify(tools).length);

  const target=project.objects[0].id;
  const commands=[
    {op:'add',kind:'cylinder',alias:'cutter',params:{radius:7,height:60},position:[4,20,0]},
    {op:'update',id:{alias:'cutter'},patch:{name:'Through-hole cutter'}},
    {op:'boolean',targetId:target,toolId:{alias:'cutter'},operation:'subtract'},
    {op:'add',kind:'box',alias:'temporary'},
    {op:'remove',id:{alias:'temporary'}}
  ];
  const preview=read(await execute(commands));
  assert.equal(preview.mode,'preview');
  assert.equal(preview.baseRevision,1);
  assert.match(preview.previewId,/^[\da-f-]{36}$/);
  assert.equal(preview.quality.valid,true);
  assert.deepEqual(await get('project_get'),project);
  assert.deepEqual((await get('project_history')).map((item:{revision:number})=>item.revision),[1]);

  const committed=read(await execute(commands,{mode:'commit'}));
  assert.equal(committed.mode,'commit');
  assert.equal(committed.revision,2);
  assert.deepEqual(committed.quality,preview.quality);
  assert.deepEqual(new Set(committed.changedIds),new Set([target,committed.aliases.cutter,committed.aliases.temporary]));
  assert.equal(committed.changedIds.length,3);
  assert.equal(committed.featureIds.length,1);
  const persisted:Project=await get('project_get');
  assert.equal(persisted.revision,2);
  assert.equal(persisted.objects.length,2);
  assert.equal(persisted.objects.find(o=>o.id===committed.aliases.cutter)?.name,'Through-hole cutter');
  assert.deepEqual(persisted.objects.find(o=>o.id===target)?.modifiers,[{
    id:committed.featureIds[0],toolId:committed.aliases.cutter,operation:'subtract'
  }]);
  assert.deepEqual((await get('project_history')).map((item:{revision:number})=>item.revision),[2,1]);

  const stale=await execute([{op:'remove',id:target}],{mode:'commit'});
  assert.equal(stale.isError,true);
  assert.match(stale.content[0].text,/版本已变化/);
  assert.deepEqual(await get('project_get'),persisted);
}

async function checksAuthority(t:TestContext,transport:'HTTP'|'in-memory'){
  const {call,read,project,execute,get}=await fixture(t,transport);
  const target=project.objects[0].id;
  const add={op:'add',kind:'box',alias:'box'};
  const rejected=async(commands:unknown,message?:RegExp)=>{
    const result=await execute(commands,{mode:'commit'});
    assert.equal(result.isError,true,JSON.stringify(result));
    if(message)assert.match(result.content[0].text,message);
  };
  await rejected([add,add],/重复对象别名/);
  await rejected([{op:'remove',id:{alias:'box'}},add],/未知对象别名/);
  await rejected([add,{op:'update',id:randomUUID(),patch:{name:'missing'}}],/找不到要修改的对象/);
  await rejected([add,{op:'script',code:'return 1'}]);
  await rejected([{op:'remove',id:{select:{kind:'box',face:'top'}}}]);
  await rejected([{...add,code:'return 1'}]);
  await rejected('return 1');
  await rejected([]);
  await rejected(Array.from({length:81},()=>add));
  assert.deepEqual(await get('project_get'),project);
  assert.deepEqual((await get('project_history')).map((item:{revision:number})=>item.revision),[1]);

  await get('model_native_branch_create');
  read(await call('model_primary_activate_v2',{projectId:project.id,legacyRevision:1,nativeRevision:1}));
  const v2=await get('project_get');
  const history=await get('project_history');
  const update=[{op:'update',id:target,patch:{name:'native'}}];
  const preview=read(await execute(update));
  assert.equal(preview.format,'v2');
  assert.equal(preview.previewId,undefined);
  assert.deepEqual(preview.diff.scene.updated,[target]);
  await rejected(update.map(step=>({...step,patch:{params:project.objects[0].params}})),/geometry_update/);
  assert.deepEqual(await get('project_get'),v2);
  assert.deepEqual(await get('project_history'),history);
  const committed=read(await execute(update,{mode:'commit',format:'v2'}));
  assert.equal(committed.revision,2);
  assert.equal((await get('project_get')).objects[0].name,'native');
  const legacy=read(await call('model_legacy_snapshot',{projectId:project.id,revision:1}));
  assert.deepEqual(legacy,project);
}

for(const transport of ['HTTP','in-memory'] as const){
  test(transport+' MCP model_execute advertises the DSL, previews by default and commits a single version',
    {timeout:20000},t=>checksBatch(t,transport));
  test(transport+' MCP model_execute rejects invalid batches atomically and preserves v2 authority',
    {timeout:20000},t=>checksAuthority(t,transport));
}

test('Worker v1 resolves exact names, world origins and earlier aliases against the right snapshot',async t=>{
  const pool=createRemoteService({projectRoot:rootFor(t)});
  t.after(()=>pool.close());
  const service=pool.forSpace('default');
  const project=await service.create('selector regression');
  const id=project.id;
  const original=project.objects[0];
  const result=await service.agentExecute(id,1,{mode:'commit',commands:[
    {op:'add',kind:'box',alias:'other',name:original.name,position:[100,20,0]},
    {op:'add',kind:'profile',alias:'profile',position:[200,20,0]},
    {op:'add',kind:'extrusion',alias:'solid',position:[240,20,0],profileRef:{alias:'profile'}}
  ]});
  assert.equal((await service.get(id)).objects.find(o=>o.id===result.aliases.solid)?.profileRef,result.aliases.profile);
  await assert.rejects(service.agentExecute(id,2,{mode:'commit',commands:[
    {op:'update',id:{select:{name:original.name,kind:'box'}},patch:{name:'ambiguous'}}
  ]}),new RegExp([original.id,result.aliases.other].sort().join(', ')));
  const preview=await service.agentExecute(id,2,{mode:'preview',commands:[
    {op:'update',id:{select:{kind:'box',near:{position:[100,20,0],radius:0}}},patch:{name:'selected'}}
  ]});
  assert.deepEqual(preview.diff.objects.updated,[result.aliases.other]);
  assert.equal((await service.get(id)).revision,2);
  assert.ok('previewId' in preview&&preview.previewId);
  await service.commit(id,2,'test',{previewId:preview.previewId});
  assert.equal((await service.get(id)).objects.find(o=>o.id===result.aliases.other)?.name,'selected');
  assert.deepEqual((await service.agentInspect(id,1,1)).objects.map(o=>o.id),[result.aliases.other]);
  assert.equal((await service.agentValidate(id,3)).quality.status,'valid');
  await assert.rejects(service.agentValidate(id,2),/版本已变化/);
});

test('Worker v2 agent preview leaves both histories alone and commit preserves shared definitions and source links',async t=>{
  const pool=createRemoteService({projectRoot:rootFor(t)});
  t.after(()=>pool.close());
  const service=pool.forSpace('default');
  const project=await service.create('native regression');
  const id=project.id,target=project.objects[0];
  await service.nativeCreate(id);
  await assert.rejects(service.agentExecute(id,1,{format:'v2',mode:'commit',commands:[
    {op:'remove',id:target.id}
  ]}),/权威模型格式已变化/);
  await service.activatePrimaryV2(id,1,1);
  const before=await service.nativeRead(id);
  const commands=[
    {op:'add',kind:'profile',alias:'profile',position:[200,20,0]},
    {op:'add',kind:'extrusion',alias:'solid',position:[240,20,0]},
    {op:'update',id:{alias:'solid'},patch:{profileRef:{alias:'profile'},name:'linked solid'}},
    {op:'instantiate',sourceId:{alias:'solid'},alias:'instance',position:[300,20,0]},
    {op:'geometry_update',geometryId:target.id,patch:{params:{...target.params,width:34}}}
  ] satisfies ModelExecuteInput['commands'];
  const preview=await service.agentExecute(id,1,{format:'v2',mode:'preview',commands:[...commands]});
  assert.equal(preview.quality.status,'valid');
  assert.equal('previewId' in preview,false);
  assert.deepEqual(await service.nativeRead(id),before);
  assert.equal((await service.nativeHistory(id)).total,1);
  await assert.rejects(service.agentExecute(id,1,{format:'v2',mode:'commit',commands:[
    ...commands,{op:'remove',id:{alias:'profile'}}
  ]}),/仍被特征/);
  assert.deepEqual(await service.nativeRead(id),before);
  const commit=await service.agentExecute(id,1,{format:'v2',mode:'commit',commands:[...commands]});
  const after=(await service.nativeRead(id)).document;
  const {profile,solid,instance}=commit.aliases;
  assert.equal(after.scene.find(o=>o.id===solid)?.geometryId,after.scene.find(o=>o.id===instance)?.geometryId);
  assert.deepEqual(after.features.sources.filter(link=>link.sourceId===profile).map(link=>link.targetId),[solid,instance]);
  assert.deepEqual(await service.legacyVersion(id,1),project);
  assert.equal((await service.primaryStatus(id)).revision,2);
  assert.equal((await service.nativeHistory(id)).total,2);
  const duplicateWrites=await Promise.allSettled(['one','two'].map(name=>
    service.agentExecute(id,2,{format:'v2',mode:'commit',commands:[
      {op:'update',id:instance,patch:{name}}
    ]})));
  assert.equal(duplicateWrites.filter(result=>result.status==='fulfilled').length,1);
  const conflict=duplicateWrites.find(result=>result.status==='rejected');
  assert.match(String(conflict?.reason),/版本已变化/);
  assert.equal((await service.nativeHistory(id)).total,3);
});

test('quality summary distinguishes incompleteness and preserves bounded issue details',()=>{
  const issue={code:'self_intersection_incomplete',severity:'error',count:20,objectId:randomUUID(),
    objectName:'draft',description:'budget exhausted'} as const;
  const quality=summarizeQuality({valid:false,selfIntersectionComplete:false,triangles:12,checkedParts:1,
    boundaryEdges:0,nonManifoldEdges:0,degenerateTriangles:0,selfIntersections:0,issues:Array(10).fill(issue)});
  assert.equal(quality.status,'incomplete');
  assert.equal(quality.issueCount,10);
  assert.equal(quality.issues.length,8);
  assert.deepEqual(quality.issues[0],{code:issue.code,count:20,objectId:issue.objectId,severity:'error'});
});
