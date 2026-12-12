import {CONTROL_SCHEMA_VERSION} from '../src/control-schema.js';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {chmod,mkdtemp,readFile,rm} from 'node:fs/promises';
import type {Server} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {CATALOG_EPOCH_HEADER,type DefaultLayerTree,type MapProduct} from '@mcp-suite/control-contracts';
import {Store} from '../src/db.js';
import {makeApp,config} from '../src/app.js';
import {snapshot} from '../src/snapshot.js';
// The Runtime reader is the only local consumer of this wire contract; use its real source so the
// end-to-end test proves both sides instead of re-implementing the client rules here.
import {ControlError,createDefaultLayerReader} from '../../../packages/control-client/src/index.js';

const secret=()=>randomBytes(32).toString('base64url');
const tree=(product:MapProduct,name='基础图层'):DefaultLayerTree=>({schemaVersion:1,product,nodes:[
  {kind:'group',id:'root',name:'基础',children:[{kind:'layer',id:'base',name,visible:true,opacity:.6,
    source:{kind:'xyz',url:'/tiles/{z}/{x}/{y}.png',maxZoom:16}}]}
]});
const listen=async(app:ReturnType<typeof makeApp>,port=0)=>{
  const server=app.listen(port,'127.0.0.1');await once(server,'listening');
  const address=server.address();assert.ok(address&&typeof address==='object');
  return {server,port:address.port};
};
const stop=async(server:Server)=>{
  server.closeAllConnections();
  await new Promise<void>(done=>server.close(()=>done()));
};

test('the publication endpoint reports the catalog generation in a header and keeps the body {revision,tree}',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'mcp-catalog-generation-')),store=new Store(join(dir,'control.sqlite'));await store.init();
  const admin=secret(),ol=secret();
  const app=makeApp(store,config({MCP_CONTROL_ADMIN_TOKEN:admin,MCP_CONTROL_OPENLAYERS_TOKEN:ol}));
  const {server,port}=await listen(app);
  t.after(async()=>{await stop(server);await store.close();await rm(dir,{recursive:true,force:true});});
  const call=(path:string,token:string,method='GET',body?:unknown)=>fetch('http://127.0.0.1:'+port+path,{method,
    headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(body)});
  const published='/api/control/v1/default-layers/openlayers',base='/api/admin/default-layers';
  const initial=(await call(base+'/openlayers',admin).then(r=>r.json())).catalogEpoch;
  assert.match(initial.epoch,/^[0-9a-f]{32}$/);
  assert.equal(initial.previousEpoch,null);

  const empty=await call(published,ol);
  assert.equal(empty.status,204);
  // "Nothing published" is catalog state, so it also reports the generation.
  assert.equal(empty.headers.get(CATALOG_EPOCH_HEADER),initial.epoch);

  const shipped=tree('openlayers');
  assert.equal((await call(base+'/openlayers/draft',admin,'PUT',{expectedRevision:0,tree:shipped})).status,200);
  assert.equal((await call(base+'/openlayers/publish',admin,'POST',{expectedRevision:1})).status,200);
  const live=await call(published,ol);
  assert.equal(live.status,200);
  assert.equal(live.headers.get(CATALOG_EPOCH_HEADER),initial.epoch);
  // Already deployed Runtimes reject any body with more fields than {revision,tree}.
  assert.deepEqual(await live.json(),{revision:1,tree:shipped});

  const rejected=await call(published,secret());
  assert.equal(rejected.status,401);
  // An unconfigured product is a configuration verdict about the request, not catalog state.
  const unconfigured=await call('/api/control/v1/default-layers/cesium',admin);
  assert.equal(unconfigured.status,404);
  for(const response of [rejected,unconfigured])assert.equal(response.headers.get(CATALOG_EPOCH_HEADER),null);

  // Rotating is a management write: only the administrator may call it.
  assert.equal((await call(base+'/epoch/rotate',ol,'POST')).status,401);
  const rotated=await call(base+'/epoch/rotate',admin,'POST');
  assert.equal(rotated.status,200);
  const next=await rotated.json();
  assert.match(next.epoch,/^[0-9a-f]{32}$/);
  assert.notEqual(next.epoch,initial.epoch);
  assert.equal(next.previousEpoch,initial.epoch);
  assert.ok(Number.isFinite(Date.parse(next.rotatedAt)));
  const afterRotation=await call(published,ol);
  assert.equal(afterRotation.status,200);
  assert.equal(afterRotation.headers.get(CATALOG_EPOCH_HEADER),next.epoch);
  assert.deepEqual(await afterRotation.json(),{revision:1,tree:shipped});
  assert.deepEqual(store.catalogEpoch(),next);

  // A frozen database rejects the rotation exactly like any other management write.
  await store.freezeAndExport();
  assert.equal((await call(base+'/epoch/rotate',admin,'POST')).status,409);
  assert.equal((await call(published,ol)).status,200);
});

