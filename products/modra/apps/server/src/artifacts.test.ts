import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {existsSync} from 'node:fs';
import {api} from './test-http-fixture.js';
import {createObject} from '@modra/shared';
import {cadExecutable,exportCadObject,inspectCad} from './cad-kernel.js';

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
    {op:'update',id:objectId,patch:{rotation:[15,25,10]}}
  ]})).status,200);
  assert.equal((await get(artifact.downloadPath)).status,409);
  const rotated=await tool('model_export_step',{objectId});
  assert.equal(rotated.revision,3);
  assert.equal(rotated.inspection.valid,true);
  close(rotated.inspection.volume,384000);
  // The persisted rotation is applied around the saved world position. Compare
  // the exact STEP bounds with the Rust mesh bounds mapped from Y-up to Z-up.
  const meshResponse=await get(path+'/mesh?revision='+rotated.revision);
  assert.equal(meshResponse.status,200);
  const mesh=await meshResponse.json() as {bounds:{min:number[];max:number[]}};
  const expected={min:[mesh.bounds.min[0],-mesh.bounds.max[2],mesh.bounds.min[1]],
    max:[mesh.bounds.max[0],-mesh.bounds.min[2],mesh.bounds.max[1]]};
  for(const side of ['min','max'] as const)
    rotated.inspection.bounds[side].forEach((value:number,index:number)=>
      assert.ok(Math.abs(value-expected[side][index]!)<1e-4,`${side}[${index}]`));
  const rotatedDownload=await get(rotated.downloadPath);
  assert.equal(rotatedDownload.status,200);
  const rotatedStep=Buffer.from(await rotatedDownload.arrayBuffer());
  assert.equal(rotatedStep.length,rotated.byteLength);
  assert.match(rotatedStep.toString(),/^ISO-10303-21;/);
  assert.match(rotatedStep.toString(),/MANIFOLD_SOLID_BREP/);
  const tube=createObject('tube','Tube');
  assert.equal((await post(path+'/commit',{baseRevision:3,commands:[{op:'add',object:tube}]})).status,200);
  const tubeArtifact=await tool('model_export_step',{objectId:tube.id});
  assert.equal(tubeArtifact.revision,4);
  close(tubeArtifact.inspection.volume,Math.PI*(20**2-10**2)*40);
  const tubeDownload=await get(tubeArtifact.downloadPath);
  assert.equal(tubeDownload.status,200);
  const imported=await tool('model_cad_inspect',{
    stepBase64:Buffer.from(await tubeDownload.arrayBuffer()).toString('base64'),
    commands:[{op:'import_step',id:'tube'},{op:'inspect',id:'tube'}],
    selection:{kind:'face',id:'tube',surfaceKind:'cylinder',area:2*Math.PI*20*40}
  });
  close(imported.results[1].volume,tubeArtifact.inspection.volume);
  assert.equal(imported.selection.surface_kind,'cylinder');
  const common=await tool('model_cad_inspect',{commands:[
    {op:'box',id:'a',size:[10,10,10],origin:[0,0,0]},
    {op:'box',id:'b',size:[10,10,10],origin:[2,0,0]}
  ],intersection:{target:'a',tool:'b'}});
  close(common.intersection.volumeMm3,800);

});

