import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {chmod,mkdtemp,readFile,rm,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {Store} from '../src/db.js';
import {makeApp,config} from '../src/app.js';
import {issue} from '../src/model.js';
import {snapshot} from '../src/snapshot.js';
import {type MapProduct,type DefaultLayerTree} from '@mcp-suite/control-contracts';

const secret=()=>randomBytes(32).toString('base64url');
const tree=(product:MapProduct,name='基础图层'):DefaultLayerTree=>({schemaVersion:1,product,nodes:[
  {kind:'group',id:'root',name:'基础',children:[{kind:'layer',id:'base',name,visible:true,opacity:.6,
    source:{kind:'xyz',url:'/tiles/{z}/{x}/{y}.png',maxZoom:16}}]}
]});

test('real HTTP: scoped draft/live/history, stale tabs, rollback preserves draft, separate product credentials and limits',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'mcp-layer-http-')),db=new Store(join(dir,'control.sqlite'));await db.init();
  const admin=secret(),ol=secret(),cs=secret(),modra=secret();
  const app=makeApp(db,config({MCP_CONTROL_ADMIN_TOKEN:admin,MCP_CONTROL_OPENLAYERS_TOKEN:ol,MCP_CONTROL_CESIUM_TOKEN:cs,MCP_CONTROL_MODRA_TOKEN:modra}));
  const server=app.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));await db.close();await rm(dir,{recursive:true,force:true});});
  const addr=server.address();assert.ok(addr&&typeof addr==='object');
  const request=(path:string,token:string,method='GET',body?:unknown,browser=false)=>fetch('http://127.0.0.1:'+addr.port+path,{method,
    headers:{authorization:'Bearer '+token,'content-type':'application/json',...(browser?{origin:'http://localhost'}:{})},body:JSON.stringify(body)});
  const base='/api/admin/default-layers',managed='/api/control/v1/default-layers';
  for(const token of [ol,cs,modra,'invalid'])assert.equal((await request(base,token)).status,401);
  assert.deepEqual(await (await request(base,admin)).json(),{products:['cesium','openlayers']});
  assert.equal((await request(managed+'/openlayers',ol)).status,204);
  for(const token of [cs,modra,admin])assert.equal((await request(managed+'/openlayers',token)).status,401);
  assert.equal((await request(managed+'/openlayers',ol,'GET',undefined,true)).status,403);
  assert.equal((await request(managed+'/modra',modra)).status,404);
  const a=tree('openlayers'),b=tree('openlayers','第二版'),draft=tree('openlayers','未发布修改');
  const edit=(expectedRevision:number,tree:unknown,p='openlayers')=>request(base+'/'+p+'/draft',admin,'PUT',{expectedRevision,tree});
  const publish=(expectedRevision:number,p='openlayers')=>request(base+'/'+p+'/publish',admin,'POST',{expectedRevision});
  const rollback=(expectedRevision:number,revision:number)=>request(base+'/openlayers/rollback',admin,'POST',{expectedRevision,revision});
  assert.equal((await publish(0)).status,409);
  assert.equal((await edit(0,tree('cesium'))).status,400);
  const bad={schemaVersion:1,product:'openlayers',nodes:[{kind:'layer',id:'bad',name:'bad',visible:true,opacity:1,source:{kind:'xyz',url:'/tiles/{x}/{y}/{z}?token='+admin}}]};
  const rejected=await edit(0,bad);assert.equal(rejected.status,400);assert.ok(!(await rejected.text()).includes(admin));
  assert.equal((await edit(0,{...a,nodes:['a'.repeat(140000)]})).status,413);
  const parallel=await Promise.all([edit(0,a),edit(0,a)]);assert.deepEqual(parallel.map(x=>x.status).sort(),[200,409]);
  assert.equal((await request(managed+'/openlayers',ol)).status,204);
  assert.equal((await publish(1)).status,200);
  assert.deepEqual(await (await request(managed+'/openlayers',ol)).json(),{revision:1,tree:a});
  assert.equal((await request(managed+'/cesium',cs)).status,204);
  assert.equal((await edit(0,tree('cesium'),'cesium')).status,200);
  assert.equal((await publish(1,'cesium')).status,200);
  assert.equal((await edit(2,b)).status,200);assert.equal((await publish(3)).status,200);
  assert.equal((await edit(4,draft)).status,200);
  assert.equal((await rollback(4,1)).status,409);assert.equal((await rollback(5,99)).status,404);
  const result=await rollback(5,1);assert.equal(result.status,200);const state=await result.json();
  assert.equal(state.publishedRevision,3);assert.deepEqual(state.draft,{revision:6,tree:draft,updatedAt:state.draft.updatedAt});
  assert.equal(state.history.items[0].restoredFrom,1);
  assert.deepEqual(await (await request(managed+'/openlayers',ol)).json(),{revision:3,tree:a});
  assert.deepEqual(await (await request(managed+'/cesium',cs)).json(),{revision:1,tree:tree('cesium')});
  assert.deepEqual(await (await request(base+'/openlayers/history/2',admin)).json(),{revision:2,tree:b});
  assert.deepEqual((await (await request(base+'/openlayers/history?before=2',admin)).json()).items.map((x:{revision:number})=>x.revision),[1]);
  assert.equal((await request(base+'/openlayers/history?before=-9',admin)).status,400);
  assert.equal((await request(base+'/openlayers/history/NaN',admin)).status,400);
  await db.freezeAndExport();assert.equal((await edit(6,draft)).status,409);
  assert.equal((await request(managed+'/openlayers',ol)).status,200);
});

