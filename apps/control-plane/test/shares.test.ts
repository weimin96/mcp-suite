import {CONTROL_SCHEMA_VERSION} from '../src/control-schema.js';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {chmod,mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import type {Server} from 'node:http';
import {makeApp,config} from '../src/app.js';
import {Store} from '../src/db.js';

const secret=()=>randomBytes(24).toString('base64url');
const now='2026-12-11T02:00:00.000Z';
const digest='a'.repeat(64);

const listen=async(app:ReturnType<typeof makeApp>)=>{
  const server=app.listen(0,'127.0.0.1');await once(server,'listening');
  const address=server.address();assert.ok(address&&typeof address==='object');
  return {server,origin:'http://127.0.0.1:'+address.port};
};
const stop=async(server:Server)=>{server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));};

test('a share public origin must be a credential-free HTTP(S) base',()=>{
  assert.throws(()=>config({MCP_CONTROL_ADMIN_TOKEN:secret(),MCP_SHARE_PUBLIC_ORIGIN:'https://user:pass@example.test'}),/MCP_SHARE_PUBLIC_ORIGIN/);
  assert.equal(config({MCP_CONTROL_ADMIN_TOKEN:secret(),MCP_SHARE_PUBLIC_ORIGIN:'https://share.example.test/apps/'}).sharePublicBase,
    'https://share.example.test/apps');
});

test('existing v1 through v4 control databases upgrade and gain the share tables',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'mcp-share-migration-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const scripts=['001-registry.sql','002-default-layers.sql','003-spaces.sql','004-catalog-epoch.sql'];
  for(const version of [1,2,3,4]){
    const file=join(dir,'v'+version+'.sqlite');
    const legacy=new DatabaseSync(file);
    try{
      for(const script of scripts.slice(0,version))legacy.exec(await readFile(new URL('../sql/'+script,import.meta.url),'utf8'));
      legacy.exec('PRAGMA application_id=1296257107; PRAGMA user_version='+version);
      if(version>=3)legacy.prepare('INSERT INTO mcp_control_spaces(id,name,created_at) VALUES(?,?,?)')
        .run('4bdb74b0-2864-409b-a18d-3568e3bb73ba','旧 Space',now);
      legacy.exec('UPDATE mcp_control_state SET writes_frozen=1');
    }finally{legacy.close();}
    await chmod(file,0o600);
    const store=new Store(file);await store.init();
    try{
      assert.deepEqual(await store.listSpaces(),version>=3?[{id:'4bdb74b0-2864-409b-a18d-3568e3bb73ba',name:'旧 Space',createdAt:now}]:[]);
    }finally{await store.close();}
    const proof=new DatabaseSync(file,{readOnly:true});
    try{
      assert.equal(proof.prepare('PRAGMA user_version').get()?.user_version,CONTROL_SCHEMA_VERSION);
      assert.equal(proof.prepare('SELECT writes_frozen AS frozen FROM mcp_control_state WHERE singleton=1').get()?.frozen,1);
      const tables=proof.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('mcp_work_refs','mcp_share_links') ORDER BY name").all().map(row=>row.name);
      assert.deepEqual(tables,['mcp_share_links','mcp_work_refs']);
    }finally{proof.close();}
  }
});