test('native OCCT measures distance and applies exact transforms without mutating the source',{
  timeout:30000,skip:existsSync(cadBin)?false:'OCCT 8.0.2 CLI binary unavailable'
},async t=>{
  const {tool,call}=await fixture(t,{MODRA_CAD_KERNEL_BIN:cadBin});
  const inspected=await tool('model_cad_inspect',{commands:[
    {op:'box',id:'a',size:[10,20,30],origin:[0,0,0]},
    {op:'box',id:'b',size:[10,20,30],origin:[25,0,0]},
    {op:'distance',a:'a',b:'b'},
    {op:'translate',id:'moved',source:'a',offset:[100,0,0]},
    {op:'inspect',id:'moved'},
    {op:'rotate',id:'rotated',source:'a',origin:[0,0,0],axis:[0,1,0],angle_radians:Math.PI/2},
    {op:'inspect',id:'rotated'},
    {op:'scale',id:'scaled',source:'a',center:[0,0,0],factor:2},
    {op:'inspect',id:'scaled'},
    {op:'inspect',id:'a'}
  ]});
  const results=inspected.results as any[];
  close(results[2].distance,15);
  close(results[2].on_a[0],10);
  close(results[2].on_b[0],25);
  const assertBounds=(actual:typeof results[0],min:number[],max:number[])=>{
    actual.bounds.min.forEach((value:number,index:number)=>close(value,min[index]!));
    actual.bounds.max.forEach((value:number,index:number)=>close(value,max[index]!));
  };
  assertBounds(results[4],[100,0,0],[110,20,30]);
  close(results[4].volume,6000);
  close(results[4].center_of_mass[0],105);
  assertBounds(results[6],[0,0,-10],[30,20,0]);
  close(results[6].volume,6000);
  close(results[6].center_of_mass[2],-5);
  assertBounds(results[8],[0,0,0],[20,40,60]);
  close(results[8].volume,48000);
  close(results[8].center_of_mass[0],10);
  assertBounds(results[9],[0,0,0],[10,20,30]);
  close(results[9].volume,6000);
  for(const origin of [[10,0,0],[5,0,0]] as const){
    const contact=await tool('model_cad_inspect',{commands:[
      {op:'box',id:'a',size:[10,10,10],origin:[0,0,0]},
      {op:'box',id:'b',size:[10,10,10],origin},
      {op:'distance',a:'a',b:'b'}
    ]});
    close((contact.results as any[])[2].distance,0);
  }
  const invalidAxis=await call('model_cad_inspect',{commands:[
    {op:'box',id:'x',size:[1,1,1],origin:[0,0,0]},
    {op:'rotate',id:'r',source:'x',origin:[0,0,0],axis:[0,0,0],angle_radians:1}
  ]});
  assert.equal(invalidAxis.isError,true);
  const invalidFactor=await call('model_cad_inspect',{commands:[
    {op:'box',id:'x',size:[1,1,1],origin:[0,0,0]},
    {op:'scale',id:'s',source:'x',center:[0,0,0],factor:0}
  ]});
  assert.equal(invalidFactor.isError,true);
});

const close=(actual:number,expected:number)=>assert.ok(Math.abs(actual-expected)<1e-6*Math.max(1,expected),
  `expected ${expected}, got ${actual}`);

