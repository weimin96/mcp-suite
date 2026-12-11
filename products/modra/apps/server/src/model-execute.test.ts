import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {test,type TestContext} from 'node:test';
import type {Project} from '@modra/shared';
import {api} from './test-http-fixture.js';

async function fixture(t:TestContext){
  const token=randomBytes(32).toString('hex');
  const req=await api(t,{MODRA_API_TOKEN:token});
  const rpc=async(method:string,params?:unknown)=>{
    const response=await req('/mcp','POST',token,{jsonrpc:'2.0',id:1,method,params},
      {accept:'application/json, text/event-stream'});
    assert.equal(response.status,200,await response.clone().text());
    const message=await response.json();
    assert.ok(message.result,JSON.stringify(message.error));
    return message.result;
  };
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

test('HTTP MCP model_execute advertises the DSL, previews by default and commits a single version',{timeout:20000},async t=>{
  const {rpc,read,project,execute,get}=await fixture(t);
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
    ['add','update','remove','boolean']);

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
});

test('HTTP MCP model_execute rejects invalid batches atomically and refuses v2 primary',{timeout:20000},async t=>{
  const {call,read,project,execute,get}=await fixture(t);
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
  const update=[{op:'update',id:target,patch:{name:'forbidden'}}];
  const preview=await execute(update);
  assert.equal(preview.isError,true);
  assert.match(preview.content[0].text,/v2 主格式/);
  await rejected(update,/v2 主格式/);
  assert.deepEqual(await get('project_get'),v2);
  assert.deepEqual(await get('project_history'),history);
});
