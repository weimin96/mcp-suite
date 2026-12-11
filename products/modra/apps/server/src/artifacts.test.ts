import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {existsSync} from 'node:fs';
import {api} from './test-http-fixture.js';
import {cadExecutable} from './cad-kernel.js';

async function fixture(t:TestContext,environment:Record<string,string>={}){
  const admin=randomBytes(32).toString('hex');
  const request=await api(t,{MODRA_ADMIN_TOKEN:admin,...environment});
  const issue=async(name:string)=>{
    const response=await request('/api/admin/keys','POST',admin,{name,grants:['modra']});
    assert.equal(response.status,201);
    return (await response.json()).key as string;
  };
  const owner=await issue('owner'),other=await issue('other');
  const created=await request('/api/projects','POST',owner,{name:'Artifacts'});
  assert.equal(created.status,201);
  const project=await created.json();
  const path='/api/projects/'+project.id;
  const call=async(name:string,args:Record<string,unknown>={},key=owner)=>{
    const response=await request('/mcp','POST',key,{jsonrpc:'2.0',id:1,method:'tools/call',
      params:{name,arguments:{projectId:project.id,...args}}},{accept:'application/json, text/event-stream'});
    assert.equal(response.status,200);
    const rpc=await response.json();
    assert.ok(rpc.result,JSON.stringify(rpc));
    return rpc.result;
  };
  const tool=async(name:string,args?:Record<string,unknown>)=>{
    const result=await call(name,args);
    assert.ok(!result.isError,result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  const get=(url:string,key=owner)=>request(url,'GET',key);
  const post=(url:string,body:unknown)=>request(url,'POST',owner,body);
  return {project,path,other,call,tool,get,post};
}

function storedZipEntries(buffer:Buffer){
  const parts=new Map<string,string>();
  let offset=0;
  while(buffer.readUInt32LE(offset)===0x04034b50){
    assert.equal(buffer.readUInt16LE(offset+8),0,'ZIP entry should be stored');
    const size=buffer.readUInt32LE(offset+18),nameLength=buffer.readUInt16LE(offset+26);
    const name=buffer.toString('utf8',offset+30,offset+30+nameLength);
    const start=offset+30+nameLength+buffer.readUInt16LE(offset+28);
    parts.set(name,buffer.toString('utf8',start,start+size));
    offset=start+size;
  }
  assert.equal(buffer.readUInt32LE(offset),0x02014b50);
  assert.equal(buffer.readUInt32LE(buffer.length-22),0x06054b50);
  return parts;
}

test('MCP serves real PNG, SVG and 3MF with guarded links for the authoritative head',{timeout:30000},async t=>{
  const {project,path,other,tool,get,post}=await fixture(t);
  const download=async(name:string,mime:string,args?:Record<string,unknown>)=>{
    const artifact=await tool(name,args);
    assert.equal(artifact.revision,1);
    assert.equal(artifact.source,'v1');
    assert.match(artifact.digest,/^[a-f0-9]{64}$/);
    const response=await get(artifact.downloadPath);
    assert.equal(response.status,200);
    assert.match(response.headers.get('content-type')!,new RegExp('^'+mime));
    assert.match(response.headers.get('content-disposition')!,/^attachment;/);
    assert.equal(response.headers.get('cache-control'),'private, no-store');
    const bytes=Buffer.from(await response.arrayBuffer());
    assert.equal(artifact.byteLength,bytes.length);
    return {bytes,url:artifact.downloadPath as string};
  };
  const png=await download('model_render','image/png',{tileSize:64});
  assert.equal(png.bytes.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
  assert.equal(png.bytes.toString('ascii',12,16),'IHDR');
  assert.deepEqual([png.bytes.readUInt32BE(16),png.bytes.readUInt32BE(20)],[128,128]);
  assert.ok(png.bytes.includes(Buffer.from('IDAT')));
  const svg=await download('model_engineering_drawing','image/svg\\+xml',{view:'right'});
  assert.match(svg.bytes.toString(),/^<svg .*right orthographic mesh projection/);
  assert.match(svg.bytes.toString(),/<text [^>]+>Z 40 mm<\/text>/);
  assert.match(svg.bytes.toString(),/<path stroke=/);
  const threeMf=await download('model_export_3mf','model/3mf');
  const entries=storedZipEntries(threeMf.bytes);
  assert.deepEqual([...entries.keys()],['[Content_Types].xml','_rels/.rels','3D/3dmodel.model']);
  const model=entries.get('3D/3dmodel.model')!;
  assert.match(model,/<model unit="millimeter"/);
  assert.match(model,/<object [^>]+type="model"/);
  assert.match(model,/<triangle v1=/);
  assert.match(model,/<item objectid="2"\/>/);

  assert.equal((await get(threeMf.url,other)).status,404);
  assert.equal((await get(path+'/artifacts?format=3mf&revision=1')).status,400);
  assert.equal((await get(threeMf.url.replace('revision=1','revision=2'))).status,409);
  assert.equal((await get(threeMf.url.replace(/digest=[a-f0-9]+/,'digest='+'0'.repeat(64)))).status,409);
  assert.equal((await post(path+'/native-instances',{})).status,201);
  assert.equal((await post(path+'/primary-format/v2',{legacyRevision:1,nativeRevision:1})).status,200);
  assert.equal((await get(threeMf.url)).status,409);
  const v2=await tool('model_export_3mf');
  assert.equal(v2.source,'v2');
  assert.equal((await get(v2.downloadPath)).status,200);

  const id=crypto.randomUUID();
  const instance=await post(path+'/native-instances/commands',{baseRevision:1,commands:[
    {op:'instantiate',sourceId:project.objects[0].id,id,position:[48,0,0]}
  ]});
  assert.equal(instance.status,200);
  const clearance=await tool('model_clearance',{thresholdMm:10});
  assert.equal(clearance.source,'v2');
  assert.equal(clearance.revision,2);
  assert.equal(clearance.method,'object-aabb');
  assert.equal(clearance.approximate,true);
  assert.equal(clearance.pairCount,1);
  assert.deepEqual(new Set(clearance.pairs[0].objectIds),new Set([project.objects[0].id,id]));
  assert.equal(clearance.pairs[0].relation,'separated');
  assert.equal(clearance.pairs[0].clearanceMm,8);
  assert.equal((await get(v2.downloadPath)).status,409);
});

test('missing exact CAD is independent of mesh artifacts and rejects unsafe command shapes',{timeout:20000},async t=>{
  const {project,path,call,tool,get}=await fixture(t,{MODRA_CAD_KERNEL_BIN:'/nonexistent/modra-cad-kernel'});
  const result=await call('model_cad_inspect',{commands:[{op:'kernel_info'}]});
  assert.equal(result.isError,true);
  assert.equal(result.structuredContent.code,'geometry_unavailable');
  const reject=await call('model_cad_inspect',{commands:[{op:'import_step',id:'input',path:'/etc/passwd'}]});
  assert.equal(reject.isError,true);
  assert.equal(reject.structuredContent,undefined);
  const unavailable=await get(path+'/artifacts?source=v1&revision=1&format=step&objectId='+project.objects[0].id);
  assert.equal(unavailable.status,503);
  assert.equal((await unavailable.json()).code,'geometry_unavailable');
  assert.equal((await get((await tool('model_export_3mf')).downloadPath)).status,200);
});

const cadBin=cadExecutable();
test('native OCCT inspects explicit solids and exports a transformed revision-bound exact box',{
  timeout:30000,skip:existsSync(cadBin)?false:'OCCT 8.0.2 CLI binary unavailable'
},async t=>{
  const {project,path,other,call,tool,get,post}=await fixture(t,{MODRA_CAD_KERNEL_BIN:cadBin});
  const inspected=await tool('model_cad_inspect',{commands:[
    {op:'box',id:'base',size:[10,20,30],origin:[0,0,0]},{op:'inspect',id:'base'}
  ]});
  assert.equal(inspected.engine.version,'8.0.2');
  assert.equal(inspected.input,'explicit-commands');
  assert.equal(inspected.exact,true);
  assert.ok(Math.abs(inspected.results[1].volume-6000)<1e-6);
  const objectId=project.objects[0].id;
  assert.equal((await post(path+'/commit',{baseRevision:1,commands:[
    {op:'update',id:objectId,patch:{position:[10,20,30],scale:[1,2,3]}}
  ]})).status,200);
  const artifact=await tool('model_export_step',{objectId});
  assert.equal(artifact.revision,2);
  assert.equal(artifact.inspection.valid,true);
  assert.ok(Math.abs(artifact.inspection.volume-384000)<1e-6);
  // Compare both bounds in OCCT's Z-up frame against the source dimensions and translation.
  const {min,max}=artifact.inspection.bounds;
  for(const [actual,expected] of [[min,[-10,-90,-20]],[max,[30,30,60]]])
    actual.forEach((value:number,index:number)=>assert.ok(Math.abs(value-expected[index])<1e-4));
  const download=await get(artifact.downloadPath);
  assert.equal(download.status,200);
  assert.match(download.headers.get('content-type')!,/^model\/step/);
  const step=Buffer.from(await download.arrayBuffer());
  assert.equal(step.length,artifact.byteLength);
  assert.match(step.toString(),/^ISO-10303-21;/);
  assert.match(step.toString(),/MANIFOLD_SOLID_BREP/);
  assert.equal((await get(artifact.downloadPath,other)).status,404);
  assert.equal((await post(path+'/commit',{baseRevision:2,commands:[
    {op:'update',id:objectId,patch:{rotation:[0,10,0]}}
  ]})).status,200);
  assert.equal((await get(artifact.downloadPath)).status,409);
  assert.equal((await call('model_export_step',{objectId})).isError,true);
});
