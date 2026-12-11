import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdtempSync,rmSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import type {ExactCadView} from '@modra/shared';
import {decodeMeshBinary} from '@modra/shared';
import {ProjectRepository} from './repository.js';
import {ConflictError,ModraService} from './service.js';
import {createRemoteService} from './remote-service.js';
import {mcpServer} from './mcp.js';
import {ExactCadError,parseExactCadSnapshot} from './exact-cad.js';
import {api} from './test-http-fixture.js';

const KERNEL_BINARY=process.env.MODRA_CAD_KERNEL_BIN??process.env.MODRA_CAD_KERNEL??
  '/tmp/modra-t39-occt-target/release/modra-cad-kernel';
const KERNEL_SKIP=existsSync(KERNEL_BINARY)?false:
  `exact CAD kernel not found at ${KERNEL_BINARY}; set MODRA_CAD_KERNEL_BIN`;
process.env.MODRA_CAD_KERNEL_BIN=KERNEL_BINARY;

const PLATE={version:1 as const,units:'mm' as const,features:[
  {id:'plate',kind:'box' as const,size:[20,20,4] as const,origin:[0,0,0] as const}
],outputs:[{id:'plate-out',featureId:'plate'}]};

function closeTo(actual:number,expected:number,tolerance=1e-6){
  assert.ok(Math.abs(actual-expected)<=tolerance,`${actual} != ${expected}`);
}

function volumeOf(view:ExactCadView,index=0):number{
  const output=view.exactCad?.outputs[index];
  assert.ok(output,'expected an exact CAD output');
  return output.volumeMm3;
}

function exactCadService(root:string){
  return new ModraService(new ProjectRepository(root));
}

