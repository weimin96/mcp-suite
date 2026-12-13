import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import {generateKeyPairSync,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtempSync,rmSync} from 'node:fs';
import {type Server,createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createReleasePackage} from '@mcp-suite/plugin-sdk/release';
import {config,makeApp} from '../src/app.js';
import {Store} from '../src/db.js';
import {pluginManagementTag} from '../src/plugin-preconditions.js';
import {parsePluginReleasePackage} from '../src/plugin-release-package.js';
import {PluginRuntimeController} from '../src/plugin-runtime.js';
import {ReleaseCatalog} from '../src/releases/catalog.js';
import {ReleaseRepository} from '../src/releases/repository.js';

const id='catalog.fixture',path='plugins/'+id+'/releases';
function latch(){
  let release!:()=>void;
  const pending=new Promise<void>(resolve=>release=resolve);
  return {pending,release};
}
async function listen(server:Server){
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const addr=server.address();assert.ok(addr&&typeof addr==='object');
  return 'http://127.0.0.1:'+addr.port;
}
async function close(server:Server){
  server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));
}
async function fixture(t:TestContext){
  const dir=mkdtempSync(join(tmpdir(),'catalog-http-'));
  const store=new Store(join(dir,'fixture.sqlite'));await store.init();
  const key=generateKeyPairSync('ed25519'),admin=randomUUID();
  const keys=['MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS','MCP_CONTROL_PLUGIN_REGISTRY_URL','MCP_CONTROL_PLUGIN_REGISTRY_TOKEN'];
  const saved=keys.map(k=>process.env[k]);
  process.env.MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS=JSON.stringify([key.publicKey.export({type:'spki',format:'der'}).toString('base64')]);
  delete process.env.MCP_CONTROL_PLUGIN_REGISTRY_TOKEN;
  const controller=new PluginRuntimeController(store,{pollMs:1000,retryDelaysMs:[]});
  const server=createServer(makeApp(store,config({MCP_CONTROL_ADMIN_TOKEN:admin}),controller));
  const origin=await listen(server);
  t.after(async()=>{
    await controller.close();await close(server);await store.close();
    keys.forEach((k,i)=>saved[i]===undefined?delete process.env[k]:process.env[k]=saved[i]);
    rmSync(dir,{recursive:true,force:true});
  });
  const request=(suffix:string,body?:unknown,tag?:string,method=body===undefined?'GET':'POST')=>fetch(origin+'/api/admin/'+suffix,{
    method,headers:{authorization:'Bearer '+admin,'content-type':'application/json',...(tag&&{'if-match':tag})},
    body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(8000),
  });
  const release=(version:string,url='http://127.0.0.1:1/mcp')=>createReleasePackage(
    {schemaVersion:1,id,version,capabilities:['mcp'],runtime:{kind:'remote',url}},
    key.privateKey.export({format:'pem',type:'pkcs8'}));
  return {store,controller,request,release};
}