test('OL-only product configuration exposes no Cesium editor or published data; valid trees can exceed existing 6 KiB API budget',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'mcp-layer-solo-')),db=new Store(join(dir,'db'));await db.init();
  const admin=secret(),ol=secret(),app=makeApp(db,config({MCP_CONTROL_ADMIN_TOKEN:admin,MCP_CONTROL_OPENLAYERS_TOKEN:ol}));
  const server=app.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));await db.close();await rm(dir,{recursive:true,force:true});});
  const a=server.address();assert.ok(a&&typeof a==='object');const url='http://127.0.0.1:'+a.port;
  const req=(path:string,key:string,method='GET',body?:unknown)=>fetch(url+path,{method,headers:{authorization:'Bearer '+key,'content-type':'application/json'},body:JSON.stringify(body)});
  const b='/api/admin/default-layers';
  for(const endpoint of ['/api/admin/products',b])assert.deepEqual((await (await req(endpoint,admin)).json()).products,['openlayers']);
  assert.equal((await req(b+'/cesium',admin)).status,404);
  assert.equal((await req('/api/control/v1/default-layers/cesium',ol)).status,404);
  const large:DefaultLayerTree={schemaVersion:1,product:'openlayers',nodes:Array.from({length:85},(_,i)=>({kind:'layer',id:'a'+i,name:'图层 '+i,visible:false,opacity:1,source:{kind:'wms',url:'/maps/service',layers:'roads',version:'1.1.1'}}))};
  assert.ok(Buffer.byteLength(JSON.stringify(large))>6144);assert.equal((await req(b+'/openlayers/draft',admin,'PUT',{expectedRevision:0,tree:large})).status,200);
  assert.equal((await req('/api/admin/keys',admin,'POST',{name:'a'.repeat(7000)})).status,413);
});

test('schema migration and full consistent backup restore: v1 authorization, stored releases/drafts/freeze survive; no overwrite',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'mcp-layer-backup-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const path=join(dir,'old.sqlite'),before=join(dir,'before.sqlite'),full=join(dir,'full.sqlite'),restore=join(dir,'restore.sqlite');
  const legacy=new DatabaseSync(path),{key,record:r}=issue('keep',['openlayers']);
  try{
    legacy.exec(await readFile(new URL('../sql/001-registry.sql',import.meta.url),'utf8'));legacy.exec('PRAGMA application_id=1296257107; PRAGMA user_version=1');
    legacy.prepare('INSERT INTO mcp_control_keys(id,name,key_hash,key_hint,space_id,enabled,created_at,grants) VALUES(?,?,?,?,?,?,?,?)')
      .run(r.id,r.name,r.keyHash,r.keyHint,r.spaceId,1,r.createdAt,JSON.stringify(r.grants));
  }finally{legacy.close();}await chmod(path,0o600);
  await snapshot(path,before);
  const original=new DatabaseSync(before,{readOnly:true});try{assert.equal(original.prepare('PRAGMA user_version').get()?.user_version,1);}finally{original.close();}
  const db=new Store(path);await db.init();
  const first=tree('openlayers');
  try{assert.deepEqual(await db.authorize('openlayers',key),{keyId:r.id,spaceId:r.spaceId});db.saveCatalog('openlayers',0,first);
    db.publishCatalog('openlayers',1);db.saveCatalog('openlayers',2,tree('openlayers','草稿'));
    await db.freezeAndExport();await snapshot(path,full);await assert.rejects(snapshot(path,before));
  }finally{await db.close();}
  await snapshot(full,restore);if(process.platform!=='win32')assert.equal((await stat(restore)).mode&0o077,0);
  const restored=new Store(restore);await restored.init();try{
    assert.deepEqual(await restored.authorize('openlayers',key),{keyId:r.id,spaceId:r.spaceId});
    assert.deepEqual(restored.catalogRelease('openlayers'),{revision:1,tree:first});
    assert.deepEqual(restored.catalogState('openlayers').draft.tree,tree('openlayers','草稿'));
    assert.throws(()=>restored.publishCatalog('openlayers',3),/冻结/);
  }finally{await restored.close();}
});
