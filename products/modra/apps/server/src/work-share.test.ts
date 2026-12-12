import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname,isAbsolute} from 'node:path';
import {randomBytes,randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {ProjectRepository} from './repository.js';
import {ModraService} from './service.js';
import {mcpServer} from './mcp.js';
import {ProductShareService} from './share-service.js';
import type {ScopedModraService} from './worker-commands.js';
import {projectDigest} from './work-contract.js';
import {api,rootFor} from './test-http-fixture.js';
import type {Request} from 'express';

type ToolText={content:Array<{type:string;text:string}>};
const textOf=(result:unknown)=>{
  const value=result as ToolText;
  return JSON.parse(value.content[0].text) as Record<string,unknown>;
};
const scoped=(service:ModraService):ScopedModraService=>
  Object.assign(service,{spaceId:'default'}) as unknown as ScopedModraService;

async function mcpClient(service:ScopedModraService){
  const server=mcpServer(service);
  const [clientTransport,serverTransport]=InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client=new Client({name:'modra-work-test',version:'0.0.0'});
  await client.connect(clientTransport);
  return {client,close:async()=>{await client.close();await server.close();}};
}

test('work tools expose durable project-revision identity across a new conversation',async t=>{
  const root=mkdtempSync(join(tmpdir(),'modra-work-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const projects=join(root,'projects');
  const service=new ModraService(new ProjectRepository(projects));
  const workId=randomUUID();
  service.createProject(workId,'Workspace model');
  service.commit(workId,1,'mcp',{commands:[{op:'rename_project',name:'Workspace model v2'}]});

  const first=await mcpClient(scoped(service));
  t.after(first.close);
  const listed=textOf(await first.client.callTool({name:'work_list',arguments:{}})) as unknown as Array<Record<string,unknown>>;
  assert.equal(listed.length,1);
  assert.deepEqual([listed[0].workId,listed[0].product,listed[0].title,listed[0].headRevision],
    [workId,'modra','Workspace model v2',2]);
  const openedAtHead=textOf(await first.client.callTool({name:'work_get',arguments:{workId}}));
  assert.equal((openedAtHead.work as Record<string,unknown>).headRevision,2);
  assert.equal((openedAtHead.project as Record<string,unknown>).revision,2);
  assert.equal((openedAtHead.version as Record<string,unknown>).snapshotDigest,
    projectDigest(openedAtHead.project as never));
  const oldRevision=textOf(await first.client.callTool({name:'work_open',arguments:{workId,revision:1}}));
  assert.equal((oldRevision.project as Record<string,unknown>).revision,1);
  assert.equal((oldRevision.project as Record<string,unknown>).name,'Workspace model');
  assert.equal((oldRevision.version as Record<string,unknown>).revision,1);
  const stillHead=textOf(await first.client.callTool({name:'work_get',arguments:{workId}}));
  assert.equal((stillHead.work as Record<string,unknown>).headRevision,2);

  // A fresh process/conversation sees the same Work ID and can reopen either
  // the head or an immutable historical revision without chat state.
  const restarted=new ModraService(new ProjectRepository(projects));
  const second=await mcpClient(scoped(restarted));
  t.after(second.close);
  const again=textOf(await second.client.callTool({name:'work_list',arguments:{}})) as unknown as Array<Record<string,unknown>>;
  assert.equal(again[0].workId,workId);
  const reopened=textOf(await second.client.callTool({name:'work_open',arguments:{workId,revision:1}}));
  assert.deepEqual((reopened.project as Record<string,unknown>).objects,
    (oldRevision.project as Record<string,unknown>).objects);
});

test('share snapshots are immutable after head advances and survive project deletion',async t=>{
  const root=mkdtempSync(join(tmpdir(),'modra-share-snapshot-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const projects=join(root,'projects');
  const service=new ModraService(new ProjectRepository(projects));
  const workId=randomUUID();
  service.createProject(workId,'Snapshot model');
  const created=service.createShareSnapshot(workId,1);
  assert.match(created.snapshotDigest,/^[0-9a-f]{64}$/);
  const before=service.readShareSnapshot(workId,1);
  assert.equal(before.project.name,'Snapshot model');
  assert.equal(before.project.revision,1);

  service.commit(workId,1,'web',{commands:[{op:'rename_project',name:'Changed head'}]});
  const afterHeadAdvance=service.readShareSnapshot(workId,1);
  assert.deepEqual(afterHeadAdvance.project,before.project);
  assert.equal(afterHeadAdvance.digest,created.snapshotDigest);

  service.deleteProject(workId);
  const afterDelete=service.readShareSnapshot(workId,1);
  assert.deepEqual(afterDelete.project,before.project);
  assert.equal(afterDelete.digest,created.snapshotDigest);
  const mesh=service.shareMesh(workId,1);
  assert.ok(mesh.mesh.triangles>0);

  // A v2 primary revision copies its native branch sidecar and still renders
  // a read-only share mesh from the fixed snapshot.
  const v2Id=randomUUID();
  service.createProject(v2Id,'V2 snapshot model');
  const branch=service.nativeCreate(v2Id);
  service.activatePrimaryV2(v2Id,1,branch.document.metadata.revision);
  const v2Created=service.createShareSnapshot(v2Id,1);
  assert.equal(v2Created.projectFormat,'v2');
  const v2Snapshot=service.readShareSnapshot(v2Id,1);
  assert.equal(v2Snapshot.projectFormat,'v2');
  assert.ok(v2Snapshot.v2);
  assert.ok(service.shareMesh(v2Id,1).mesh.triangles>0);
});

async function token(){return randomBytes(24).toString('hex');}

test('work_share_create MCP tool creates a fixed-revision anonymous link',{timeout:60000},async t=>{
  const root=rootFor(t);
  const control=await startControlPlane(t,root);
  const service=new ModraService(new ProjectRepository(join(root,'projects')));
  const workId=randomUUID();
  service.createProject(workId,'MCP share model');
  service.commit(workId,1,'mcp',{commands:[{op:'rename_project',name:'MCP share model v2'}]});
  const scopedService=Object.assign(service,{spaceId:control.spaceId}) as unknown as ScopedModraService;
  const shares=new ProductShareService({url:control.url,adapterToken:control.adapter},'https://mcp-share.example.test');
  const server=mcpServer(scopedService,undefined,{
    product:shares,
    request:{get:()=>undefined,protocol:'http'} as unknown as Request
  });
  const [clientTransport,serverTransport]=InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client=new Client({name:'modra-share-tool-test',version:'0.0.0'});
  await client.connect(clientTransport);
  t.after(async()=>{await client.close();await server.close();});
  const result=textOf(await client.callTool({name:'work_share_create',arguments:{workId,revision:1,title:'MCP shared v1'}}));
  assert.equal(result.revision,1);
  assert.equal((result.share as Record<string,unknown>).status,'active');
  assert.equal(result.snapshotRef,`modra/share-snapshots/${workId}/1`);
  assert.match(String(result.publicUrl),/^https:\/\/mcp-share\.example\.test\/share#[A-Za-z0-9_-]{43}$/);
  assert.equal((result.token as string).length,43);
});

async function startControlPlane(t:import('node:test').TestContext,root:string){
  const admin=await token(),adapter=await token();
  const external=process.env.MCP_SUITE_CONTROL_FIXTURE;
  // A split product checkout uses a separately built, trusted control-plane
  // artifact. The monorepo development test still supports its local source.
  const cwd=external?dirname(external):fileURLToPath(new URL('../../../../../apps/control-plane/',import.meta.url));
  if(external&&!isAbsolute(external))throw Error('MCP_SUITE_CONTROL_FIXTURE must be an absolute built control-plane entry');
  const entry=external??join(cwd,'src/main.ts');
  try{assert.ok(statSync(entry).isFile());}catch{throw Error('Control-plane test fixture unavailable; set MCP_SUITE_CONTROL_FIXTURE to the separately built dist/main.js');}
  const child=spawn(process.execPath,external?[entry]:['--import','tsx',entry],{
    cwd,
    env:{PATH:process.env.PATH, MCP_CONTROL_HOST:'127.0.0.1',MCP_CONTROL_PORT:'0',
      MCP_CONTROL_ADMIN_TOKEN:admin,MCP_CONTROL_MODRA_TOKEN:adapter,
      MCP_CONTROL_SQLITE_PATH:join(root,'control.sqlite')},
    stdio:['ignore','pipe','pipe']
  });
  const exited=once(child,'exit');
  t.after(async()=>{if(child.exitCode===null&&child.signalCode===null){child.kill();await exited;}});
  child.stderr.resume();
  const lines=createInterface({input:child.stdout});
  let base='';
  for await(const line of lines){
    const match=/Control Plane listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(line);
    if(match){base=match[1];break;}
  }
  assert.ok(base,'control plane did not start');
  const request=(path:string,method='GET',credential?:string,body?:unknown)=>
    fetch(base+path,{method,redirect:'manual',headers:{...(body!==undefined?{'content-type':'application/json'}:{}),
      ...(credential?{authorization:'Bearer '+credential}:{})},
      body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(8000)});
  const space=await (await request('/api/admin/spaces','POST',admin,{name:'share-space'})).json() as {id:string};
  const issued=await (await request('/api/admin/keys','POST',admin,{name:'client',grants:['modra'],spaceId:space.id})).json() as {key:string};
  return {url:base,admin,adapter,spaceId:space.id,key:issued.key,request};
}

test('real HTTP share session serves a fixed revision and follows active/revoked/expired state',{timeout:60000},async t=>{
  const root=rootFor(t);
  const control=await startControlPlane(t,root);
  const req=await api(t,{
    MCP_CONTROL_URL:control.url,
    MCP_CONTROL_ADAPTER_TOKEN:control.adapter,
    MODRA_PUBLIC_ORIGIN:'https://share.example.test'
  });
  const projectResponse=await req('/api/projects','POST',control.key,{name:'Share model'});
  assert.equal(projectResponse.status,201);
  const project=await projectResponse.json() as {id:string;name:string};
  const shareResponse=await req(`/api/projects/${project.id}/share`,'POST',control.key,{revision:1,title:'Share model v1'});
  assert.equal(shareResponse.status,201);
  const share=await shareResponse.json() as {share:{id:string;status:string};token:string;publicUrl:string;snapshotRef:string;snapshotDigest:string};
  assert.equal(share.share.status,'active');
  assert.match(share.publicUrl,/^https:\/\/share\.example\.test\/share#[A-Za-z0-9_-]{43}$/);
  assert.equal(share.snapshotRef,`modra/share-snapshots/${project.id}/1`);
  assert.match(share.snapshotDigest,/^[0-9a-f]{64}$/);
  assert.equal((await req('/api/projects','GET')).status,401);
  assert.equal((await req('/mcp','POST')).status,401);
  const unknown=await req('/api/share/session','POST',undefined,{token:'A'.repeat(43)});
  assert.equal(unknown.status,404);
  assert.equal((await unknown.json() as {code:string}).code,'share-not-found');

  const expiredResponse=await req(`/api/projects/${project.id}/share`,'POST',control.key,
    {revision:1,expiresAt:new Date(Date.now()+300).toISOString()});
  assert.equal(expiredResponse.status,201);
  const expired=await expiredResponse.json() as {share:{id:string};token:string};
  const deleteResponse=await req(`/api/projects/${project.id}/share`,'POST',control.key,{revision:1});
  assert.equal(deleteResponse.status,201);
  const deleteShare=await deleteResponse.json() as {token:string};

  const sessionResponse=await req('/api/share/session','POST',undefined,{token:share.token});
  assert.equal(sessionResponse.status,200);
  const setCookie=sessionResponse.headers.get('set-cookie');
  assert.ok(setCookie?.includes('modra_share='));
  const cookie=setCookie!.split(';')[0];
  const session=await sessionResponse.json() as {revision:number;title:string;snapshotDigest:string};
  assert.deepEqual([session.revision,session.title,session.snapshotDigest],[1,'Share model v1',share.snapshotDigest]);

  // Advance the project head. The share session and snapshot must remain on v1.
  const advanced=await req(`/api/projects/${project.id}/commit`,'POST',control.key,
    {baseRevision:1,commands:[{op:'rename_project',name:'Share model head changed'}]});
  assert.equal(advanced.status,200);
  const history=await (await req(`/api/projects/${project.id}/versions`,'GET',control.key)).json() as Array<{revision:number}>;
  assert.deepEqual(history.map(item=>item.revision),[2,1]);
  const snapshotResponse=await req('/api/share/snapshot','GET',undefined,undefined,{cookie});
  assert.equal(snapshotResponse.status,200);
  const snapshot=await snapshotResponse.json() as {revision:number;project:{name:string;revision:number};snapshotDigest:string};
  assert.deepEqual([snapshot.revision,snapshot.project.name,snapshot.project.revision],
    [1,'Share model',1]);
  assert.equal(snapshot.snapshotDigest,share.snapshotDigest);
  const mesh=await req('/api/share/mesh.bin','GET',undefined,undefined,{cookie});
  assert.equal(mesh.status,200);
  assert.ok((await mesh.arrayBuffer()).byteLength>0);

  // Revocation blocks a new share session but cannot change the fixed snapshot.
  const revoke=await control.request('/api/admin/shares/'+share.share.id+'/revoke','POST',control.admin);
  assert.equal(revoke.status,200);
  const revoked=await req('/api/share/session','POST',undefined,{token:share.token});
  assert.equal(revoked.status,410);
  assert.equal((await revoked.json() as {code:string}).code,'share-revoked');
  assert.equal((await req('/api/share/snapshot','GET',undefined,undefined,{cookie})).status,200);

  await new Promise(resolve=>setTimeout(resolve,450));
  const expiredSession=await req('/api/share/session','POST',undefined,{token:expired.token});
  assert.equal(expiredSession.status,410);
  assert.equal((await expiredSession.json() as {code:string}).code,'share-expired');

  // Deleting the project does not delete the copied immutable snapshot.
  assert.equal((await req('/api/projects/'+project.id,'DELETE',control.key)).status,204);
  const afterDelete=await req('/api/share/session','POST',undefined,{token:deleteShare.token});
  assert.equal(afterDelete.status,200);
  const deleteCookie=afterDelete.headers.get('set-cookie')!.split(';')[0];
  assert.equal((await req('/api/share/snapshot','GET',undefined,undefined,{cookie:deleteCookie})).status,200);
  assert.equal((await req('/api/share/mesh.bin','GET',undefined,undefined,{cookie:deleteCookie})).status,200);

  // The control plane never returns or stores plaintext tokens in listings.
  const list=await (await control.request('/api/admin/shares','GET',control.admin)).json() as Array<Record<string,unknown>>;
  assert.equal(list.length,3);
  assert.ok(list.every(item=>!('token' in item)));
});
