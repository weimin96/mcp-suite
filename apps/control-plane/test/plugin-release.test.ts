import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {generateKeyPairSync,createHash,sign} from 'node:crypto';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {once} from 'node:events';
import {gzipSync} from 'node:zlib';
import {join} from 'node:path';
import {validatePluginManifest} from '@mcp-suite/control-contracts/plugin-manifest';
import {parsePluginReleasePackage,unpackPluginArchive} from '../src/plugin-release-routes.js';
import {pluginTestHeaders} from './plugin-preconditions.js';

const manifest={schemaVersion:1,id:'demo.plugin',version:'1.0.0',capabilities:['mcp'],runtime:{kind:'remote',url:'https://plugin.example/mcp'}};
const canonical=(v:unknown):string=>Array.isArray(v)?`[${v.map(canonical).join(',')}]`:v&&typeof v==='object'?`{${Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonical((v as Record<string,unknown>)[k])).join(',')}}`:JSON.stringify(v);

test('plugin package requires trusted Ed25519 signer and validates complete tar archive',()=>{
  const dir=mkdtempSync(join(tmpdir(),'plugin-release-test-'));
  try{
    mkdirSync(join(dir,'package'));writeFileSync(join(dir,'package','plugin-manifest.json'),JSON.stringify(manifest));writeFileSync(join(dir,'package','payload.txt'),'payload');
    const archive=execFileSync('tar',['--format','ustar','-czf','-','-C',dir,'package']);const pair=generateKeyPairSync('ed25519');const digest=createHash('sha256').update(archive).digest('hex');
    const signature=sign(null,Buffer.from(canonical({manifest,digest})),pair.privateKey).toString('base64');const publicDer=pair.publicKey.export({type:'spki',format:'der'}).toString('base64');
    const pkg={package:archive.toString('base64'),signature,publicKey:pair.publicKey.export({type:'spki',format:'pem'}).toString()};
    const saved=process.env.MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS;
    try{process.env.MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS='[]';assert.throws(()=>parsePluginReleasePackage(pkg),/不在受信任公钥列表中/);
      process.env.MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS=JSON.stringify([publicDer]);assert.equal(parsePluginReleasePackage(pkg).manifest.id,'demo.plugin');
      const files=unpackPluginArchive(archive);assert.equal(files.get('package/payload.txt')?.toString(),'payload');const bad=Buffer.from(archive);bad[bad.length-1]^=1;assert.throws(()=>parsePluginReleasePackage({...pkg,package:bad.toString('base64')}));assert.throws(()=>unpackPluginArchive(gzipSync(Buffer.alloc(512))));
    }finally{if(saved===undefined)delete process.env.MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS;else process.env.MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS=saved;}
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('real HTTP signed installation, immutable versions, stopped upgrade and rollback preserve owner and keys',async()=>{
  const {Store}=await import('../src/db.js');
  const {makeApp,config}=await import('../src/app.js');
  const {PluginRuntimeController}=await import('../src/plugin-runtime.js');
  const dir=mkdtempSync(join(tmpdir(),'plugin-release-api-'));
  const store=new Store(join(dir,'control.sqlite'));await store.init();
  const controller=new PluginRuntimeController(store);
  const admin='fixture-release-admin-token-123456';
  const server=makeApp(store,config({MCP_CONTROL_ADMIN_TOKEN:admin}),controller).listen(0,'127.0.0.1');await once(server,'listening');
  const addr=server.address();assert.ok(addr&&typeof addr==='object');
  const base='http://127.0.0.1:'+addr.port;
  const pair=generateKeyPairSync('ed25519'), saved=process.env.MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS;
  process.env.MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS=JSON.stringify([pair.publicKey.export({type:'spki',format:'der'}).toString('base64')]);
  mkdirSync(join(dir,'package'));
  function envelope(version:string, url='https://plugin.example/mcp'){
    const current={...manifest,version,runtime:{kind:'remote',url}};
    writeFileSync(join(dir,'package','plugin-manifest.json'),JSON.stringify(current));
    const archive=execFileSync('tar',['--format','ustar','-czf','-','-C',dir,'package']);
    const digest=createHash('sha256').update(archive).digest('hex');
    return {package:archive.toString('base64'),signature:sign(null,Buffer.from(canonical({manifest:current,digest})),pair.privateKey).toString('base64'),publicKey:pair.publicKey.export({type:'spki',format:'pem'}).toString()};
  }
  async function request(path:string,method='GET',body?:unknown){
    return fetch(base+'/api/admin/'+path,{method,headers:{authorization:'Bearer '+admin,'content-type':'application/json',...pluginTestHeaders(store,path,method,body)},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(3000)});
  }
  const path='plugins/'+manifest.id;
  try{
    const first=envelope('1.0.0');
    assert.equal((await request('plugin-packages','POST',{package:first})).status,201);
    const owner=store.getPluginRuntime(manifest.id).owner;
    assert.equal((await request('plugin-packages','POST',{package:first})).status,200);
    assert.equal((await request('plugin-packages','POST',{package:envelope('1.0.0','https://other.example/mcp')})).status,409);
    assert.equal((await request('plugin-keys','POST',{name:'release key',grants:[manifest.id]})).status,201);
    const compressed=gzipSync(Buffer.from(JSON.stringify(envelope('1.1.0'))));
    const upload=(bytes:Buffer,credential=admin)=>fetch(base+'/api/admin/plugin-packages/archive',{method:'POST',headers:{authorization:'Bearer '+credential,'content-type':'application/vnd.mcp-suite.plugin+gzip'},body:new Uint8Array(bytes)});
    assert.equal((await upload(compressed,'invalid')).status,401);
    assert.equal((await upload(Buffer.from('invalid gzip'))).status,400);
    assert.equal((await upload(compressed)).status,201);
    assert.equal((await upload(compressed)).status,200);
    store.setPluginDesiredState(manifest.id,'enabled');
    assert.equal((await request(path+'/releases/activate','POST',{version:'1.1.0'})).status,409);
    store.setPluginDesiredState(manifest.id,'disabled');
    const upgrade=await request(path+'/releases/activate','POST',{version:'1.1.0'});
    assert.equal(upgrade.status,200,await upgrade.text());
    assert.equal(store.getPlugin(manifest.id).manifest.version,'1.1.0');
    assert.equal(store.getPluginRuntime(manifest.id).owner,owner);
    assert.equal((await request(path+'/releases/rollback','POST')).status,200);
    assert.equal(store.getPlugin(manifest.id).manifest.version,'1.0.0');
    assert.equal(store.getPluginRuntime(manifest.id).owner,owner);
    const keys=await (await request('plugin-keys')).json();assert.equal(keys.length,1);
    await store.freezeAndExport();
    assert.equal((await request(path+'/releases/activate','POST',{version:'1.1.0'})).status,409);
    assert.equal(store.getPlugin(manifest.id).manifest.version,'1.0.0');
  }finally{
    if(saved===undefined)delete process.env.MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS;else process.env.MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS=saved;
    await controller.close();server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));await store.close();rmSync(dir,{recursive:true,force:true});
  }
});

test('private registry catalog installs a trusted package and rejects mismatches and redirects',async()=>{
  const {Store}=await import('../src/db.js');
  const {makeApp,config}=await import('../src/app.js');
  const {PluginRuntimeController}=await import('../src/plugin-runtime.js');
  const {createServer}=await import('node:http');
  const dir=mkdtempSync(join(tmpdir(),'plugin-registry-api-'));
  const store=new Store(join(dir,'control.sqlite'));await store.init();
  const controller=new PluginRuntimeController(store);
  const admin='registry-test-admin-fixture-1234567890';
  const pair=generateKeyPairSync('ed25519');
  mkdirSync(join(dir,'package'));writeFileSync(join(dir,'package','plugin-manifest.json'),JSON.stringify(manifest));
  const archive=execFileSync('tar',['--format','ustar','-czf','-','-C',dir,'package']);
  const digest=createHash('sha256').update(archive).digest('hex');
  const envelope={package:archive.toString('base64'),signature:sign(null,Buffer.from(canonical({manifest,digest})),pair.privateKey).toString('base64'),publicKey:pair.publicKey.export({type:'spki',format:'pem'}).toString()};
  const entry={id:manifest.id,version:manifest.version,capabilities:manifest.capabilities,digest};
  let redirects=false,wrongCatalog=false;
  const registry=createServer((req,res)=>{
    res.setHeader('Content-Type','application/json');
    if(req.url==='/index.json'){res.end(JSON.stringify({schemaVersion:1,entries:wrongCatalog?[entry,entry]:[entry]}));return;}
    if(redirects){res.writeHead(302,{location:'http://127.0.0.1:9/redirected'});res.end();return;}
    if(req.url==='/'+manifest.id+'/'+manifest.version){res.end(JSON.stringify(envelope));return;}
    res.writeHead(404);res.end();
  }).listen(0,'127.0.0.1');await once(registry,'listening');
  const regAddr=registry.address();assert.ok(regAddr&&typeof regAddr==='object');
  const env=['MCP_CONTROL_PLUGIN_REGISTRY_URL','MCP_CONTROL_PLUGIN_REGISTRY_TOKEN','MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS'] as const;
  const saved=env.map(key=>process.env[key]);
  process.env.MCP_CONTROL_PLUGIN_REGISTRY_URL='http://127.0.0.1:'+regAddr.port;
  delete process.env.MCP_CONTROL_PLUGIN_REGISTRY_TOKEN;
  process.env.MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS=JSON.stringify([pair.publicKey.export({type:'spki',format:'der'}).toString('base64')]);
  const server=makeApp(store,config({MCP_CONTROL_ADMIN_TOKEN:admin}),controller).listen(0,'127.0.0.1');await once(server,'listening');
  const addr=server.address();assert.ok(addr&&typeof addr==='object');
  const base='http://127.0.0.1:'+addr.port+'/api/admin/plugin-catalog';
  const req=(path='',method='GET',body?:unknown)=>fetch(base+path,{method,headers:{authorization:'Bearer '+admin,'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
  try{
    const initial=await req();assert.equal(initial.status,200);assert.equal((await initial.json()).entries[0].installedVersion,null);
    assert.equal((await req('/install','POST',{...entry,digest:'0'.repeat(64)})).status,409);
    assert.equal(store.listPlugins().length,0);
    redirects=true;assert.equal((await req('/install','POST',entry)).status,503);redirects=false;
    const installed=await req('/install','POST',entry);assert.equal(installed.status,201);
    assert.equal(store.getPlugin(manifest.id).manifest.version,manifest.version);
    assert.equal((await req('/install','POST',entry)).status,200);
    assert.equal((await (await req()).json()).entries[0].installedVersion,manifest.version);
    wrongCatalog=true;assert.equal((await req()).status,502);
    process.env.MCP_CONTROL_PLUGIN_REGISTRY_TOKEN='fixture-only';
    assert.equal((await req()).status,503,'reject plaintext token');
  }finally{
    env.forEach((key,i)=>saved[i]===undefined?delete process.env[key]:process.env[key]=saved[i]);
    await controller.close();
    server.closeAllConnections();registry.closeAllConnections();
    await Promise.all([new Promise<void>(r=>server.close(()=>r())),new Promise<void>(r=>registry.close(()=>r()))]);
    await store.close();rmSync(dir,{recursive:true,force:true});
  }
});

test('automatic upgrade gates traffic, rejects concurrent mutations, and rolls back an unhealthy signed target',async()=>{
  const {Store}=await import('../src/db.js');
  const {makeApp,config}=await import('../src/app.js');
  const {PluginRuntimeController}=await import('../src/plugin-runtime.js');
  const {createServer}=await import('node:http');
  const {setTimeout:sleep}=await import('node:timers/promises');
  const dir=mkdtempSync(join(tmpdir(),'plugin-auto-upgrade-'));
  const store=new Store(join(dir,'control.sqlite'));await store.init();
  const controller=new PluginRuntimeController(store,{pollMs:50,retryDelaysMs:[20,40],healthTimeoutMs:1000,masterKey:Buffer.alloc(32,77)});
  const admin='fixture-auto-upgrade-admin-123456';
  let permitBadHealth:()=>void=()=>{},enteredBadHealth:()=>void=()=>{};
  const badGate=new Promise<void>(resolve=>permitBadHealth=resolve);
  const entered=new Promise<void>(resolve=>enteredBadHealth=resolve);
  const upstream=createServer(async(req,res)=>{
    if(req.url==='/bad'){enteredBadHealth();await badGate;res.writeHead(503);res.end('not ready');return;}
    if(req.method==='POST'){
      let text='';for await(const chunk of req)text+=chunk;
      const rpc=JSON.parse(text);
      if(rpc.method==='notifications/initialized'){res.writeHead(202).end();return;}
      const result=rpc.method==='initialize'?{protocolVersion:'2025-11-25',capabilities:{tools:{}},
        serverInfo:{name:'release-fixture',version:'1'}}:{tools:[{name:'echo',inputSchema:{type:'object'}}]};
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({jsonrpc:'2.0',id:rpc.id,result}));return;
    }
    res.end('ready');
  }).listen(0,'127.0.0.1');await once(upstream,'listening');
  const ua=upstream.address();assert.ok(ua&&typeof ua==='object');
  const server=makeApp(store,config({MCP_CONTROL_ADMIN_TOKEN:admin}),controller).listen(0,'127.0.0.1');await once(server,'listening');
  const sa=server.address();assert.ok(sa&&typeof sa==='object');
  const origin='http://127.0.0.1:'+ua.port,base='http://127.0.0.1:'+sa.port+'/api/admin/';
  const pair=generateKeyPairSync('ed25519'),saved=process.env.MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS;
  process.env.MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS=JSON.stringify([pair.publicKey.export({type:'spki',format:'der'}).toString('base64')]);
  mkdirSync(join(dir,'package'));
  function envelope(version:string,path:string){
    const keys=version==='1.0.0'?['OLD_CONFIG','OLD_SECRET']:version==='1.1.0'||version==='1.3.0'?['NEW_CONFIG','NEW_SECRET']:['BAD_CONFIG','BAD_SECRET'];
    const current={...manifest,version,dataSchema:version==='1.3.0'?{writeVersion:2,readVersions:[1,2]}:{writeVersion:1,readVersions:[1]},runtime:{kind:'remote',url:origin+path,healthUrl:origin+path},config:[{key:keys[0],type:'string',required:true},{key:keys[1],type:'secret',required:true}],
      ...(version==='1.0.0'||version==='1.3.0'?{}:{configMigration:{fromVersion:version==='1.1.0'?'1.0.0':'1.1.0',rename:version==='1.1.0'?{OLD_CONFIG:'NEW_CONFIG',OLD_SECRET:'NEW_SECRET'}:{NEW_CONFIG:'BAD_CONFIG',NEW_SECRET:'BAD_SECRET'}}})};
    writeFileSync(join(dir,'package','plugin-manifest.json'),JSON.stringify(current));
    const archive=execFileSync('tar',['--format','ustar','-czf','-','-C',dir,'package']);
    const digest=createHash('sha256').update(archive).digest('hex');
    return {package:archive.toString('base64'),signature:sign(null,Buffer.from(canonical({manifest:current,digest})),pair.privateKey).toString('base64'),publicKey:pair.publicKey.export({type:'spki',format:'pem'}).toString()};
  }
  const request=(path:string,method='GET',body?:unknown)=>fetch(base+path,{method,headers:{authorization:'Bearer '+admin,'content-type':'application/json',...pluginTestHeaders(store,path,method,body)},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(8000)});
  const path='plugins/'+manifest.id;
  try{
    for(const [version,endpoint] of [['1.0.0','/old'],['1.1.0','/new'],['1.2.0','/bad'],['1.3.0','/incompatible']]){
      assert.equal((await request('plugin-packages','POST',{package:envelope(version,endpoint)})).status,201);
    }
    assert.equal((await request(path+'/config','PUT',{values:{OLD_CONFIG:'configuration-proof',OLD_SECRET:'secret-proof'}})).status,200);
    const oldCipher=store.pluginAccessRead(db=>db.prepare("SELECT value FROM mcp_plugin_config WHERE key='OLD_SECRET'").get()?.value);
    controller.start();
    controller.setDesiredState(manifest.id,'enabled');
    await controller.waitForState(manifest.id,'ready',3000);
    const owner=store.getPluginRuntime(manifest.id).owner;
    assert.equal((await request(path+'/releases/upgrade','POST',{version:'1.1.0'})).status,400);
    const upgraded=await request(path+'/releases/upgrade','POST',{version:'1.1.0',confirmBackwardCompatible:true});
    assert.equal(upgraded.status,200,await upgraded.clone().text());
    assert.equal((await upgraded.json()).status,'succeeded');
    assert.partialDeepStrictEqual(controller.config.get(manifest.id),{values:{NEW_CONFIG:'configuration-proof'},secrets:['NEW_SECRET']});
    const newCipher=store.pluginAccessRead(db=>db.prepare("SELECT value FROM mcp_plugin_config WHERE key='NEW_SECRET'").get()?.value);
    assert.notEqual(oldCipher,newCipher);assert.doesNotMatch(String(newCipher),/secret-proof/);
    assert.equal((await controller.resolve(manifest.id)).mcpUrl,origin+'/new');
    const plan=await (await request(path+'/releases/1.3.0/data-plan')).json();
    assert.partialDeepStrictEqual(plan,{status:'migration_required',from:1,to:2,requiresCheckpoint:true,currentVersion:'1.1.0',targetVersion:'1.3.0',automaticAllowed:false});
    const before=store.getPluginRuntime(manifest.id);
    assert.equal((await request(path+'/releases/upgrade','POST',{version:'1.3.0',confirmBackwardCompatible:true})).status,409);
    assert.equal(store.getPluginRuntime(manifest.id).revision,before.revision);
    assert.equal(controller.get(manifest.id).observedState,'ready');
    const failing=request(path+'/releases/upgrade','POST',{version:'1.2.0',confirmBackwardCompatible:true});
    await Promise.race([entered,sleep(4000).then(()=>{throw Error('upgrade did not probe target');})]);
    assert.equal((await (await request(path+'/releases/upgrade')).json()).status,'running');
    assert.equal((await request(path+'/desired-state','PUT',{desiredState:'disabled'})).status,409);
    assert.equal((await request(path+'/releases/activate','POST',{version:'1.0.0'})).status,409);
    await assert.rejects(store.freezeAndExport(),{status:409});
    await assert.rejects(controller.resolve(manifest.id),{status:503});
    permitBadHealth();
    const rolled=await failing;
    assert.equal(rolled.status,503);
    assert.equal((await rolled.json()).status,'rolled_back');
    assert.partialDeepStrictEqual(controller.config.get(manifest.id),{values:{NEW_CONFIG:'configuration-proof'},secrets:['NEW_SECRET']});
    assert.ok(store.pluginAccessRead(db=>!db.prepare("SELECT 1 FROM mcp_plugin_config WHERE key LIKE 'BAD_%'").get()));
    assert.equal(store.getPluginRuntime(manifest.id).owner,owner);
    assert.equal((await controller.resolve(manifest.id)).mcpUrl,origin+'/new');
    // Persist a deliberately interrupted operation and simulate process restart.
    await controller.close();
    store.pluginAccessWrite(db=>db.prepare("UPDATE mcp_plugin_upgrades SET status='running',phase='starting' WHERE plugin_id=?").run(manifest.id));
    controller.start();
    assert.equal(store.pluginUpgrade(manifest.id)?.status,'interrupted');
    assert.equal(store.getPlugin(manifest.id).desiredState,'disabled');
    await assert.rejects(controller.resolve(manifest.id),{status:503});
  }finally{
    permitBadHealth();
    if(saved===undefined)delete process.env.MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS;else process.env.MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS=saved;
    await controller.close();server.closeAllConnections();upstream.closeAllConnections();
    await Promise.all([new Promise<void>(r=>server.close(()=>r())),new Promise<void>(r=>upstream.close(()=>r()))]);
    await store.close();rmSync(dir,{recursive:true,force:true});
  }
});

test('production admission and persisted signed proof reject unsigned, stale and tampered releases',async()=>{
  const {Store}=await import('../src/db.js');
  const {PluginTrustPolicy}=await import('../src/plugin-trust.js');
  const {PluginRuntimeController}=await import('../src/plugin-runtime.js');
  const {makeApp,config}=await import('../src/app.js');
  const dir=mkdtempSync(join(tmpdir(),'plugin-strict-proof-'));
  const store=new Store(join(dir,'control.sqlite'));await store.init();
  const pair=generateKeyPairSync('ed25519'),publicDer=pair.publicKey.export({type:'spki',format:'der'}).toString('base64');
  const saved=process.env.MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS;
  process.env.MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS=JSON.stringify([publicDer]);
  const trust=new PluginTrustPolicy(store,{MCP_CONTROL_PLUGIN_REQUIRE_SIGNED:'1'});
  const controller=new PluginRuntimeController(store,{trustPolicy:trust});
  const admin='strict-release-test-token-1234567890';
  const server=makeApp(store,config({MCP_CONTROL_ADMIN_TOKEN:admin}),controller).listen(0,'127.0.0.1');await once(server,'listening');
  const addr=server.address();assert.ok(addr&&typeof addr==='object');
  const req=(route:string,method:string,body:unknown)=>fetch('http://127.0.0.1:'+addr.port+'/api/admin/'+route,{method,headers:{authorization:'Bearer '+admin,'content-type':'application/json',...pluginTestHeaders(store,route,method,body)},body:JSON.stringify(body)});
  const id=manifest.id;
  try{
    assert.equal((await req('plugins','POST',manifest)).status,403);
    // Legacy unsigned entries can remain registered, but not enabled.
    store.registerPlugin(validatePluginManifest(manifest));
    assert.equal((await req('plugins/'+id+'/desired-state','PUT',{desiredState:'enabled'})).status,403);
    mkdirSync(join(dir,'package'));writeFileSync(join(dir,'package','plugin-manifest.json'),JSON.stringify(manifest));
    const archive=execFileSync('tar',['--format','ustar','-czf','-','-C',dir,'package']);
    const digest=createHash('sha256').update(archive).digest('hex');
    const envelope={package:archive.toString('base64'),signature:sign(null,Buffer.from(canonical({manifest,digest})),pair.privateKey).toString('base64'),publicKey:pair.publicKey.export({type:'spki',format:'pem'}).toString()};
    assert.equal((await req('plugin-packages','POST',{package:envelope})).status,201);
    assert.doesNotThrow(()=>trust.assertRunnable(id));
    store.pluginAccessWrite(db=>db.prepare('UPDATE mcp_plugin_releases SET signature=NULL,public_key=NULL WHERE plugin_id=?').run(id));
    assert.throws(()=>trust.assertRunnable(id),/缺少可信签名证明/);
    assert.equal((await req('plugin-packages','POST',{package:envelope})).status,200);
    assert.doesNotThrow(()=>trust.assertRunnable(id));
    store.pluginAccessWrite(db=>db.prepare('UPDATE mcp_plugin_releases SET signature=? WHERE plugin_id=?').run(Buffer.alloc(64).toString('base64'),id));
    assert.throws(()=>trust.assertRunnable(id),/签名校验失败/);
    assert.equal((await req('plugin-packages','POST',{package:envelope})).status,200);
    assert.doesNotThrow(()=>trust.assertRunnable(id));
    process.env.MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS='[]';
    assert.throws(()=>trust.assertRunnable(id),/不再受信任/);
  }finally{
    if(saved===undefined)delete process.env.MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS;else process.env.MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS=saved;
    await controller.close();server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));await store.close();rmSync(dir,{recursive:true,force:true});
  }
});
