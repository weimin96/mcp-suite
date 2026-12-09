import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {versionExportPath} from '@modra/shared';
import {api} from './test-http-fixture.js';

test('MCP and history download use a committed, space-scoped snapshot, not the latest model', {timeout:30000},async t=>{
  const admin=randomBytes(32).toString('hex'),req=await api(t,{MODRA_ADMIN_TOKEN:admin});
  const issue=async(name:string)=>{
    const response=await req('/api/admin/keys','POST',admin,{name,grants:['modra']});
    assert.equal(response.status,201);return (await response.json()).key as string;
  };
  const key=await issue('owner'),other=await issue('different space');
  const create=await req('/api/projects','POST',key,{name:'snapshot example'});
  assert.equal(create.status,201);
  const project=await create.json(),id=project.id,path='/api/projects/'+id;
  const tool=async(name:string,args:Record<string,unknown>,credential=key)=>{
    const response=await req('/mcp','POST',credential,{jsonrpc:'2.0',id:1,method:'tools/call',
      params:{name,arguments:{projectId:id,...args}}},{accept:'application/json, text/event-stream'});
    assert.equal(response.status,200);
    const envelope=await response.json();assert.ok(envelope.result,JSON.stringify(envelope.error));
    return envelope.result as {isError?:boolean;content:{text:string}[]};
  };
  const link=async(source:'v1'|'v2',revision:number,format:'glb'|'obj'|'stl')=>{
    const result=await tool('model_version_export',{source,revision,format});
    assert.ok(!result.isError,result.content[0].text);
    const out=JSON.parse(result.content[0].text);
    assert.equal(out.projectId,id);assert.equal(out.revision,revision);assert.equal(out.source,source);
    assert.match(out.digest,/^[a-f\d]{64}$/);
    assert.equal(out.downloadPath,versionExportPath(id,revision,format,{source,digest:out.digest}));
    return out.downloadPath as string;
  };
  const download=async(url:string)=>{
    const response=await req(url,'GET',key);assert.equal(response.status,200);
    return Buffer.from(await response.arrayBuffer());
  };
  const xMin=(obj:Buffer)=>{
    const xs=Array.from(obj.toString().matchAll(/^v ([^ ]+) /gm),m=>Number(m[1]));
    assert.ok(xs.length>=8);return Math.min(...xs);
  };

  const v1=await link('v1',1,'obj'),original=await download(v1);
  const live=await tool('model_export',{format:'obj'});
  assert.ok(!live.isError);const guarded=JSON.parse(live.content[0].text).downloadPath;
  assert.equal((await req(path+'/native-instances','POST',key,{})).status,201);
  const native=await link('v2',1,'obj'),beforeNative=await download(native);
  const history=await (await req(path+'/native-instances/history','GET',key)).json();
  assert.equal(versionExportPath(id,1,'obj',{source:'v2',digest:history.items[0].sha256}),native);
  const [x,y,z]=project.objects[0].position;
  const change=await req(path+'/commit','POST',key,{baseRevision:1,commands:[{
    op:'update',id:project.objects[0].id,patch:{position:[x+100,y,z]}}]});
  assert.equal(change.status,200);const head=await change.json();assert.equal(head.revision,2);
  const historyBefore=await (await req(path+'/versions','GET',key)).json();
  assert.deepEqual(await download(v1),original);
  assert.equal(xMin(await download(await link('v1',2,'obj')))-xMin(original),100);
  assert.deepEqual(await download(native),beforeNative);
  assert.equal((await req(guarded,'GET',key)).status,409);
  const glb=await download(await link('v1',1,'glb')),stl=await download(await link('v1',1,'stl'));
  assert.equal(glb.toString('ascii',0,4),'glTF');assert.equal(glb.readUInt32LE(8),glb.length);
  assert.ok(stl.readUInt32LE(80)>0);assert.equal(stl.length,84+50*stl.readUInt32LE(80));
  assert.deepEqual(await (await req(path,'GET',key)).json(),head);
  assert.deepEqual(await (await req(path+'/versions','GET',key)).json(),historyBefore);

  assert.equal((await req(v1,'GET')).status,401);
  assert.equal((await req(v1,'GET',other)).status,404);
  assert.ok((await tool('model_version_export',{source:'v1',revision:1,format:'obj'},other)).isError);
  assert.equal((await req(v1.replace('/versions/1/','/versions/999/'),'GET',key)).status,404);
  assert.ok((await tool('model_version_export',{source:'v2',revision:999,format:'obj'})).isError);
  assert.equal((await req(path+'/versions/1/export?source=v2&format=obj','GET',key)).status,400);
  assert.equal((await req(v1.replace('source=v1','source=invalid'),'GET',key)).status,400);
  assert.equal((await req(path+'/native-instances','DELETE',key,{baseRevision:1})).status,200);
  assert.equal((await req(native,'GET',key)).status,404);
  assert.equal((await req(path+'/native-instances','POST',key,{})).status,201);
  assert.equal((await req(native,'GET',key)).status,409);
  const replacement=await link('v2',1,'obj');
  assert.notEqual(native,replacement);assert.equal(xMin(await download(replacement))-xMin(beforeNative),100);
  assert.deepEqual(await download(v1),original);
  const activate=await req(path+'/primary-format/v2','POST',key,{legacyRevision:2,nativeRevision:1});
  assert.equal(activate.status,200);
  assert.deepEqual(await download(v1),original,'source:v1 must stay an actual v1 snapshot after activation');
  assert.equal(xMin(await download(replacement))-xMin(original),100);
  assert.equal((await req(native,'GET',key)).status,409);
});
