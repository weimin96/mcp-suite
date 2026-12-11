import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {chmodSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {ProjectRepository} from './repository.js';
import {ModraService} from './service.js';
import {IfcImportError,safeIfcFileName} from './ifc-import.js';
import {createRemoteService} from './remote-service.js';
import {mcpServer} from './mcp.js';
import {api,rootFor} from './test-http-fixture.js';

const fixture=fileURLToPath(new URL('../../../ifc/fixtures/valid-IFC4.ifc',import.meta.url));
const python=process.env.MODRA_IFC_PYTHON??process.env.MODRA_IFC_VALIDATION_PYTHON;
if(!process.env.MODRA_IFC_PYTHON&&python)process.env.MODRA_IFC_PYTHON=python;
const skip=python?false:'set MODRA_IFC_PYTHON to an isolated Python with IfcOpenShell';

function withEnv<T>(values:Record<string,string|undefined>,run:()=>Promise<T>):Promise<T>{
  const previous=Object.fromEntries(Object.keys(values).map(key=>[key,process.env[key]]));
  for(const [key,value] of Object.entries(values)){
    if(value===undefined)delete process.env[key];else process.env[key]=value;
  }
  return run().finally(()=>{
    for(const [key,value] of Object.entries(previous)){
      if(value===undefined)delete process.env[key];else process.env[key]=value;
    }
  });
}

test('IFC4 reference import keeps exact bytes, real tessellation and version-bound semantics',{
  skip,timeout:120_000
},async t=>{
  const root=rootFor(t);
  const service=new ModraService(new ProjectRepository(root));
  const project=service.createProject(crypto.randomUUID(),'IFC 参考导入');
  const bytes=readFileSync(fixture);
  const digest=createHash('sha256').update(bytes).digest('hex');
  const result=await service.ifcImport(project.id,project.revision,'fixtures/../fixture.ifc',bytes);
  assert.equal(result.revision,2);
  assert.equal(result.reference.digest,digest);
  assert.equal(result.reference.fileName,'fixture.ifc');
  assert.equal(result.reference.byteLength,bytes.length);
  assert.match(result.reference.schema,/^IFC4/);
  assert.deepEqual(result.reference.counts,{elements:2,spatialNodes:4,vertices:16,
    triangles:24,propertySets:2});
  const stored=readFileSync(join(root,project.id,'ifc',digest+'.ifc'));
  assert.deepEqual(stored,bytes);

  const detail=service.ifcReferenceDetail(project.id,result.reference.id,2,0,50);
  assert.equal(detail.elements.total,2);
  assert.deepEqual(detail.elements.items.map(element=>element.ifcClass).sort(),
    ['IfcSlab','IfcWall']);
  const wall=detail.elements.items.find(element=>element.ifcClass==='IfcWall')!;
  assert.equal(wall.name,'Fixture wall');
  assert.ok(wall.propertySets.some(set=>set.name==='Pset_WallCommon'));
  assert.equal(wall.containerGlobalId,'05AH7xJlbEeeVhElK5u8zB');
  assert.equal(wall.spatialPath[0],detail.spatial.rootGlobalId);
  assert.ok(wall.spatialPath.includes('05AH7xJlbEeeVhElK5u8zB'));
  assert.equal(detail.spatial.rootGlobalId,'0uE8Fw1lvAYvVxra$6XSeW');
  assert.equal(detail.spatial.nodes.length,4);
  const paged=service.ifcReferenceDetail(project.id,result.reference.id,2,1,1);
  assert.equal(paged.elements.items.length,1);
  assert.equal(paged.elements.total,2);

  const mesh=service.ifcReferenceMesh(project.id,result.reference.id,2);
  assert.equal(mesh.triangles,24);
  assert.ok(mesh.parts.length>=1);
  assert.equal(mesh.parts.reduce((total,part)=>total+part.indices.length/3,0),24);
  assert.ok(mesh.parts.every(part=>part.positions.length%3===0&&
    part.positions.every(Number.isFinite)&&part.positions.length===part.normals.length));
  assert.ok(mesh.bounds);

  const source=service.ifcReferenceSource(project.id,result.reference.id,2);
  assert.deepEqual(source.buffer,bytes);
  assert.equal(source.revision,2);
  assert.deepEqual(service.get(project.id).ifcReferences?.map(reference=>reference.digest),[digest]);
  assert.ok(!JSON.stringify(service.get(project.id)).includes('positions'),
    'project snapshot must not embed tessellation arrays');

  // A later committed edit keeps the reference metadata bound to the same
  // digest; undo/restore materializes snapshots that carry the same reference.
  const edited=service.commit(project.id,2,'web',{commands:[{op:'rename_project',name:'改名后的项目'}]});
  assert.equal(edited.revision,3);
  assert.equal(edited.ifcReferences?.[0]?.digest,digest);
  const undone=service.travel(project.id,3,'undo');
  assert.equal(undone.revision,4);
  assert.equal(undone.ifcReferences?.[0]?.digest,digest);
  const restored=service.restore(project.id,4,3);
  assert.equal(restored.revision,5);
  assert.equal(restored.ifcReferences?.[0]?.digest,digest);
  assert.deepEqual(service.ifcReferenceSource(project.id,result.reference.id,5).buffer,bytes);

  // A new process over the same repository reads the same immutable record.
  const restarted=new ModraService(new ProjectRepository(root));
  assert.deepEqual(restarted.get(project.id).ifcReferences?.[0]?.digest,digest);
  assert.deepEqual(restarted.ifcReferenceSource(project.id,result.reference.id,5).buffer,bytes);
  assert.equal(restarted.ifcReferenceDetail(project.id,result.reference.id,5,0,10).elements.total,2);
  assert.equal(restarted.ifcReferenceMesh(project.id,result.reference.id,5).triangles,24);

  // Another resource-space repository cannot resolve this project or file.
  const otherRoot=rootFor(t);
  const other=new ModraService(new ProjectRepository(otherRoot));
  await assert.rejects(async()=>other.ifcReferenceDetail(project.id,result.reference.id,5,0,10),/项目不存在/);
  await assert.rejects(async()=>other.ifcReferenceSource(project.id,result.reference.id,5),/项目不存在/);

  await assert.rejects(()=>service.ifcImport(project.id,5,'fixture.ifc',bytes),
    error=>error instanceof IfcImportError&&error.code==='ifc_reference_duplicate'&&error.status===409);
  await assert.rejects(async()=>service.createShareSnapshot(project.id,5),
    error=>error instanceof IfcImportError&&error.code==='ifc_reference_share_unsupported');

  const removed=service.ifcRemoveReference(project.id,5,result.reference.id);
  assert.equal(removed.revision,6);
  assert.equal(service.get(project.id).ifcReferences,undefined);
  assert.deepEqual(readFileSync(join(root,project.id,'ifc',digest+'.ifc')),bytes,
    'removal keeps immutable history source available');
  await assert.rejects(async()=>service.ifcReferenceMesh(project.id,result.reference.id,6),/不存在/);
});

test('IFC import reports explicit unavailability when the interpreter is not configured',async t=>{
  const root=rootFor(t);
  const service=new ModraService(new ProjectRepository(root));
  const project=service.createProject(crypto.randomUUID(),'无解析器');
  await withEnv({MODRA_IFC_PYTHON:undefined,MODRA_IFC_TIMEOUT_MS:undefined},async()=>{
    await assert.rejects(()=>service.ifcImport(project.id,project.revision,'x.ifc',
      readFileSync(fixture)),error=>error instanceof IfcImportError&&
      error.code==='ifc_import_unavailable'&&error.status===503);
  });
});

test('IFC parser process is killed by the configured bounded timeout',async t=>{
  const root=rootFor(t);
  const script=join(root,'slow-python');
  writeFileSync(script,'#!/bin/sh\nsleep 10\n');
  chmodSync(script,0o755);
  const service=new ModraService(new ProjectRepository(join(root,'projects')));
  const project=service.createProject(crypto.randomUUID(),'超时');
  await withEnv({MODRA_IFC_PYTHON:script,MODRA_IFC_TIMEOUT_MS:'200'},async()=>{
    const started=Date.now();
    await assert.rejects(()=>service.ifcImport(project.id,project.revision,'slow.ifc',
      readFileSync(fixture)),error=>error instanceof IfcImportError&&
      error.code==='ifc_import_timeout'&&error.status===504);
    assert.ok(Date.now()-started<5_000,'timeout must stop the parser process promptly');
  });
});

test('IFC file names are display basenames and never imply a filesystem path',()=>{
  const digest='a'.repeat(64);
  assert.equal(safeIfcFileName('/tmp/private/model.ifc',digest),'model.ifc');
  assert.equal(safeIfcFileName('C:\\Users\\me\\model.IFC',digest),'model.IFC');
  assert.equal(safeIfcFileName('  ',digest),'ifc-aaaaaaaa.ifc');
  assert.equal(safeIfcFileName('../../etc/passwd',digest),'passwd.ifc');
  assert.equal(safeIfcFileName('model',digest),'model.ifc');
});

test('HTTP raw IFC upload commits a revision and round-trips exact source bytes',{
  skip,timeout:120_000
},async t=>{
  const token=randomBytes(24).toString('hex');
  const request=await api(t,{MODRA_API_TOKEN:token,MODRA_IFC_PYTHON:python!});
  const created=await request('/api/projects','POST',token,{name:'HTTP IFC'});
  assert.equal(created.status,201,await created.clone().text());
  const project=await created.json() as {id:string};
  const bytes=readFileSync(fixture);
  const uploaded=await request(`/api/projects/${project.id}/ifc-references?revision=1&fileName=fixture.ifc`,
    'POST',token,bytes);
  assert.equal(uploaded.status,201,await uploaded.clone().text());
  const imported=await uploaded.json() as {revision:number;reference:{id:string;digest:string}};
  assert.equal(imported.revision,2);
  assert.equal(imported.reference.digest,createHash('sha256').update(bytes).digest('hex'));
  const detail=await request(`/api/projects/${project.id}/ifc-references/${imported.reference.id}`+
    '?revision=2&offset=0&limit=10','GET',token);
  assert.equal(detail.status,200,await detail.clone().text());
  const detailValue=await detail.json() as {elements:{total:number}};
  assert.equal(detailValue.elements.total,2);
  const mesh=await request(`/api/projects/${project.id}/ifc-references/${imported.reference.id}`+
    '/mesh.bin?revision=2','GET',token);
  assert.equal(mesh.status,200,await mesh.clone().text());
  assert.equal(mesh.headers.get('content-type'),'application/octet-stream');
  assert.ok((await mesh.arrayBuffer()).byteLength>0);
  const source=await request(`/api/projects/${project.id}/ifc-references/${imported.reference.id}`+
    '/source?revision=2','GET',token);
  assert.equal(source.status,200);
  assert.deepEqual(Buffer.from(await source.arrayBuffer()),bytes);
  const stale=await request(`/api/projects/${project.id}/ifc-references?revision=2&fileName=again.ifc`,
    'POST',token,bytes);
  assert.equal(stale.status,409);
  assert.equal((await stale.json() as {code?:string}).code,'ifc_reference_duplicate');
  const wallId=(await (await request(`/api/projects/${project.id}/ifc-references/${imported.reference.id}?revision=2`, 'GET',token)).json() as {elements:{items:Array<{globalId:string;ifcClass:string}>}}).elements.items.find(item=>item.ifcClass==='IfcWall')!.globalId;
  const editPath=`/api/projects/${project.id}/ifc-references/${imported.reference.id}`;
  const edit=await request(editPath,'PATCH',token,{baseRevision:2,operations:[{kind:'setElementAttribute',globalId:wallId,attribute:'Name',value:'HTTP edited wall'}]});
  assert.equal(edit.status,200,await edit.clone().text());
  const edited=await edit.json() as {revision:number;reference:{digest:string}};
  assert.equal(edited.revision,3);
  assert.notEqual(edited.reference.digest,imported.reference.digest);
  const changed=await request(editPath+'/source?revision=3','GET',token);
  assert.match(Buffer.from(await changed.arrayBuffer()).toString(),/HTTP edited wall/);
  assert.equal((await request(editPath,'PATCH',token,{baseRevision:2,operations:[{kind:'setElementAttribute',globalId:wallId,attribute:'Name',value:'stale'}]})).status,409);

});

test('MCP IFC import and inspection use the scoped worker and preserve source bytes',{
  skip,timeout:120_000
},async t=>{
  const pool=createRemoteService({projectRoot:rootFor(t)});
  const owner=pool.forSpace('default');
  const other=pool.forSpace(crypto.randomUUID());
  const server=mcpServer(owner);
  const client=new Client({name:'ifc-import-test',version:'1.0.0'});
  t.after(async()=>{await client.close();await server.close();await pool.close();});
  const [clientWire,serverWire]=InMemoryTransport.createLinkedPair();
  await server.connect(serverWire);
  await client.connect(clientWire);
  const project=await owner.create('IFC MCP');
  const bytes=readFileSync(fixture);
  const imported=await client.callTool({name:'model_ifc_import',arguments:{
    projectId:project.id,baseRevision:1,fileName:'fixture.ifc',
    contentBase64:bytes.toString('base64')
  }});
  assert.ok(!imported.isError,JSON.stringify(imported));
  const importedValue=JSON.parse((imported.content as {text:string}[])[0]!.text);
  assert.equal(importedValue.revision,2);
  assert.equal(importedValue.reference.digest,
    createHash('sha256').update(bytes).digest('hex'));
  const inspected=await client.callTool({name:'model_ifc_reference_inspect',arguments:{
    projectId:project.id,referenceId:importedValue.reference.id,offset:0,limit:10
  }});
  assert.ok(!inspected.isError,JSON.stringify(inspected));
  const detail=JSON.parse((inspected.content as {text:string}[])[0]!.text);
  assert.equal(detail.elements.total,2);
  assert.equal(detail.spatial.nodes.length,4);
  const source=await client.callTool({name:'model_ifc_reference_source',arguments:{
    projectId:project.id,referenceId:importedValue.reference.id
  }});
  assert.ok(!source.isError,JSON.stringify(source));
  const sourceValue=JSON.parse((source.content as {text:string}[])[0]!.text);
  assert.match(sourceValue.downloadPath,/revision=2$/);
  const edited=await client.callTool({name:'model_ifc_reference_edit',arguments:{projectId:project.id,baseRevision:2,referenceId:importedValue.reference.id,operations:[{kind:'setElementAttribute',globalId:detail.elements.items.find((item:{ifcClass:string})=>item.ifcClass==='IfcWall').globalId,attribute:'Name',value:'MCP edited wall'}]}});
  assert.ok(!edited.isError,JSON.stringify(edited));
  assert.equal(JSON.parse((edited.content as {text:string}[])[0]!.text).revision,3);
  const scoped=await other.ifcReferenceDetail(project.id,importedValue.reference.id,2,0,10)
    .then(()=>'resolved',error=>String(error));
  assert.match(scoped,/项目不存在/);
});

test('IFC parsing cannot overwrite a competing project commit', {skip,timeout:120_000},async t=>{
  const service=new ModraService(new ProjectRepository(rootFor(t)));
  const project=service.create('Concurrent IFC');
  const pending=service.ifcImport(project.id,project.revision,'fixture.ifc',readFileSync(fixture));
  const saved=service.commit(project.id,project.revision,'web',{commands:[{op:'rename_project',name:'Competing edit'}]});
  await assert.rejects(pending,error=>error instanceof Error&&error.name==='ConflictError');
  assert.equal(service.get(project.id).revision,saved.revision);
  assert.equal(service.get(project.id).name,'Competing edit');
  assert.equal(service.get(project.id).ifcReferences,undefined);
});


test('IFC semantic edits use immutable v1/v2 snapshots and native history',{skip,timeout:120_000},async t=>{
  const root=rootFor(t), service=new ModraService(new ProjectRepository(root));
  const project=service.createProject(crypto.randomUUID(),'IFC v2');
  const original=readFileSync(fixture);
  const imported=await service.ifcImport(project.id,1,'fixture.ifc',original);
  const id=imported.reference.id;
  const wall=service.ifcReferenceDetail(project.id,id,2,0,50).elements.items.find(item=>item.ifcClass==='IfcWall')!;
  const branch=service.nativeCreate(project.id);
  const head=service.activatePrimaryV2(project.id,2,branch.document.metadata.revision);
  const beforeMesh=service.ifcReferenceMesh(project.id,id,head.revision);
  const edited=await service.ifcEdit(project.id,head.revision,id,[{kind:'setElementAttribute',globalId:wall.globalId,attribute:'Name',value:'Native edited wall'}]);
  assert.equal(edited.revision,head.revision+1);
  assert.equal(edited.reference.id,id);
  assert.notEqual(edited.reference.digest,imported.reference.digest);
  assert.equal(service.ifcReferenceDetail(project.id,id,edited.revision,0,50).elements.items.find(item=>item.globalId===wall.globalId)?.name,'Native edited wall');
  assert.equal(service.ifcReferenceMesh(project.id,id,edited.revision).triangles,beforeMesh.triangles);
  assert.deepEqual(readFileSync(join(root,project.id,'ifc',imported.reference.digest+'.ifc')),original);
  await assert.rejects(()=>service.ifcEdit(project.id,head.revision,id,[{kind:'setElementAttribute',globalId:wall.globalId,attribute:'Name',value:'stale'}]));
  const undone=service.nativeTravel(project.id,edited.revision,'undo');
  assert.equal(service.get(project.id).ifcReferences?.[0]?.digest,imported.reference.digest);
  const redone=service.nativeTravel(project.id,undone.document.metadata.revision,'redo');
  assert.equal(service.get(project.id).ifcReferences?.[0]?.digest,edited.reference.digest);
  assert.equal(service.ifcReferenceSource(project.id,id,redone.document.metadata.revision).reference.digest,edited.reference.digest);
  const restarted=new ModraService(new ProjectRepository(root));
  assert.equal(restarted.get(project.id).ifcReferences?.[0]?.digest,edited.reference.digest);
  const removed=restarted.ifcRemoveReference(project.id,redone.document.metadata.revision,id);
  const reimport=await restarted.ifcImport(project.id,removed.revision,'fixture.ifc',original);
  assert.equal(reimport.reference.digest,imported.reference.digest);
});