test('OCCT exports all exact primitives and inspects imported STEP and assembly queries',{
  skip:existsSync(cadBin)?false:'OCCT 8.0.2 CLI binary unavailable'
},()=>{
  const cases=[
    ['box',[2,3,4],40**3*24],['sphere',[2,2,2],4/3*Math.PI*40**3],
    ['cylinder',[2,3,2],Math.PI*40**2*120],['cone',[2,3,2],Math.PI*120*(40**2+40*10+10**2)/3],
    ['tube',[2,3,2],Math.PI*(40**2-20**2)*120],['torus',[2,2,2],2*Math.PI**2*40*20**2]
  ] as const;
  for(const [kind,scale,volume] of cases){
    const object=createObject(kind,kind);
    object.params.topRadius=5;
    object.position=[13,17,19];
    object.rotation=[15,25,10];
    object.scale=[...scale];
    const project={id:'test',name:'test',revision:1,unit:'mm' as const,objects:[object],createdAt:'',updatedAt:''};
    const artifact=exportCadObject(project,object);
    close(artifact.inspection.volume,volume);
    const roundTrip=inspectCad([{op:'import_step',id:'input'},{op:'inspect',id:'input'}],
      artifact.buffer.toString('base64'));
    const imported=roundTrip.results[1] as typeof artifact.inspection;
    close(imported.volume,volume);
    for(const side of ['min','max'] as const)
      imported.bounds[side].forEach((value,index)=>close(value,artifact.inspection.bounds[side][index]!));
    if(kind!=='box'){
      object.scale=[1,1,2];
      assert.throws(()=>exportCadObject(project,object),/非均匀缩放/);
    }
  }
  const objects=[createObject('box','base'),createObject('box','union'),createObject('cylinder','cutter')];
  const [base,extension,cutter]=objects as [typeof objects[number],typeof objects[number],typeof objects[number]];
  extension.position=[30,20,0];
  cutter.position=[30,20,0];
  cutter.params={...cutter.params,radius:5,height:60};
  base.modifiers=[
    {id:'union',toolId:extension.id,operation:'union'},
    {id:'cut',toolId:cutter.id,operation:'subtract'}
  ];
  const project={id:'test',name:'test',revision:1,unit:'mm' as const,objects,createdAt:'',updatedAt:''};
  close(exportCadObject(project,base).inspection.volume,70*40**2-Math.PI*25*40);
  base.modifiers[0]!.enabled=false;
  close(exportCadObject(project,base).inspection.volume,40**3);
  assert.throws(()=>exportCadObject(project,cutter),/布尔工具/);
  const commands=[
    {op:'box',id:'base',size:[10,10,10],origin:[0,0,0]},
    {op:'box',id:'tool',size:[10,10,10],origin:[2,0,0]}
  ] as Parameters<typeof inspectCad>[0];
  const selected=inspectCad(commands,undefined,{id:'base',kind:'face',surfaceKind:'plane',center:[0,5,5]},
    {target:'base',tool:'tool'});
  assert.match(selected.selection!.id,/^base\/face\//);
  close(selected.intersection!.volumeMm3,800);
  const edge=inspectCad(commands,undefined,{id:'base',kind:'edge',curveKind:'line',center:[5,0,0],length:10});
  assert.match(edge.selection!.id,/^base\/edge\//);
  assert.throws(()=>inspectCad(commands,undefined,{id:'base',kind:'face',surfaceKind:'plane'}),/歧义/);
  for(const x of [10,20]){
    commands[1]={op:'box',id:'tool',size:[10,10,10],origin:[x,0,0]};
    assert.equal(inspectCad(commands,undefined,undefined,{target:'base',tool:'tool'}).intersection!.volumeMm3,0);
  }
});

test('IFC downloads only the authorized and guarded saved v1 or v2 head',{timeout:30000},async t=>{
  const {project,path,other,tool,get,post}=await fixture(t);
  const v1=await tool('model_export_ifc');
  assert.equal(v1.source,'v1');
  assert.equal(v1.revision,1);
  const download=await get(v1.downloadPath);
  assert.equal(download.status,200);
  assert.match(download.headers.get('content-type')!,/^application\/x-step/);
  assert.equal(download.headers.get('content-disposition'),'attachment; filename="model-v1-r1.ifc"');
  assert.equal((await download.arrayBuffer()).byteLength,v1.byteLength);
  assert.equal((await get(v1.downloadPath,other)).status,404);
  assert.equal((await get(v1.downloadPath+'&path=%2Fetc%2Fpasswd')).status,400);
  assert.equal((await get(v1.downloadPath.replace(/digest=[a-f0-9]+/,'digest='+'0'.repeat(64)))).status,409);

  assert.equal((await post(path+'/native-instances',{})).status,201);
  const changed=await post(path+'/native-instances/commands',{baseRevision:1,commands:[
    {op:'instantiate',sourceId:project.objects[0].id,id:crypto.randomUUID(),position:[115,2,9]}
  ]});
  assert.equal(changed.status,200);
  assert.equal((await post(path+'/primary-format/v2',{legacyRevision:1,nativeRevision:2})).status,200);
  assert.equal((await get(v1.downloadPath)).status,409);
  const v2=await tool('model_export_ifc');
  assert.equal(v2.source,'v2');
  assert.equal(v2.revision,2);
  const current=await get(v2.downloadPath);
  assert.equal(current.status,200);
  assert.equal((await current.arrayBuffer()).byteLength,v2.byteLength);
  assert.ok(v2.byteLength>v1.byteLength,'v2 contains the newly saved instance');
});