test('share create, token storage, introspection, rotation, revoke/restore, expiry and freeze',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'mcp-share-lifecycle-')),file=join(dir,'control.sqlite');
  const store=new Store(file);await store.init();
  const admin=secret(),cesium=secret(),openlayers=secret(),modra=secret();
  const app=makeApp(store,config({
    MCP_CONTROL_ADMIN_TOKEN:admin,
    MCP_CONTROL_CESIUM_TOKEN:cesium,
    MCP_CONTROL_OPENLAYERS_TOKEN:openlayers,
    MCP_CONTROL_MODRA_TOKEN:modra,
    MCP_SHARE_PUBLIC_ORIGIN:'https://share.example.test/apps',
  }));
  const {server,origin}=await listen(app);
  t.after(async()=>{await stop(server);await store.close();await rm(dir,{recursive:true,force:true});});
  const call=(path:string,token:string|undefined,method='GET',body?:unknown)=>fetch(origin+path,{
    method,headers:{...(token===undefined?{}:{authorization:'Bearer '+token}),'content-type':'application/json'},
    body:body===undefined?undefined:JSON.stringify(body),
  });
  const json=async(response:Response)=>await response.json() as Record<string,any>;
  const adminCall=(path:string,method='GET',body?:unknown)=>call(path,admin,method,body);
  const productCall=(product:'modra'|'cesium'|'openlayers',path:string,token:string,body:unknown)=>call(path,token,'POST',{product,...body as object});
  const introspect=(product:'modra'|'cesium'|'openlayers',token:string)=>{
    const bearer={modra,cesium,openlayers}[product];
    return productCall(product,'/api/control/v1/shares/introspect',bearer,{token});
  };

  const space=await json(await adminCall('/api/admin/spaces','POST',{name:'分享空间'}));
  assert.equal((await call('/api/admin/shares',undefined)).status,401);
  const workId=randomUUID();
  const payload={
    product:'cesium',spaceId:space.id,
    work:{workId,title:'场景作品',headRevision:3,createdAt:now,updatedAt:now},
    snapshotRef:'works/'+workId+'/3.json',snapshotDigest:digest,
    title:'公开场景',revision:3,capabilities:['view','interact'],expiresAt:null,
  };
  const createdResponse=await productCall('cesium','/api/control/v1/shares',cesium,payload);
  assert.equal(createdResponse.status,201);
  const created=await json(createdResponse);
  assert.match(created.token,/^[A-Za-z0-9_-]{43}$/);
  assert.equal(created.publicUrl,'https://share.example.test/apps/share#'+created.token);
  assert.deepEqual(Object.keys(created.share).sort(),
    ['capabilities','createdAt','expiresAt','id','lastViewedAt','product','revision','spaceId','status','title','updatedAt','viewCount','workId']);
  assert.equal(created.share.status,'active');
  assert.equal(created.share.viewCount,0);
  const shareId=created.share.id;

  // The database stores only a digest and a safe hint; the full token never appears anywhere.
  const raw=new DatabaseSync(file,{readOnly:true});
  try{
    const row=raw.prepare('SELECT token_hash AS hash,token_hint AS hint,public_url AS publicUrl,snapshot_ref AS snapshotRef,snapshot_digest AS snapshotDigest FROM mcp_share_links WHERE id=?').get(shareId);
    assert.equal(row?.hash,createHash('sha256').update(created.token).digest('hex'));
    assert.equal(row?.hint,'••••'+created.token.slice(-4));
    assert.equal(row?.publicUrl,'https://share.example.test/apps/share');
    assert.equal(row?.snapshotRef,'works/'+workId+'/3.json');
    assert.equal(row?.snapshotDigest,digest);
    assert.equal(JSON.stringify(row).includes(created.token),false);
  }finally{raw.close();}
  const listText=await (await adminCall('/api/admin/shares')).text();
  assert.equal(listText.includes(created.token),false);
  const list=JSON.parse(listText) as Array<Record<string,unknown>>;
  assert.equal(list.length,1);assert.equal(list[0].id,shareId);
  const detailText=await (await adminCall('/api/admin/shares/'+shareId)).text();
  assert.equal(detailText.includes(created.token),false);
  assert.equal((await adminCall('/api/admin/shares/'+randomUUID())).status,404);
  assert.equal((await adminCall('/api/admin/shares/not-a-uuid')).status,400);

  const first=await introspect('cesium',created.token);
  assert.equal(first.status,200);
  const firstBody=await json(first);
  assert.equal(firstBody.share.id,shareId);
  assert.equal(firstBody.snapshotRef,'works/'+workId+'/3.json');
  assert.equal(firstBody.snapshotDigest,digest);
  assert.equal(firstBody.share.viewCount,1);
  assert.ok(Number.isFinite(Date.parse(firstBody.share.lastViewedAt)));
  const second=await json(await introspect('cesium',created.token));
  assert.equal(second.share.viewCount,2);
  assert.equal((await introspect('openlayers',created.token)).status,404);
  assert.equal((await call('/api/control/v1/shares/introspect',openlayers,'POST',{product:'cesium',token:created.token})).status,401);
  assert.equal((await call('/api/control/v1/shares/introspect',modra,'POST',{product:'modra',token:'short'})).status,400);

  // Work metadata is product/space-owned and the share revision cannot exceed its head.
  assert.equal((await productCall('openlayers','/api/control/v1/shares',openlayers,{...payload,product:'openlayers'})).status,409);
  const secondSpace=await json(await adminCall('/api/admin/spaces','POST',{name:'另一个空间'}));
  assert.equal((await productCall('cesium','/api/control/v1/shares',cesium,{...payload,spaceId:secondSpace.id})).status,409);
  assert.equal((await productCall('cesium','/api/control/v1/shares',cesium,{...payload,revision:4})).status,409);
  assert.equal((await productCall('cesium','/api/control/v1/shares',cesium,{...payload,spaceId:randomUUID()})).status,404);

  // Rotation invalidates the previous token while keeping the same share record.
  const rotated=await json(await adminCall('/api/admin/shares/'+shareId+'/rotate','POST'));
  assert.notEqual(rotated.token,created.token);
  assert.equal(rotated.share.id,shareId);
  assert.equal(rotated.publicUrl,'https://share.example.test/apps/share#'+rotated.token);
  assert.equal((await introspect('cesium',created.token)).status,404);
  const rotatedView=await json(await introspect('cesium',rotated.token));
  assert.equal(rotatedView.share.viewCount,3);
  const revoked=await json(await adminCall('/api/admin/shares/'+shareId+'/revoke','POST'));
  assert.equal(revoked.status,'revoked');
  assert.equal((await adminCall('/api/admin/shares/'+shareId+'/revoke','POST')).status,409);
  const revokedResponse=await introspect('cesium',rotated.token);
  assert.equal(revokedResponse.status,200);
  const revokedView=await json(revokedResponse);
  assert.equal(revokedView.share.status,'revoked');
  assert.equal(revokedView.snapshotRef,null);
  assert.equal(revokedView.snapshotDigest,null);
  assert.equal(revokedView.share.viewCount,3);
  assert.equal((await adminCall('/api/admin/shares/'+shareId+'/rotate','POST')).status,409);
  const restored=await json(await adminCall('/api/admin/shares/'+shareId+'/restore','POST'));
  assert.equal(restored.status,'active');
  assert.equal((await adminCall('/api/admin/shares/'+shareId+'/restore','POST')).status,409);
  assert.equal((await json(await introspect('cesium',rotated.token))).share.viewCount,4);

  // Expiry is computed from expiresAt; extending it revives the link without a token change.
  const expired=await json(await adminCall('/api/admin/shares/'+shareId,'PATCH',{expiresAt:'2020-01-01T00:00:00.000Z'}));
  assert.equal(expired.status,'expired');
  const expiredView=await json(await introspect('cesium',rotated.token));
  assert.equal(expiredView.share.status,'expired');
  assert.equal(expiredView.snapshotRef,null);
  assert.equal(expiredView.share.viewCount,4);
  const updated=await json(await adminCall('/api/admin/shares/'+shareId,'PATCH',{
    title:'重新发布',capabilities:['view','download'],expiresAt:'2099-01-01T00:00:00.000Z',
  }));
  assert.equal(updated.status,'active');assert.equal(updated.title,'重新发布');
  assert.deepEqual(updated.capabilities,['view','download']);
  assert.equal((await adminCall('/api/admin/shares/'+shareId,'PATCH',{title:''})).status,400);
  assert.equal((await adminCall('/api/admin/shares/'+shareId,'PATCH',{})).status,400);

  // A second work can be created with a caller-supplied public base; the configured base is optional.
  const customWork=randomUUID();
  const custom=await json(await productCall('cesium','/api/control/v1/shares',cesium,{
    ...payload,work:{...payload.work,workId:customWork,title:'第二件'},snapshotRef:'works/'+customWork+'/3.json',
    title:'自定义地址',publicBase:'https://custom.example.test/base/',
  }));
  assert.equal(custom.publicUrl,'https://custom.example.test/base/share#'+custom.token);

  // Freezing management writes blocks create/update/revoke/rotate but not view telemetry.
  await store.freezeAndExport();
  assert.equal((await productCall('cesium','/api/control/v1/shares',cesium,{
    ...payload,work:{...payload.work,workId:randomUUID()},snapshotRef:'works/x/3.json',
  })).status,409);
  assert.equal((await adminCall('/api/admin/shares/'+shareId,'PATCH',{title:'冻结'})).status,409);
  assert.equal((await adminCall('/api/admin/shares/'+shareId+'/revoke','POST')).status,409);
  assert.equal((await adminCall('/api/admin/shares/'+shareId+'/rotate','POST')).status,409);
  const frozenView=await json(await introspect('cesium',rotated.token));
  assert.equal(frozenView.share.status,'active');
  assert.equal(frozenView.share.viewCount,5);
  await store.thaw();
});

