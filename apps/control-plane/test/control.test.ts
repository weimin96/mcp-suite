import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,rm,access,chmod,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createInterface} from 'node:readline';
import {DatabaseSync} from 'node:sqlite';
import {makeApp,config} from '../src/app.js';
import {Store} from '../src/db.js';
import {importRegistry,issue,beatOf,digest} from '../src/model.js';

const secret=()=>randomBytes(32).toString('base64url');
test('independent admin and per-product credentials; optional product is unconfigured',()=>{
  const admin=secret();const cfg=config({MCP_CONTROL_ADMIN_TOKEN:admin});
  assert.equal(cfg.tokens.size,0);assert.throws(()=>config({MCP_CONTROL_ADMIN_TOKEN:admin,MCP_CONTROL_MODRA_TOKEN:admin}));
  assert.throws(()=>config({MCP_CONTROL_ADMIN_TOKEN:'weak'}));
});
test('legacy version 1 imports only Modra; v2 preserves scope and disabled state; invalid snapshots rejected as a whole',()=>{
  const r=issue('example',['modra'],randomUUID()).record;const old={...r,keyHint:'modra_sk_••••abcd',enabled:false};
  assert.deepEqual(importRegistry({version:1,keys:[old]}),[old]);
  const v2={...r,grants:['cesium']};assert.deepEqual(importRegistry({version:2,keys:[v2]}),[v2]);
  assert.throws(()=>importRegistry({version:2,keys:[old,{...old,id:randomUUID()}]}),/重复/);
  assert.throws(()=>importRegistry({version:2,keys:[{...old,grants:['cesium']}]}),/旧式/);
  assert.throws(()=>importRegistry({version:99,keys:[]}));
});
test('heartbeat accepts unknown counters, rejects unknown fields and impossible counters',()=>{
  const value={instanceId:'worker.1',mcpSessions:null,viewerConnected:3,viewerReady:1,inFlightRequests:0};
  assert.deepEqual(beatOf(value),value);for(const invalid of [{...value,prompt:'no'},{...value,viewerReady:4},{...value,mcpSessions:-1}])assert.throws(()=>beatOf(invalid));
});

test('only initializes a private registry; rejects missing export sources and unknown database formats without changing them',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'mcp-control-file-test-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=join(dir,'control.sqlite');
  const missing=new Store(file,{mustExist:true});
  try{await assert.rejects(missing.init(),{code:'ENOENT'});await assert.rejects(access(file),{code:'ENOENT'});}finally{await missing.close();}
  const registry=new Store(file);try{await registry.init();}finally{await registry.close();}
  if(process.platform!=='win32'){
    assert.equal((await stat(file)).mode & 0o077,0);
    await chmod(file,0o644);
    const exposed=new Store(file);
    try{await assert.rejects(exposed.init());}finally{await exposed.close();await chmod(file,0o600);}
  }
  const existing=new DatabaseSync(file);
  try{existing.exec('PRAGMA user_version=99');}finally{existing.close();}
  const future=new Store(file);try{await assert.rejects(future.init());}finally{await future.close();}
  const proof=new DatabaseSync(file,{readOnly:true});try{assert.equal(proof.prepare('PRAGMA user_version').get()?.user_version,99);}finally{proof.close();}
  const other=join(dir,'different.sqlite'),foreign=new DatabaseSync(other);
  try{foreign.exec('CREATE TABLE unrelated(id INTEGER PRIMARY KEY); INSERT INTO unrelated VALUES(1)');}finally{foreign.close();}
  await chmod(other,0o600);
  const wrong=new Store(other);try{await assert.rejects(wrong.init());}finally{await wrong.close();}
  const after=new DatabaseSync(other,{readOnly:true});
  try{assert.deepEqual(after.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(x=>x.name),['unrelated']);
    assert.equal(after.prepare('SELECT id FROM unrelated').get()?.id,1);}
  finally{after.close();}
});