test('catalog: proof repair is byte-identical and a corrupt archive or manifest never receives a repaired proof',async t=>{
  const {store,request,release}=await fixture(t);
  const first=release('1.0.0'),next=release('1.1.0');
  assert.equal((await request(path,next.envelope)).status,404);
  assert.equal((await request('plugin-packages',{package:first.envelope})).status,201);
  assert.equal((await request(path,next.envelope)).status,201);
  const overview=await (await request(path+'/overview')).json();
  const {operation,releases,...state}=overview;
  assert.equal(operation,null);
  assert.equal(state.installedVersion,first.manifest.version);
  assert.equal(state.currentVersion,first.manifest.version);
  assert.equal(state.previousVersion,null);
  assert.deepEqual(await (await request(path+'/state')).json(),state);
  assert.deepEqual(await (await request(path)).json(),releases);
  assert.equal(releases.length,2);
  assert.deepEqual(Object.keys(releases[0]).sort(),['createdAt','digest','signer','version']);
  const download=()=>request(path+'/1.1.0/package');
  assert.deepEqual(Buffer.from(await (await download()).arrayBuffer()),Buffer.from(next.envelope.package,'base64'));
  const verify=()=>store.pluginAccessRead(db=>new ReleaseRepository(db).verifiedManifest(id,next.manifest.version));
  store.pluginAccessWrite(db=>db.prepare("UPDATE mcp_plugin_releases SET signature=NULL,public_key=NULL WHERE version='1.1.0'").run());
  assert.throws(verify,{status:403});
  assert.equal((await request(path,release('1.1.0','http://127.0.0.1:2/mcp').envelope)).status,409);
  assert.throws(verify,{status:403});
  assert.equal((await request(path,next.envelope)).status,200);
  assert.deepEqual(verify(),next.manifest);
  store.pluginAccessWrite(db=>db.prepare("UPDATE mcp_plugin_releases SET package=?,signature=NULL WHERE version='1.1.0'").run(Buffer.from('broken')));
  assert.equal((await download()).status,503);
  assert.equal((await request(path,next.envelope)).status,503);
  store.pluginAccessWrite(db=>db.prepare("UPDATE mcp_plugin_releases SET package=?,manifest=? WHERE version='1.1.0'")
    .run(Buffer.from(next.envelope.package,'base64'),JSON.stringify(first.manifest)));
  assert.equal((await request(path,next.envelope)).status,503);
  assert.equal(store.pluginAccessRead(db=>db.prepare("SELECT signature FROM mcp_plugin_releases WHERE version='1.1.0'").get()?.signature),null);
  assert.throws(verify,{status:503});
  assert.deepEqual(await (await request(path+'/overview')).json(),overview);
});

test('catalog: delayed registry reply cannot attach a release to a replacement registration',async t=>{
  const {request,release}=await fixture(t);
  const first=release('1.0.0'),next=release('1.1.0');
  const entered=latch(),resume=latch();
  const registry=createServer(async(_req,res)=>{
    entered.release();await resume.pending;
    res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(next.envelope));
  });
  process.env.MCP_CONTROL_PLUGIN_REGISTRY_URL=await listen(registry);
  t.after(async()=>{resume.release();await close(registry);});
  assert.equal((await request('plugin-packages',{package:first.envelope})).status,201);
  const old=await (await request(path+'/state')).json();
  const fetchPending=request(path+'/1.1.0/fetch',{});
  await Promise.race([entered.pending,new Promise((_,reject)=>setTimeout(()=>reject(Error('registry did not receive fetch')),4000).unref())]);
  assert.equal((await request('plugins/'+id,undefined,pluginManagementTag(old),'DELETE')).status,204);
  assert.equal((await request('plugin-packages',{package:first.envelope})).status,201);
  const current=await (await request(path+'/state')).json();
  assert.notEqual(old.owner,current.owner);assert.equal(old.configRevision,current.configRevision);
  resume.release();
  assert.equal((await fetchPending).status,412);
  assert.equal((await request(path+'/1.1.0/package')).status,404);
  assert.deepEqual(await (await request(path+'/state')).json(),current);
  assert.equal((await request(path+'/1.1.0/fetch',{})).status,201);
});

test('catalog: deferred import rechecks trust, immutable conflicts and frozen writes under the final transaction',async t=>{
  const {store,release}=await fixture(t);
  const catalog=new ReleaseCatalog(store);
  const first=parsePluginReleasePackage(release('1.0.0').envelope);
  const pending=catalog.preflight(first);
  const trusted=process.env.MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS!;
  process.env.MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS='[]';
  assert.throws(()=>catalog.save(first,true,pending),{status:403});
  assert.deepEqual(store.listPlugins(),[]);
  process.env.MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS=trusted;
  catalog.save(first,true,pending);
  const next=parsePluginReleasePackage(release('1.1.0').envelope);
  const fence=catalog.preflight(next);
  catalog.save(parsePluginReleasePackage(release('1.1.0','http://127.0.0.1:3/mcp').envelope),true);
  assert.throws(()=>catalog.save(next,true,fence),{status:409});
  const last=parsePluginReleasePackage(release('1.2.0').envelope),lastFence=catalog.preflight(last);
  await store.freezeAndExport();
  assert.throws(()=>catalog.save(last,true,lastFence),{status:409});
  assert.equal(catalog.versions(id).length,2);
});