test('creating a share without any configured or submitted public base is rejected',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'mcp-share-base-')),file=join(dir,'control.sqlite');
  const store=new Store(file);await store.init();
  const admin=secret(),cesium=secret();
  const app=makeApp(store,config({MCP_CONTROL_ADMIN_TOKEN:admin,MCP_CONTROL_CESIUM_TOKEN:cesium}));
  const {server,origin}=await listen(app);
  t.after(async()=>{await stop(server);await store.close();await rm(dir,{recursive:true,force:true});});
  const call=(path:string,token:string,method='GET',body?:unknown)=>fetch(origin+path,{
    method,headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
  const space=await (await call('/api/admin/spaces',admin,'POST',{name:'空间'})).json() as {id:string};
  const workId=randomUUID();
  const payload={product:'cesium',spaceId:space.id,
    work:{workId,title:'作品',headRevision:1,createdAt:now,updatedAt:now},
    snapshotRef:'works/'+workId+'/1.json',snapshotDigest:digest,title:'分享',revision:1};
  assert.equal((await call('/api/control/v1/shares',cesium,'POST',payload)).status,400);
  assert.equal((await call('/api/control/v1/shares',cesium,'POST',{...payload,publicBase:'https://user:pass@example.test'})).status,400);
  assert.equal((await call('/api/control/v1/shares',cesium,'POST',{...payload,publicBase:'https://example.test?x=1'})).status,400);
  assert.equal((await call('/api/control/v1/shares',cesium,'POST',{...payload,publicBase:'http://127.0.0.1:9999'})).status,201);
});