test('restore to an older snapshot keeps the old generation: a running reader rejects it until the administrator rotates',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'mcp-catalog-restore-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const live=join(dir,'control.sqlite'),older=join(dir,'before-disaster.sqlite'),restored=join(dir,'restored.sqlite');
  const admin=secret(),ol=secret();
  const secrets=config({MCP_CONTROL_ADMIN_TOKEN:admin,MCP_CONTROL_OPENLAYERS_TOKEN:ol});
  const base='/api/admin/default-layers';
  const before=tree('openlayers','灾难前已发布'),latest=tree('openlayers','灾难前最新发布');
  let server:Server|undefined,current:Store|undefined,disaster:Store|undefined;
  try{
    current=new Store(live);await current.init();
    let running=await listen(makeApp(current,secrets));server=running.server;
    const call=(path:string,method='GET',body?:unknown)=>fetch('http://127.0.0.1:'+running.port+path,{method,
      headers:{authorization:'Bearer '+admin,'content-type':'application/json'},body:JSON.stringify(body)});
    assert.equal((await call(base+'/openlayers/draft','PUT',{expectedRevision:0,tree:before})).status,200);
    assert.equal((await call(base+'/openlayers/publish','POST',{expectedRevision:1})).status,200);
    const epoch=current.catalogEpoch().epoch;
    // This point-in-time copy is the disaster-recovery target: one revision behind the live database.
    await snapshot(live,older);
    assert.equal((await call(base+'/openlayers/draft','PUT',{expectedRevision:2,tree:latest})).status,200);
    assert.equal((await call(base+'/openlayers/publish','POST',{expectedRevision:3})).status,200);

    const read=createDefaultLayerReader({url:'http://127.0.0.1:'+running.port,adapterToken:ol},'openlayers');
    assert.deepEqual(await read(),{revision:2,tree:latest});

    // The disaster: a full restore to an older snapshot. The restored database carries the old
    // generation with it, so this reader keeps refusing the restored revision as a rollback.
    await stop(server);server=undefined;await current.close();current=undefined;
    await snapshot(older,restored);
    disaster=new Store(restored);await disaster.init();
    assert.equal(disaster.catalogEpoch().epoch,epoch);
    assert.deepEqual(disaster.catalogRelease('openlayers'),{revision:1,tree:before});
    running=await listen(makeApp(disaster,secrets),running.port);server=running.server;
    await assert.rejects(read(),(error:unknown)=>error instanceof ControlError&&error.status===503,
      'the running Runtime must keep refusing the restored revision while the generation is unchanged');

    // The documented recovery step: rotate the generation on the restored control plane.
    const rotated=await fetch('http://127.0.0.1:'+running.port+base+'/epoch/rotate',{method:'POST',
      headers:{authorization:'Bearer '+admin,'content-type':'application/json'}});
    assert.equal(rotated.status,200);
    const generation=await rotated.json();
    assert.equal(generation.previousEpoch,epoch);
    // The same running reader now accepts the restored revision and replaces its cache with it.
    assert.deepEqual(await read(),{revision:1,tree:before});
    // Protection is not disabled: inside the new generation a lower revision is a rollback again.
    assert.equal((await call(base+'/openlayers/draft','PUT',{expectedRevision:2,tree:latest})).status,200);
    assert.equal((await call(base+'/openlayers/publish','POST',{expectedRevision:3})).status,200);
    assert.deepEqual(await read(),{revision:2,tree:latest});
    // The cache really is the restored publication, not a transient copy of the pre-disaster one.
    await stop(server);server=undefined;
    assert.deepEqual(await read(),{revision:2,tree:latest});
  }finally{
    if(server)await stop(server);
    await current?.close();await disaster?.close();
  }
});

test('an existing v3 database upgrades to the current version in place without re-running the earlier migrations',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'mcp-catalog-upgrade-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const path=join(dir,'v3.sqlite'),published=tree('openlayers','v3 已发布');
  const legacy=new DatabaseSync(path);
  try{
    for(const script of ['001-registry.sql','002-default-layers.sql','003-spaces.sql'])
      legacy.exec(await readFile(new URL('../sql/'+script,import.meta.url),'utf8'));
    legacy.exec('PRAGMA application_id=1296257107; PRAGMA user_version=3');
    legacy.prepare('INSERT INTO mcp_default_layer_releases(product,version,document,published_at,restored_from) VALUES(?,?,?,?,NULL)')
      .run('openlayers',7,JSON.stringify(published),'2025-01-01T00:00:00.000Z');
  }finally{legacy.close();}
  await chmod(path,0o600);
  const store=new Store(path);await store.init();
  try{
    assert.deepEqual(store.catalogRelease('openlayers'),{revision:7,tree:published});
    const sql=new DatabaseSync(path,{readOnly:true});
    try{
      assert.equal(sql.prepare('PRAGMA user_version').get()?.user_version,CONTROL_SCHEMA_VERSION);
      assert.equal(sql.prepare('SELECT count(*) AS rows FROM mcp_catalog_epoch').get()?.rows,1);
    }finally{sql.close();}
    assert.match(store.catalogEpoch().epoch,/^[0-9a-f]{32}$/);
  }finally{await store.close();}
});
