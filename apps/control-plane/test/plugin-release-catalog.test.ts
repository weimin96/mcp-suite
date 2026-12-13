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
  const request=(suffix:string,body?:unknown,tag?:string,method=body===undefined?'GET':'POST',contentType='application/json')=>fetch(origin+'/api/admin/'+suffix,{
    method,headers:{authorization:'Bearer '+admin,'content-type':contentType,...(tag&&{'if-match':tag})},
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
  const hasNext=()=>store.pluginAccessRead(db=>new ReleaseRepository(db).hasRelease(id,next.manifest.version));
  assert.equal((await request(path,next.envelope)).status,404);
  assert.equal(hasNext(),false);
  assert.equal((await request('plugin-packages',{package:first.envelope})).status,201);
  assert.equal((await request(path,next.envelope)).status,201);
  assert.equal(hasNext(),true);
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

for(const change of ['registration','revision'])test('catalog: delayed registry reply cannot cross a changed '+change,async t=>{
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
  if(change==='registration'){
    assert.equal((await request('plugins/'+id,undefined,pluginManagementTag(old),'DELETE')).status,204);
    assert.equal((await request('plugin-packages',{package:first.envelope})).status,201);
  }else{
    assert.equal((await request('plugins/'+id+'/desired-state',{desiredState:'enabled'},pluginManagementTag(old),'PUT')).status,200);
  }
  const current=await (await request(path+'/state')).json();
  if(change==='registration'){
    assert.notEqual(old.owner,current.owner);assert.equal(old.configRevision,current.configRevision);
  }else{
    assert.equal(old.owner,current.owner);assert.ok(current.configRevision>old.configRevision);
  }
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

async function shadowFixture(t:TestContext){
  const {store,controller,request,release}=await fixture(t);
  const entered=latch(),resume=latch(),received:string[]=[];
  const upstream=createServer(async(req,res)=>{
    if(req.method!=='POST'){res.writeHead(405).end();return;}
    let raw='';for await(const chunk of req)raw+=chunk;
    received.push(raw);
    const {method,id:rpcId}=JSON.parse(raw),version=req.url!.slice(1);
    const json=(result:unknown)=>res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({jsonrpc:'2.0',id:rpcId,result}));
    if(method==='notifications/initialized'){res.writeHead(202).end();return;}
    if(method==='initialize'){
      json({protocolVersion:'2025-11-25',capabilities:{tools:{}},serverInfo:{
        name:version==='1.4.0'?'unrelated':'fixture',version:version==='1.3.0'?'1.0.0':version,
      }});return;
    }
    if(method==='tools/list'){
      if(version==='1.5.0'){entered.release();await resume.pending;}
      const properties={text:{type:version==='1.6.0'?'integer':'string'},...(version!=='1.0.0'&&{limit:{type:'integer'}})};
      const required=version==='1.2.0'?['text','limit']:['text'];
      const inputSchema={type:'object',properties,required,...(version==='1.8.0'&&{additionalProperties:false})};
      json({tools:version==='1.7.0'?[]:[{name:'echo',inputSchema}]});return;
    }
    res.writeHead(400).end();
  });
  const origin=await listen(upstream);
  t.after(async()=>{resume.release();await close(upstream);});
  const packages=Array.from({length:9},(_,i)=>release('1.'+i+'.0',origin+'/1.'+i+'.0'));
  for(const pkg of packages)assert.equal((await request('plugin-packages',{package:pkg.envelope})).status,201);
  controller.start();controller.setDesiredState(id,'enabled');await controller.waitForState(id,'ready',5000);
  const tag=pluginManagementTag(await (await request(path+'/state')).json());
  const shadowPath=(i:number)=>path+'/'+packages[i].manifest.version+'/shadow';
  const body=(i:number)=>({baselineDigest:packages[0].digest,candidateDigest:packages[i].digest,samples:[{tool:'echo',fields:['text']}]});
  const shadow=(i:number,payload:unknown=body(i))=>request(shadowPath(i),payload,tag);
  return {store,request,release,entered,resume,received,tag,shadowPath,body,shadow};
}

test('shadow samples: only bounded field sets at the exact signed pair and registration may reach the candidate',async t=>{
  const {request,body,tag,received,shadowPath,shadow}=await shadowFixture(t);
  const original=body(1),initial=received.length;
  assert.equal((await request(shadowPath(1),original)).status,428);
  assert.equal((await request(shadowPath(1),original,tag,'POST','text/plain')).status,415);
  const stale=pluginManagementTag({owner:'0'.repeat(32),configRevision:1});
  assert.equal((await request(shadowPath(1),original,stale)).status,412);
  assert.equal((await shadow(1,{...original,baselineDigest:'0'.repeat(64)})).status,409);
  assert.equal((await shadow(1,body(2))).status,409);
  for(const invalid of [
    {'':1},{...original,extra:1},{...original,samples:[]},{...original,samples:Array(33).fill(original.samples[0])},
    {...original,samples:[{tool:'echo',fields:['text'],arguments:{text:'privateProbe'}}]},
    {...original,samples:[{tool:'echo',fields:['text','text']}]},
    {...original,samples:[{tool:'echo',fields:['text=privateProbe']}]},
    {...original,samples:[{tool:'echo',fields:Array.from({length:65},(_,i)=>'name'+i)}]},
  ])assert.equal((await shadow(1,invalid)).status,400);
  assert.equal((await request(shadowPath(1),{...original,extra:'x'.repeat(32*1024)},tag)).status,413);
  assert.equal(received.length,initial);
  // Neither a second URL serving the current version nor a different server
  // with the desired version can satisfy the optional sample check.
  assert.equal((await shadow(3)).status,409);
  assert.equal((await shadow(4)).status,409);
});

test('shadow samples: schema checks and ordinal failure reasons never forward names, replay arguments, or switch releases',async t=>{
  const {store,received,shadow,body}=await shadowFixture(t);
  const initial=store.getPluginRuntime(id);
  const ok=await shadow(1);assert.equal(ok.status,200);
  const report=await ok.json();
  assert.equal(report.compatible,true);
  const {samples,...digests}=body(1);
  assert.deepEqual(report.regression,{...digests,baselineVersion:'1.0.0',candidateVersion:'1.1.0',
    runtimeRevision:initial.revision,count:1,passed:1,failures:[]});
  const invalid=await shadow(1,{...body(1),samples:[...samples,
    {tool:'privateProbe',fields:[]},{tool:'echo',fields:['text','privateProbe']},{tool:'echo',fields:[]}]});
  assert.equal(invalid.status,200);
  const result=await invalid.json();
  assert.equal(result.compatible,false);assert.equal(result.regression.passed,1);
  assert.deepEqual(result.regression.failures,[{index:2,reason:'unknown_tool'},{index:3,reason:'unknown_field'},{index:4,reason:'missing_baseline_field'}]);
  assert.doesNotMatch(JSON.stringify(result),/privateProbe|serverIdentity/);
  for(const [version,reason] of [[2,'missing_candidate_field'],[6,'changed_field'],[7,'removed_tool'],[8,'changed_contract']] as const){
    const changed=await (await shadow(version)).json();
    assert.equal(changed.compatible,false);
    assert.deepEqual(changed.regression.failures,[{index:1,reason}]);
  }
  assert.doesNotMatch(received.join(''),/privateProbe|tools\/call/);
  assert.equal(store.pluginUpgrade(id),null);
  assert.equal(store.getPluginRuntime(id).revision,initial.revision);
  assert.equal(store.getPluginRuntime(id).registration.manifest.version,'1.0.0');
});

test('shadow samples: an in-flight probe cannot return a green report after the live generation changes',async t=>{
  const {store,request,entered,resume,shadow,tag}=await shadowFixture(t);
  const initial=store.getPluginRuntime(id),pending=shadow(5);
  try{
    await Promise.race([entered.pending,new Promise((_,reject)=>setTimeout(()=>reject(Error('candidate not reached')),4000).unref())]);
    assert.equal((await shadow(5)).status,429);
    assert.equal((await request('plugins/'+id+'/desired-state',{desiredState:'disabled'},tag,'PUT')).status,200);
  }finally{resume.release();}
  const response=await pending;
  assert.equal(response.status,503);
  assert.equal((await response.json()).regression,undefined);
  assert.ok(store.getPluginRuntime(id).revision>initial.revision);
  assert.equal(store.pluginUpgrade(id),null);
});

test('catalog: global package uploads and deferred imports cannot bypass an active signed upgrade',async t=>{
  const {store,request,release,entered,resume,tag}=await shadowFixture(t);
  const catalog=new ReleaseCatalog(store),incoming=release('2.0.0');
  const pkg=parsePluginReleasePackage(incoming.envelope),deferred=catalog.preflight(pkg);
  const pending=request(path+'/upgrade',{version:'1.5.0',confirmBackwardCompatible:true},tag);
  try{
    await Promise.race([entered.pending,new Promise((_,reject)=>setTimeout(()=>reject(Error('upgrade not reached')),4000).unref())]);
    assert.equal(store.pluginUpgrade(id)?.status,'running');
    const during=await request('plugin-packages',{package:incoming.envelope});
    assert.equal(during.status,409);
    assert.throws(()=>catalog.preflight(pkg),{status:409});
    assert.throws(()=>catalog.save(pkg,true,deferred),{status:412});
    assert.equal((await request(path+'/2.0.0/package')).status,404);
  }finally{resume.release();await pending;}
  assert.equal((await pending).status,200);
  assert.equal((await request('plugin-packages',{package:incoming.envelope})).status,201);
});
