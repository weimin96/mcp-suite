import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {once} from 'node:events';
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
  const r=issue('example',['modra']).record;const old={...r,keyHint:'modra_sk_••••abcd',enabled:false};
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

const base=process.env.MCP_CONTROL_TEST_DATABASE_URL;
test('real PostgreSQL and HTTP: migrations, scoped auth and introspection, atomic rotation, telemetry and freeze/rollback', {skip:!base&&'requires disposable local MCP_CONTROL_TEST_DATABASE_URL'},async t=>{
  const u=new URL(base!);
  if(!['127.0.0.1','localhost','[::1]',''].includes(u.hostname)||u.searchParams.has('host')&&!u.searchParams.get('host')?.startsWith('/'))throw new Error('tests only accept local PostgreSQL');
  const schema='control_test_'+randomBytes(10).toString('hex'),bootstrap=new Store(u.href);
  await bootstrap.pool.query('CREATE SCHEMA '+schema);
  t.after(async()=>{try{await bootstrap.pool.query('DROP SCHEMA '+schema+' CASCADE');}finally{await bootstrap.close();}});
  u.searchParams.set('options','-c search_path='+schema);
  const db=new Store(u.href),peer=new Store(u.href);
  t.after(async()=>{await Promise.all([db.close(),peer.close()]);});
  await Promise.all([db.init(),peer.init()]);
  const tokens={modra:secret(),cesium:secret(),openlayers:secret()},admin=secret();
  const app=makeApp(db,config({MCP_CONTROL_ADMIN_TOKEN:admin,MCP_CONTROL_MODRA_TOKEN:tokens.modra,MCP_CONTROL_CESIUM_TOKEN:tokens.cesium,MCP_CONTROL_OPENLAYERS_TOKEN:tokens.openlayers}));
  const server=app.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));});
  const a=server.address();assert.ok(a&&typeof a==='object');const origin='http://127.0.0.1:'+a.port;
  const req=(path:string,token:string,method='GET',body?:unknown)=>fetch(origin+path,{method,headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(body)});
  const auth=(p:keyof typeof tokens,key:string,token=tokens[p])=>req('/api/control/v1/authorize',token,'POST',{product:p,apiKey:key});
  const introspect=(p:keyof typeof tokens,keyId:string,spaceId:string)=>req('/api/control/v1/introspect',tokens[p],'POST',{product:p,keyId,spaceId});
  const legacy='modra_sk_'+secret(),row={...issue('legacy',['modra']).record,keyHash:digest(legacy),keyHint:'modra_sk_••••'+legacy.slice(-4)};
  await db.migrate(importRegistry({version:1,keys:[row]}));await assert.rejects(peer.migrate([row]),/非空/);
  assert.deepEqual(await (await auth('modra',legacy)).json(),{spaceId:row.spaceId,keyId:row.id});
  assert.equal((await auth('cesium',legacy)).status,403);
  assert.equal((await auth('modra',legacy,tokens.cesium)).status,401);
  assert.equal((await req('/api/admin/keys',tokens.cesium)).status,401);
  assert.equal((await req('/api/admin/keys/'+row.id+'/grants',admin,'PATCH',{grants:['cesium']})).status,400);
  const race=await Promise.all([db.rotate(row.id),peer.rotate(row.id)].map(p=>p.then(value=>({value})).catch(e=>({err:e}))));
  assert.equal(race.filter(r=>'value'in r).length,1);assert.equal(race.filter(r=>'err'in r&&r.err.status===409).length,1);
  const ok=race.find(r=>'value'in r);assert.ok(ok&&'value'in ok);const replacement=ok.value;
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
  await db.pool.query("UPDATE mcp_control_heartbeats SET received_at=now()-interval '31 seconds' WHERE product='cesium'");
  const stale=(await peer.monitor(configured)).runtimes.find(r=>r.product==='cesium')!;
  assert.equal(stale.state,'unavailable');assert.equal(stale.viewerConnected,null);
  const issued=await req('/api/admin/keys',admin,'POST',{name:'second',grants:['cesium']});assert.equal(issued.status,201);const info=await issued.json();assert.ok(info.key.startsWith('mcpctl_'));
  const summary=await (await req('/api/admin/keys',admin)).text();assert.ok(!summary.includes(replacement.key)&&!summary.includes(info.key)&&!summary.includes(row.keyHash));
  assert.equal((await req('/api/admin/keys/'+id,admin,'DELETE')).status,200);for(const p of ['modra','cesium','openlayers'] as const)assert.equal((await auth(p,replacement.key)).status,403);
  const exported=await db.freezeAndExport();assert.equal(importRegistry(exported).length,3);assert.equal(exported.keys.find(k=>k.id===row.id)?.keyHash,row.keyHash);
  await assert.rejects(peer.create('blocked',['modra']),/已冻结/);
  const restarted=new Store(u.href);try{await restarted.init();assert.deepEqual(await restarted.authorize('cesium',info.key),{spaceId:info.record.spaceId,keyId:info.record.id});}finally{await restarted.close();}
  await peer.thaw();assert.ok((await db.create('resumed',['modra'])).key);
});