test('exact CAD commits replay real volume and tessellation, preserve ordinary mesh and survive travel, share and restart',{
  skip:KERNEL_SKIP,timeout:180_000
},async()=>{
  const root=mkdtempSync(join(tmpdir(),'modra-exact-v1-'));
  try{
    const service=exactCadService(root);
    const project=service.create('exact cad v1');
    const originalMesh=service.mesh(project.id);
    const originalGlb=service.export(project.id,'glb');
    const originalQuality=service.quality(project.id).quality;

    const set=await service.exactCadSet(project.id,1,PLATE);
    assert.equal(set.revision,2);
    assert.equal(set.source,'v1');
    closeTo(volumeOf(set),1600,1e-6);
    assert.equal(set.exactCad!.mesh,null);
    assert.equal(set.exactCad!.outputs[0]!.mesh,null);
    assert.match(set.exactCad!.outputs[0]!.stepDownloadPath,
      new RegExp(`/api/projects/${project.id}/exact-cad/step\\?revision=2&outputId=plate-out$`));
    assert.equal(set.exactCad!.outputs[0]!.centerOfMassMm[0],10);

    // The tessellation is real triangle geometry in Modra's Y-up frame. A
    // 20x20x4 OCCT box at the origin becomes [0,0,-20]..[20,4,0].
    const mesh=await service.exactCadMesh(project.id,2,'plate-out');
    assert.equal(mesh.revision,2);
    assert.equal(mesh.outputId,'plate-out');
    assert.equal(mesh.featureId,'plate');
    assert.equal(mesh.mesh.triangles,12);
    assert.equal(mesh.mesh.parts.length,1);
    const part=mesh.mesh.parts[0]!;
    assert.equal(part.id,'plate-out');
    assert.equal(part.name,'plate-out');
    assert.equal(part.positions.length,24*3);
    assert.equal(part.normals.length,part.positions.length);
    assert.equal(part.indices.length,36);
    for(const index of part.indices)assert.ok(index<24,'index must address a tessellated vertex');
    const meshBounds=mesh.mesh.bounds!;
    closeTo(meshBounds.min[0],0);
    closeTo(meshBounds.min[1],0);
    closeTo(meshBounds.min[2],-20);
    closeTo(meshBounds.max[0],20);
    closeTo(meshBounds.max[1],4);
    closeTo(meshBounds.max[2],0);
    await assert.rejects(service.exactCadMesh(project.id,2,'missing-out'),/输出不存在/);

    // The exact document is revision metadata only. It must not alter the
    // ordinary parametric mesh, mesh quality or existing mesh exports.
    assert.deepEqual(service.mesh(project.id).parts,originalMesh.parts);
    assert.deepEqual(service.export(project.id,'glb'),originalGlb);
    assert.deepEqual(service.quality(project.id).quality.valid,originalQuality.valid);
    assert.deepEqual(service.getVersion(project.id,2).exactCad,
      service.get(project.id).exactCad);
    const modelDocument=service.modelDocument(project.id);
    assert.ok('metadata' in modelDocument);
    assert.deepEqual(modelDocument.metadata.exactCad,service.get(project.id).exactCad);

    const patched=await service.exactCadPatch(project.id,2,{
      kind:'box',featureId:'plate',params:{size:[24,20,4]}
    });
    assert.equal(patched.revision,3);
    closeTo(volumeOf(patched),1920,1e-6);
    assert.deepEqual(service.mesh(project.id).parts,originalMesh.parts);
    await assert.rejects(service.exactCadPatch(project.id,2,{
      kind:'box',featureId:'plate',params:{size:[30,20,4]}
    }),ConflictError);

    const step=await service.exactCadStep(project.id,3,'plate-out');
    assert.equal(step.featureId,'plate');
    assert.equal(step.buffer.subarray(0,13).toString('ascii'),'ISO-10303-21;');
    assert.ok(step.buffer.length>100);
    await assert.rejects(service.exactCadStep(project.id,3,'missing-out'),/输出不存在/);

    const cleared=service.exactCadClear(project.id,3);
    assert.equal(cleared.revision,4);
    assert.equal(cleared.exactCad,null);
    assert.equal(service.get(project.id).exactCad,undefined);

    const undone=service.travel(project.id,4,'undo');
    assert.equal(undone.revision,5);
    closeTo(volumeOf(service.exactCadGet(project.id)),1920,1e-6);
    const redone=service.travel(project.id,5,'redo');
    assert.equal(redone.revision,6);
    assert.equal(service.exactCadGet(project.id).exactCad,null);
    const restored=service.restore(project.id,6,5);
    assert.equal(restored.revision,7);
    closeTo(volumeOf(service.exactCadGet(project.id)),1920,1e-6);

    // A fixed share snapshot carries the same revision metadata, and its
    // anonymous-facing mesh remains the ordinary parametric mesh.
    service.createShareSnapshot(project.id,7);
    const share=service.readShareSnapshot(project.id,7);
    assert.deepEqual(share.project.exactCad,service.get(project.id).exactCad);
    assert.equal(service.shareMesh(project.id,7).mesh.triangles,originalMesh.triangles);

    const restarted=exactCadService(root);
    const afterRestart=restarted.exactCadGet(project.id);
    assert.equal(afterRestart.revision,7);
    closeTo(volumeOf(afterRestart),1920,1e-6);
    assert.equal(afterRestart.exactCad!.mesh,null);
    assert.deepEqual(restarted.mesh(project.id).parts,originalMesh.parts);
    const restartedStep=await restarted.exactCadStep(project.id,7,'plate-out');
    assert.equal(restartedStep.buffer.subarray(0,13).toString('ascii'),'ISO-10303-21;');
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('exact CAD is stored in ModelDocument metadata for v2 and follows native history',{
  skip:KERNEL_SKIP,timeout:180_000
},async()=>{
  const root=mkdtempSync(join(tmpdir(),'modra-exact-v2-'));
  try{
    const service=exactCadService(root);
    const project=service.create('exact cad v2');
    service.nativeCreate(project.id);
    service.activatePrimaryV2(project.id,1,1);

    const set=await service.exactCadSet(project.id,1,PLATE);
    assert.equal(set.revision,2);
    assert.equal(set.source,'v2');
    closeTo(volumeOf(set),1600,1e-6);
    assert.equal(service.repo.get(project.id).exactCad,undefined,
      'the v1 legacy snapshot must not be rewritten');
    assert.ok(service.nativeRead(project.id).document.metadata.exactCad);
    const modelDocument=service.modelDocument(project.id);
    assert.ok('metadata' in modelDocument&&modelDocument.metadata.exactCad);

    const step=await service.exactCadStep(project.id,2,'plate-out');
    assert.equal(step.buffer.subarray(0,13).toString('ascii'),'ISO-10303-21;');
    const v2Mesh=await service.exactCadMesh(project.id,2,'plate-out');
    assert.equal(v2Mesh.mesh.triangles,12);
    closeTo(v2Mesh.mesh.bounds!.max[1],4);

    const undone=service.nativeTravel(project.id,2,'undo');
    assert.equal(undone.document.metadata.revision,3);
    assert.equal(service.exactCadGet(project.id).exactCad,null);
    const redone=service.nativeTravel(project.id,3,'redo');
    assert.equal(redone.document.metadata.revision,4);
    closeTo(volumeOf(service.exactCadGet(project.id)),1600,1e-6);
    const restored=service.nativeRestore(project.id,4,2);
    assert.equal(restored.document.metadata.revision,5);
    closeTo(volumeOf(service.exactCadGet(project.id)),1600,1e-6);

    const restarted=exactCadService(root);
    assert.equal(restarted.primaryStatus(project.id).format,'v2');
    const view=restarted.exactCadGet(project.id);
    assert.equal(view.source,'v2');
    assert.equal(view.revision,5);
    closeTo(volumeOf(view),1600,1e-6);
    assert.equal(restarted.repo.get(project.id).revision,1);
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('exact CAD rejects unsupported document and persisted envelope versions without a revision',{
  skip:KERNEL_SKIP,timeout:120_000
},async()=>{
  const root=mkdtempSync(join(tmpdir(),'modra-exact-version-'));
  try{
    const service=exactCadService(root);
    const project=service.create('exact cad version guard');
    await assert.rejects(service.exactCadSet(project.id,1,
      {...PLATE,version:2} as unknown as typeof PLATE),
      error=>error instanceof ExactCadError&&error.code==='unsupported_version');
    assert.equal(service.get(project.id).revision,1);
    await assert.rejects(service.exactCadPatch(project.id,1,{
      kind:'box',featureId:'plate',params:{size:[24,20,4]}
    }),error=>error instanceof ExactCadError&&error.code==='exact_cad_not_found');
    assert.throws(()=>service.exactCadClear(project.id,1),
      error=>error instanceof ExactCadError&&error.code==='exact_cad_not_found');
    assert.throws(()=>parseExactCadSnapshot({
      schemaVersion:2,document:PLATE,outputs:[],replay:{
        probeCommands:0,buildCommands:1,validatedAt:new Date().toISOString()
      }
    }),error=>error instanceof ExactCadError&&error.code==='exact_cad_invalid_snapshot');
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('exact CAD re-reads the authoritative revision after real replay yields',{
  skip:KERNEL_SKIP,timeout:120_000
},async()=>{
  const root=mkdtempSync(join(tmpdir(),'modra-exact-race-'));
  try{
    const service=exactCadService(root);
    const project=service.create('exact cad race');
    const pending=service.exactCadSet(project.id,1,PLATE);
    const concurrent=service.commit(project.id,1,'web',{commands:[
      {op:'rename_project',name:'raced project'}
    ]});
    assert.equal(concurrent.revision,2);
    await assert.rejects(pending,error=>error instanceof ConflictError);
    assert.equal(service.get(project.id).revision,2);
    assert.equal(service.get(project.id).name,'raced project');
    assert.equal(service.get(project.id).exactCad,undefined);
  }finally{rmSync(root,{recursive:true,force:true});}
});

async function memoryMcp(t:TestContext){
  const root=mkdtempSync(join(tmpdir(),'modra-exact-mcp-'));
  const pool=createRemoteService({projectRoot:root});
  const clients:Client[]=[];
  t.after(async()=>{
    await Promise.all(clients.map(client=>client.close()));
    await pool.close();
    rmSync(root,{recursive:true,force:true});
  });
  const connect=async()=>{
    const server=mcpServer(pool.forSpace('default'));
    const [clientWire,serverWire]=InMemoryTransport.createLinkedPair();
    const client=new Client({name:'exact-cad-test',version:'1.0.0'});
    await server.connect(serverWire);
    await client.connect(clientWire);
    clients.push(client);
    return client;
  };
  const client=await connect();
  const call=async(name:string,args:Record<string,unknown>)=>{
    const result=await client.callTool({name,arguments:args});
    assert.ok(!result.isError,JSON.stringify(result));
    return JSON.parse((result.content as {text:string}[])[0]!.text);
  };
  return {pool,call};
}

test('MCP exact CAD tools use a scoped worker, real STEP bytes and revision guards',{
  skip:KERNEL_SKIP,timeout:180_000
},async t=>{
  const {pool,call}=await memoryMcp(t);
  const owner=pool.forSpace('default');
  const other=pool.forSpace(crypto.randomUUID());
  const project=await owner.create('MCP exact cad');
  const set=await call('model_exact_cad_set',{
    projectId:project.id,baseRevision:project.revision,document:PLATE
  });
  assert.equal(set.revision,2);
  closeTo(volumeOf(set),1600,1e-6);
  const patched=await call('model_exact_cad_patch',{
    projectId:project.id,baseRevision:2,
    patch:{kind:'box',featureId:'plate',params:{size:[24,20,4]}}
  });
  assert.equal(patched.revision,3);
  closeTo(volumeOf(patched),1920,1e-6);
  const get=await call('model_exact_cad_get',{projectId:project.id,revision:3});
  assert.equal(get.exactCad.mesh,null);
  const link=await call('model_exact_cad_step',{projectId:project.id,revision:3,outputId:'plate-out'});
  assert.equal(link.byteLength>100,true);
  assert.equal(link.downloadPath,
    `/api/projects/${project.id}/exact-cad/step?revision=3&outputId=plate-out`);
  const step=await owner.exactCadStep(project.id,3,'plate-out');
  assert.equal(Buffer.from(step.buffer).subarray(0,13).toString('ascii'),'ISO-10303-21;');
  await assert.rejects(other.exactCadGet(project.id),/项目不存在/);
  await assert.rejects(other.exactCadSet(project.id,3,PLATE),/项目不存在/);
  const cleared=await call('model_exact_cad_clear',{projectId:project.id,baseRevision:3});
  assert.equal(cleared.revision,4);
  assert.equal(cleared.exactCad,null);
});

test('HTTP exact CAD contract returns typed DTOs, guarded STEP and mesh bytes and space/version errors',{
  skip:KERNEL_SKIP,timeout:180_000
},async t=>{
  const admin=randomBytes(32).toString('hex');
  const request=await api(t,{MODRA_ADMIN_TOKEN:admin,MODRA_CAD_KERNEL_BIN:KERNEL_BINARY});
  const issue=async(name:string)=>{
    const response=await request('/api/admin/keys','POST',admin,{name,grants:['modra']});
    assert.equal(response.status,201);
    return (await response.json()).key as string;
  };
  const owner=await issue('exact-cad-owner');
  const other=await issue('exact-cad-other');
  const created=await request('/api/projects','POST',owner,{name:'HTTP exact CAD'});
  assert.equal(created.status,201);
  const project=await created.json() as {id:string;revision:number};
  const path=`/api/projects/${project.id}/exact-cad`;

  const set=await request(path,'POST',owner,{baseRevision:1,document:PLATE});
  assert.equal(set.status,201);
  const setValue=await set.json() as ExactCadView;
  assert.equal(setValue.revision,2);
  assert.equal(setValue.source,'v1');
  closeTo(volumeOf(setValue),1600,1e-6);
  assert.equal(setValue.exactCad!.mesh,null);
  assert.equal(setValue.exactCad!.outputs[0]!.mesh,null);

  const got=await request(`${path}?revision=2`,'GET',owner);
  assert.equal(got.status,200);
  const gotValue=await got.json() as ExactCadView;
  assert.equal(gotValue.exactCad!.document.outputs[0]!.id,'plate-out');

  const patched=await request(path,'PATCH',owner,{baseRevision:2,patch:{
    kind:'box',featureId:'plate',params:{size:[24,20,4]}
  }});
  assert.equal(patched.status,200);
  const patchedValue=await patched.json() as ExactCadView;
  assert.equal(patchedValue.revision,3);
  closeTo(volumeOf(patchedValue),1920,1e-6);

  const step=await request(`${path}/step?revision=3&outputId=plate-out`,'GET',owner);
  assert.equal(step.status,200);
  assert.match(step.headers.get('content-type')!, /^model\/step/);
  assert.match(step.headers.get('content-disposition')!, /^attachment;/);
  assert.equal(step.headers.get('cache-control'),'no-store');
  const bytes=Buffer.from(await step.arrayBuffer());
  assert.equal(bytes.subarray(0,13).toString('ascii'),'ISO-10303-21;');
  assert.ok(bytes.length>100);

  const meshResponse=await request(`${path}/mesh.bin?revision=3&outputId=plate-out`,'GET',owner);
  assert.equal(meshResponse.status,200);
  assert.match(meshResponse.headers.get('content-type')!, /^application\/octet-stream/);
  assert.equal(meshResponse.headers.get('cache-control'),'no-store');
  const mesh=decodeMeshBinary(await meshResponse.arrayBuffer());
  assert.equal(mesh.triangles,12);
  assert.equal(mesh.parts.length,1);
  const meshPart=mesh.parts[0]!;
  assert.equal(meshPart.name,'plate-out');
  assert.equal(meshPart.indices.length,36);
  const meshBounds=mesh.bounds!;
  closeTo(meshBounds.min[0],0);
  closeTo(meshBounds.min[1],0);
  closeTo(meshBounds.min[2],-20);
  closeTo(meshBounds.max[0],24);
  closeTo(meshBounds.max[1],4);
  closeTo(meshBounds.max[2],0);

  assert.equal((await request(`${path}/mesh.bin?revision=3&outputId=missing`,'GET',owner)).status,404);
  assert.equal((await request(`${path}/mesh.bin?revision=3&outputId=plate-out`,'GET',other)).status,404);
  assert.equal((await request(`${path}/mesh.bin?revision=3`,'GET',owner)).status,400);
  assert.equal((await request(`${path}/mesh.bin?revision=3&outputId=..%2Fescape`,'GET',owner)).status,400);

  assert.equal((await request(`${path}/step?revision=3&outputId=missing`,'GET',owner)).status,404);
  assert.equal((await request(`${path}/step?revision=3&outputId=plate-out`,'GET',other)).status,404);
  assert.equal((await request(path,'POST',owner,{baseRevision:1,document:PLATE})).status,409);

  const mcpSet=await request('/mcp','POST',owner,{jsonrpc:'2.0',id:1,method:'tools/call',params:{
    name:'model_exact_cad_set',arguments:{projectId:project.id,baseRevision:3,document:PLATE}
  }},{accept:'application/json, text/event-stream'});
  assert.equal(mcpSet.status,200);
  const mcpValue=await mcpSet.json();
  assert.ok(mcpValue.result&&!mcpValue.result.isError,JSON.stringify(mcpValue));

  const deleted=await request(path,'DELETE',owner,{baseRevision:4});
  assert.equal(deleted.status,200);
  const deletedValue=await deleted.json() as ExactCadView;
  assert.equal(deletedValue.revision,5);
  assert.equal(deletedValue.exactCad,null);
  const empty=await request(path,'GET',owner);
  assert.equal(empty.status,200);
  assert.equal(((await empty.json()) as ExactCadView).exactCad,null);
  const crossSpace=await request(path,'GET',other);
  assert.equal(crossSpace.status,404);
  assert.equal((await request(path,'DELETE',owner,{})).status,400);
});
