import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {createObject,type Project,type RevisionObjectComparison} from '@modra/shared';
import {api} from './test-http-fixture.js';
import {compareSnapshots,validateComparison} from './version-comparison.js';

test('complex fields compare actual content but never return large arrays, even at identical length',()=>{
  const object=createObject('polyline'),shape=Array.from({length:2500},(_,i)=>[i,0,i] as [number,number,number]);
  const project:Project={id:randomUUID(),name:'curve',revision:1,unit:'mm',createdAt:'',updatedAt:'',objects:[{...object,path:shape,tower:undefined}]};
  const next=structuredClone(project);next.revision=2;next.objects[0].path![1200][1]=15;
  const result=compareSnapshots(validateComparison({source:'v1',fromRevision:1,toRevision:2}),
    {project,digest:'a'},{project:next,digest:'b'});
  assert.equal(result?.counts.modified,1);
  const summary={collection:'array',count:2500};
  assert.deepEqual(result?.items[0].fields,[{field:'path',before:summary,after:summary}]);
  assert.ok(JSON.stringify(result).length<900);
});

test('real MCP/HTTP read-only object comparison: stable IDs, reverse/paging, native shared edits, revision pins and space isolation',{timeout:35000},async t=>{
  const admin=randomBytes(32).toString('hex'),req=await api(t,{MODRA_ADMIN_TOKEN:admin});
  const issue=async(name:string)=>{
    const r=await req('/api/admin/keys','POST',admin,{name,grants:['modra']});assert.equal(r.status,201);
    return (await r.json()).key as string;
  };
  const key=await issue('owner'),other=await issue('isolated');
  const p:Project=await (await req('/api/projects','POST',key,{name:'object review'})).json(),path='/api/projects/'+p.id;
  const original=p.objects[0],a={...createObject('sphere'),name:original.name},b={...createObject('cone'),name:original.name};
  const post=async(url:string,body:unknown,status=200)=>{
    const r=await req(path+url,'POST',key,body);assert.equal(r.status,status,await r.clone().text());return r.json();
  };
  const query=(input:Record<string,unknown>,credential=key)=>req(path+'/version-comparison?'+
    new URLSearchParams(Object.fromEntries(Object.entries(input).map(([k,v])=>[k,String(v)]))),'GET',credential);
  const http=async(input:Record<string,unknown>):Promise<RevisionObjectComparison>=>{
    const r=await query(input);assert.equal(r.status,200,await r.clone().text());return r.json();
  };
  const tool=async(name:string,input:Record<string,unknown>,credential=key)=>{
    const r=await req('/mcp','POST',credential,{jsonrpc:'2.0',id:1,method:'tools/call',
      params:{name,arguments:{projectId:p.id,...input}}},{accept:'application/json, text/event-stream'});
    assert.equal(r.status,200);return (await r.json()).result as {isError?:boolean;content:{text:string}[]};
  };
  const compare=async(input:Record<string,unknown>):Promise<RevisionObjectComparison>=>{
    const r=await tool('model_version_compare',input);assert.ok(!r.isError,r.content[0].text);return JSON.parse(r.content[0].text);
  };
  await post('/commit',{baseRevision:1,commands:[{op:'add',object:a}]});
  const saved=await post('/commit',{baseRevision:2,commands:[
    {op:'update',id:original.id,patch:{position:[50,20,0]}},{op:'remove',id:a.id},{op:'add',object:b}]});
  const args={source:'v1',fromRevision:2,toRevision:3};
  const forward=await compare(args);assert.deepEqual(await http(args),forward);
  assert.deepEqual(forward.counts,{added:1,removed:1,modified:1,unchanged:0});
  assert.equal(forward.items.find(o=>o.id===a.id)?.status,'removed');
  assert.equal(forward.items.find(o=>o.id===b.id)?.status,'added');
  assert.deepEqual(forward.items.find(o=>o.id===original.id)?.fields,[{field:'position',before:original.position,after:[50,20,0]}]);
  const reverse=await http({...args,fromRevision:3,toRevision:2});assert.equal(reverse.items.find(o=>o.id===a.id)?.status,'added');
  const same=await compare({...args,fromRevision:3});assert.deepEqual(same.counts,{added:0,removed:0,modified:0,unchanged:2});
  assert.deepEqual(same.items,[]);
  const pages=[];for(let i=0;i<3;i++){const row=await http({...args,offset:i,limit:1});pages.push(...row.items);
    assert.equal(row.nextOffset,i===2?null:i+1);}
  assert.deepEqual(pages,forward.items);assert.equal((await query({...args,limit:31})).status,400);
  assert.equal((await query({...args,fromRevision:999})).status,404);assert.equal((await query(args,other)).status,404);
  assert.ok((await tool('model_version_compare',args,other)).isError);
  const historical=await (await req(path+'/versions','GET',key)).json();
  await post('/native-instances',{},201);
  const linked=randomUUID(),detached=randomUUID(),native='/native-instances/commands';
  await post(native,{baseRevision:1,commands:[
    {op:'instantiate',sourceId:original.id,id:linked,position:[100,20,0]},
    {op:'duplicate_independent',sourceId:original.id,id:detached,position:[200,20,0]}]});
  const nativeHead=await post(native,{baseRevision:2,commands:[{op:'geometry_update',geometryId:original.id,
    patch:{params:{...original.params,width:original.params.width+10}}}]});
  const versions=await tool('model_native_branch_history',{}),history=JSON.parse(versions.content[0].text).items;
  const pins={source:'v2',fromRevision:2,toRevision:3,fromDigest:history[1].sha256,toDigest:history[0].sha256};
  const result=await compare(pins);assert.deepEqual(result.counts,{added:0,removed:0,modified:2,unchanged:2});
  assert.deepEqual(result.items.map(o=>o.id).sort(),[linked,original.id].sort());
  for(const o of result.items)assert.deepEqual(o.fields,[{field:'params.width',before:original.params.width,after:original.params.width+10}]);
  assert.deepEqual(await http(pins),result);
  assert.equal((await query({...pins,fromDigest:'0'.repeat(64)})).status,409);
  assert.equal((await query({...args,source:'v2'})).status,400);
  assert.deepEqual(await (await req(path+'/native-instances','GET',key)).json(),nativeHead);
  assert.deepEqual(await (await req(path,'GET',key)).json(),saved);
  assert.deepEqual(await (await req(path+'/versions','GET',key)).json(),historical);
  await post('/primary-format/v2',{legacyRevision:3,nativeRevision:3});
  assert.deepEqual(await compare(args),forward);assert.deepEqual(await compare(pins),result);
});