test('real SQLite and HTTP: migrations, scoped auth, cross-process atomic rotation, telemetry and freeze/rollback', async t=>{
  const dir=await mkdtemp(join(tmpdir(),'mcp-control-sqlite-test-')),file=join(dir,'control.sqlite');
  const cleanup:Array<()=>unknown>=[()=>rm(dir,{recursive:true,force:true})];
  t.after(async()=>{for(const close of cleanup.reverse())await close();});
  const db=new Store(file),peer=new Store(file);
  cleanup.push(()=>db.close(),()=>peer.close());
  await Promise.all([db.init(),peer.init()]);
  const tokens={modra:secret(),cesium:secret(),openlayers:secret()},admin=secret();
  const app=makeApp(db,config({MCP_CONTROL_ADMIN_TOKEN:admin,MCP_CONTROL_MODRA_TOKEN:tokens.modra,MCP_CONTROL_CESIUM_TOKEN:tokens.cesium,MCP_CONTROL_OPENLAYERS_TOKEN:tokens.openlayers}));
  const server=app.listen(0,'127.0.0.1');await once(server,'listening');
  cleanup.push(async()=>{server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));});
  const a=server.address();assert.ok(a&&typeof a==='object');const origin='http://127.0.0.1:'+a.port;
  const req=(path:string,token:string,method='GET',body?:unknown)=>fetch(origin+path,{method,headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(body)});
  const auth=(p:keyof typeof tokens,key:string,token=tokens[p])=>req('/api/control/v1/authorize',token,'POST',{product:p,apiKey:key});
  const introspect=(p:keyof typeof tokens,keyId:string,spaceId:string)=>req('/api/control/v1/introspect',tokens[p],'POST',{product:p,keyId,spaceId});
  const legacy='modra_sk_'+secret(),row={...issue('legacy',['modra'],randomUUID()).record,keyHash:digest(legacy),keyHint:'modra_sk_••••'+legacy.slice(-4)};
  // The second insert fails after the first one would have been written. Neither may escape the transaction.
  await assert.rejects(db.migrate([row,{...row,id:randomUUID(),spaceId:randomUUID()}]));
  assert.deepEqual(await peer.list(),[]);
  assert.deepEqual(await peer.listSpaces(),[]);
  await db.migrate(importRegistry({version:1,keys:[row]}));await assert.rejects(peer.migrate([row]),/非空/);
  const spaces='/api/admin/spaces',keys='/api/admin/keys';
  assert.equal((await req(spaces,tokens.cesium)).status,401);
  assert.equal((await req(spaces,tokens.cesium,'POST',{name:'forbidden'})).status,401);
  assert.equal((await req(spaces,admin,'POST',{name:' '})).status,400);
  const created=await req(spaces,admin,'POST',{name:'  empty  '});assert.equal(created.status,201);
  const empty=await created.json();
  assert.deepEqual(Object.keys(empty).sort(),['createdAt','id','name']);
  assert.equal(empty.name,'empty');
  const listSpaces=async()=>await (await req(spaces,admin)).json();
  const beforeRejected=await listSpaces();
  assert.deepEqual(beforeRejected,[{id:row.spaceId,name:row.name,createdAt:row.createdAt},empty].sort((a,b)=>a.createdAt.localeCompare(b.createdAt)||a.id.localeCompare(b.id)));
  for(const spaceId of [null,'not-a-uuid'])assert.equal((await req(keys,admin,'POST',{name:'invalid',spaceId})).status,400);
  assert.equal((await req(keys,admin,'POST',{name:'missing',spaceId:randomUUID()})).status,404);
  assert.deepEqual(await listSpaces(),beforeRejected);
  assert.equal((await (await req(keys,admin)).json()).length,1);
  assert.deepEqual(await (await auth('modra',legacy)).json(),{spaceId:row.spaceId,keyId:row.id});
  assert.equal((await auth('cesium',legacy)).status,403);
  assert.equal((await auth('modra',legacy,tokens.cesium)).status,401);
  assert.equal((await req('/api/admin/keys',tokens.cesium)).status,401);
  assert.equal((await req('/api/admin/keys/'+row.id+'/grants',admin,'PATCH',{grants:['cesium']})).status,400);
  await assert.rejects(db.create('failed implicit Space',[]),/产品授权/);
  assert.deepEqual(await listSpaces(),beforeRejected);
  const siblingResult=await req(keys,admin,'POST',{name:'same space',spaceId:row.spaceId.toUpperCase(),grants:['modra']});
  assert.equal(siblingResult.status,201);
  const sibling=await siblingResult.json();
  assert.equal(sibling.record.spaceId,row.spaceId);assert.notEqual(sibling.record.id,row.id);assert.notEqual(sibling.key,legacy);
  assert.deepEqual(await (await auth('modra',sibling.key)).json(),{spaceId:row.spaceId,keyId:sibling.record.id});
  assert.equal((await auth('cesium',sibling.key)).status,403);
  // Two independent event loops and SQLite connections contend for the same enabled key.
  // Promise.all on two synchronous DatabaseSync wrappers in one process is not a concurrency test.
  const child=spawn(process.execPath,['--import','tsx',fileURLToPath(new URL('../src/main.ts',import.meta.url))],{
    env:{PATH:process.env.PATH,HOME:dir,MCP_CONTROL_SQLITE_PATH:file,MCP_CONTROL_HOST:'127.0.0.1',MCP_CONTROL_PORT:'0',MCP_CONTROL_ADMIN_TOKEN:admin},
    stdio:['ignore','pipe','pipe'],
  });
  const closed=once(child,'close');
  cleanup.push(async()=>{if(child.exitCode===null&&child.signalCode===null)child.kill('SIGTERM');await closed;});
  const lines=createInterface({input:child.stdout});
  cleanup.push(()=>lines.close());
  const [line]=await Promise.race([once(lines,'line',{signal:AbortSignal.timeout(15000)}),closed.then(()=>{throw Error('Peer did not start');})]);
  const remote=String(line).match(/http:\/\/127\.0\.0\.1:\d+$/)?.[0];assert.ok(remote,'peer ready on an ephemeral loopback port');
  const races=await Promise.all([origin,remote].map(base=>fetch(base+'/api/admin/keys/'+row.id+'/rotate',
    {method:'POST',headers:{authorization:'Bearer '+admin,connection:'close'}})));
  assert.deepEqual(races.map(r=>r.status).sort((a,b)=>a-b),[200,409]);
  const replacement=await races.find(r=>r.ok)!.json();
  assert.equal(replacement.record.spaceId,row.spaceId);assert.equal((await auth('modra',legacy)).status,403);
  assert.equal((await introspect('modra',row.id,row.spaceId)).status,403);
  const id=replacement.record.id;
  assert.equal((await req('/api/admin/keys/'+id+'/grants',admin,'PATCH',{grants:['cesium','modra','openlayers']})).status,200);
  for(const p of ['modra','cesium','openlayers'] as const){
    assert.deepEqual(await (await auth(p,replacement.key)).json(),{spaceId:row.spaceId,keyId:id});
    assert.equal((await introspect(p,id,row.spaceId)).status,200);
    assert.equal((await introspect(p,id,randomUUID())).status,403);
  }
  const beat={product:'cesium',instanceId:'workspace',mcpSessions:3,viewerConnected:2,viewerReady:0,inFlightRequests:null};
  assert.equal((await req('/api/control/v1/heartbeat',tokens.modra,'POST',beat)).status,401);
  assert.equal((await req('/api/control/v1/heartbeat',tokens.cesium,'POST',beat)).status,200);
  const configured=new Set<keyof typeof tokens>(['cesium','modra','openlayers']);
  const snapshot=await peer.monitor(configured);const c=snapshot.runtimes.find(r=>r.product==='cesium')!;
  assert.equal(c.viewerConnected,2);assert.equal(c.inFlightRequests,null);assert.equal(c.state,'reachable');
  const clockFixture=new DatabaseSync(file);
  try{clockFixture.prepare('UPDATE mcp_control_heartbeats SET received_at=? WHERE product=?').run(Date.now()-31_000,'cesium');}finally{clockFixture.close();}
  const stale=(await peer.monitor(configured)).runtimes.find(r=>r.product==='cesium')!;
  assert.equal(stale.state,'unavailable');assert.equal(stale.viewerConnected,null);
  const issued=await req(keys,admin,'POST',{name:'implicit',grants:['cesium']});assert.equal(issued.status,201);
  const info=await issued.json();assert.ok(info.key.startsWith('mcpctl_'));
  assert.notEqual(info.record.spaceId,row.spaceId);
  assert.ok((await listSpaces()).some((space:{id:string;name:string})=>space.id===info.record.spaceId&&space.name==='implicit'));
  const summary=await (await req(keys,admin)).text();
  assert.ok(![replacement.key,info.key,sibling.key,row.keyHash].some(value=>summary.includes(value)));
  assert.equal((await req(keys+'/'+id,admin,'DELETE')).status,200);
  for(const p of ['modra','cesium','openlayers'] as const)assert.equal((await auth(p,replacement.key)).status,403);
  assert.equal((await introspect('modra',id,row.spaceId)).status,403);
  assert.equal((await introspect('modra',sibling.record.id,row.spaceId)).status,200);
  assert.deepEqual(await (await auth('modra',sibling.key)).json(),{spaceId:row.spaceId,keyId:sibling.record.id});
  assert.equal((await auth('cesium',sibling.key)).status,403);
  const exported=await db.freezeAndExport();
  assert.deepEqual(Object.keys(exported).sort(),['keys','version']);assert.equal(exported.version,2);
  assert.equal(importRegistry(exported).length,4);assert.equal(exported.keys.find(k=>k.id===row.id)?.keyHash,row.keyHash);
  assert.ok(!exported.keys.some(k=>k.spaceId===empty.id));
  assert.equal((await req(spaces,admin,'POST',{name:'frozen'})).status,409);
  assert.equal((await req(keys,admin,'POST',{name:'frozen',spaceId:empty.id})).status,409);
  await assert.rejects(peer.create('blocked',['modra']),/已冻结/);
  const restarted=new Store(file);
  try{
    await restarted.init();
    await assert.rejects(restarted.create('frozen after reopen',['modra']),/已冻结/);
    assert.deepEqual(await restarted.authorize('cesium',info.key),{spaceId:info.record.spaceId,keyId:info.record.id});
    assert.deepEqual(await restarted.listSpaces(),await listSpaces());
  }finally{await restarted.close();}
  const replay=new Store(join(dir,'replay.sqlite'));
  try{
    await replay.init();await replay.migrate(importRegistry(exported));
    assert.deepEqual(await replay.list(),await db.list());
    assert.deepEqual(await replay.authorize('modra',sibling.key),{spaceId:row.spaceId,keyId:sibling.record.id});
    assert.equal(await replay.authorize('modra',replacement.key),null);
    assert.deepEqual((await replay.listSpaces()).map(space=>space.id).sort(),[row.spaceId,info.record.spaceId].sort());
  }finally{await replay.close();}
  await peer.thaw();assert.ok((await db.create('resumed',['modra'])).key);
});
