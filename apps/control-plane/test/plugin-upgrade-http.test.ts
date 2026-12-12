import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer,type Server} from 'node:http';
import {execFileSync} from 'node:child_process';
import {createHash,generateKeyPairSync,sign,randomUUID} from 'node:crypto';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {validatePluginManifest} from '@mcp-suite/control-contracts/plugin-manifest';
import {verifyPluginScope,type ScopedPluginIdentity} from '@mcp-suite/control-contracts/plugin-identity';
import {verifyPluginReadiness} from '../src/plugin-upgrade-readiness.js';
import {config,makeApp} from '../src/app.js';
import {Store} from '../src/db.js';
import {PluginRuntimeController} from '../src/plugin-runtime.js';
import {pluginManagementTag} from '../src/plugin-preconditions.js';
import {canonical} from '../src/plugin-trust.js';

async function listen(server:Server){
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const addr=server.address();assert.ok(addr&&typeof addr==='object');
  return 'http://127.0.0.1:'+addr.port;
}
async function close(server:Server){server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}

test('signed releases: HTTP health never substitutes for MCP; real gateway serves the old generation after rollback',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mcp-proof-'));
  const store=new Store(join(dir,'control.sqlite'));await store.init();
  const controller=new PluginRuntimeController(store,{pollMs:200,healthTimeoutMs:1000,readinessTimeoutMs:5000,retryDelaysMs:[]});
  const key=generateKeyPairSync('ed25519'),admin=randomUUID(),id='release.fixture';
  const previous=process.env.MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS;
  process.env.MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS=JSON.stringify([key.publicKey.export({type:'spki',format:'der'}).toString('base64')]);
  mkdirSync(join(dir,'package'));
  const methods:string[]=[],seenSessions=new Set<string>();
  function gate(){
    let resolve!:()=>void;
    const promise=new Promise<void>(done=>{resolve=done;});
    return {promise,resolve};
  }
  const entered=gate(),resume=gate();
  let breakFallback=false,healthChecks=0,closedSessions=0;
  const upstream=createServer(async(req,res)=>{
    if(req.url==='/health'){healthChecks++;res.writeHead(200).end('ok');return;}
    if(req.url==='/app'){res.writeHead(200,{'content-type':'text/html'}).end('<main>Viewer</main>');return;}
    if(req.url==='/check'){methods.push('selfTest');res.writeHead(204).end();return;}
    if(req.method==='DELETE'){
      if(seenSessions.delete(String(req.headers['mcp-session-id'])))closedSessions++;
      res.writeHead(204).end();return;
    }
    if(req.method!=='POST'){res.writeHead(405).end();return;}
    let raw='';for await(const chunk of req)raw+=chunk;
    const {method,id:rpcId,params}=JSON.parse(raw),url=req.url;
    methods.push(method);
    const json=(result:unknown)=>JSON.stringify({jsonrpc:'2.0',id:rpcId,result});
    const respond=(result:unknown)=>res.writeHead(200,{'content-type':'application/json'}).end(json(result));
    if(method==='initialize'){
      if(url==='/bad'){entered.resolve();await resume.promise;res.writeHead(503).end('sensitive-not-for-history');return;}
      if(url==='/v2'&&breakFallback){res.writeHead(503).end();return;}
      const session=randomUUID();seenSessions.add(session);res.setHeader('mcp-session-id',session);
      respond({protocolVersion:'2025-11-25',capabilities:{tools:{},resources:{}},serverInfo:{name:'fixture',version:url}});return;
    }
    if(!seenSessions.has(String(req.headers['mcp-session-id']))){res.writeHead(404).end();return;}
    if(method==='notifications/initialized'){res.writeHead(202).end();return;}
    if(method==='tools/list'){
      const properties={text:{type:'string'},...(url!=='/v1'&&{limit:{type:'integer'}})};
      const required=url==='/breaking'?['text','limit']:['text'];
      const tools=[{name:'echo',inputSchema:{type:'object',properties,required},_meta:{ui:{resourceUri:'ui://fixture/editor'}}}];
      const payload={tools,...(url==='/cycle'&&{nextCursor:'repeat'})};
      res.writeHead(200,{'content-type':'text/event-stream'}).end('event: message\ndata: '+json(payload)+'\n\n');return;
    }
    if(method==='resources/list'){respond({resources:[{uri:'file:///never-read',name:'business data'}]});return;}
    if(method==='resources/read'&&params.uri==='ui://fixture/editor'){
      respond({contents:[{uri:params.uri,mimeType:'text/html;profile=mcp-app',text:'<main>Editor</main>'}]});return;
    }
    res.writeHead(400).end();
  });
  const origin=await listen(upstream);
  const server=createServer(makeApp(store,config({MCP_CONTROL_ADMIN_TOKEN:admin}),controller));
  const control=await listen(server);
  t.after(async()=>{
    resume.resolve();await controller.close();await Promise.all([close(server),close(upstream)]);await store.close();
    if(previous===undefined)delete process.env.MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS;else process.env.MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS=previous;
    rmSync(dir,{recursive:true,force:true});
  });
  function signed(version:string,path:string){
    const manifest=validatePluginManifest({schemaVersion:1,id,version,capabilities:['mcp','app'],
      runtime:{kind:'remote',url:origin+path,healthUrl:origin+'/health',appUrl:origin+'/app'},
      dataSchema:{writeVersion:1,readVersions:[1]},
      readiness:{requiredTools:['echo'],uiResources:['ui://fixture/editor'],selfTest:{method:'GET',path:'/check',readOnly:true}},
      ...(path==='/permissions'&&{permissions:{calls:['other.fixture']}})});
    writeFileSync(join(dir,'package','plugin-manifest.json'),JSON.stringify(manifest));
    const archive=execFileSync('tar',['--format','ustar','-czf','-','-C',dir,'package']);
    const digest=createHash('sha256').update(archive).digest('hex');
    return {package:archive.toString('base64'),signature:sign(null,Buffer.from(canonical({manifest,digest})),key.privateKey).toString('base64'),
      publicKey:key.publicKey.export({type:'spki',format:'pem'}).toString()};
  }
  const request=(path:string,body?:unknown,tag?:string)=>fetch(control+'/api/admin/'+path,{
    method:body===undefined?'GET':'POST',headers:{authorization:'Bearer '+admin,'content-type':'application/json',...(tag&&{'if-match':tag})},
    body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(10_000),
  });
  const base='plugins/'+id+'/releases/';
  const currentTag=async()=>pluginManagementTag(await (await request('plugins/'+id)).json());
  const upgrade=async(version:string,tag?:string)=>request(base+'upgrade',{version,confirmBackwardCompatible:true},tag??await currentTag());
  const packages=['/v1','/v2','/bad','/permissions','/breaking','/cycle'].map((endpoint,i)=>signed('1.'+i+'.0',endpoint));
  for(const pkg of packages){
    const upload=await request('plugin-packages',{package:pkg});
    assert.equal(upload.status,201,await upload.text());
  }
  controller.start();controller.setDesiredState(id,'enabled');await controller.waitForState(id,'ready',5000);
  const grant=await (await request('plugin-keys',{name:'fixture',grants:[id]})).json();
  const initialize=()=>fetch(control+'/mcp/'+id,{method:'POST',headers:{authorization:'Bearer '+grant.key,
    'content-type':'application/json',accept:'application/json, text/event-stream'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'proof',version:'1'}}})});
  const firstTag=await currentTag(),initial=store.getPluginRuntime(id);
  assert.equal((await (await initialize()).json()).result.serverInfo.version,'/v1');
  // Pre-v13 imports may have a trusted key fingerprint but no actual proof.
  // A signed upgrade cannot treat that fingerprint as a verified package.
  store.pluginAccessWrite(db=>db.prepare('UPDATE mcp_plugin_releases SET signature=NULL, public_key=NULL WHERE plugin_id=? AND version=?').run(id,'1.1.0'));
  assert.equal((await request(base+'1.1.0/upgrade-plan')).status,403);
  assert.equal((await upgrade('1.1.0')).status,403);
  assert.equal((await request(base+'1.1.0/shadow',{},firstTag)).status,403);
  assert.equal(store.pluginUpgrade(id),null);
  assert.equal((await request('plugin-packages',{package:packages[1]})).status,200);
  const denied=await (await request(base+'1.3.0/upgrade-plan')).json();
  assert.deepEqual(denied,await (await request(base+'1.3.0/data-plan')).json());
  assert.equal(denied.status,'compatible');assert.equal(denied.automaticAllowed,false);assert.equal(denied.requiresReauthorization,true);
  assert.equal(denied.blockers[0].code,'permissions');
  assert.equal((await upgrade('1.3.0')).status,409);
  assert.equal((await request(base+'upgrade',{version:'1.1.0',confirmBackwardCompatible:true})).status,428);
  const shadow=await request(base+'1.1.0/shadow',{},firstTag);
  assert.equal(shadow.status,200,await shadow.clone().text());
  const preview=await shadow.json();
  assert.deepEqual(preview.proof.toolDiff,{added:[],removed:[],changed:['echo'],incompatible:[]});
  assert.equal(preview.compatible,true);
  assert.equal(preview.proof.candidate.uiResources,1);
  assert.ok(preview.proof.candidate.checks.includes('app'));
  assert.ok(preview.proof.candidate.checks.includes('selfTest'));
  assert.ok((await request(base+'1.5.0/shadow',{},firstTag)).status===503);
  assert.equal(store.getPluginRuntime(id).revision,initial.revision);
  assert.equal(store.pluginUpgrade(id),null);
  const ok=await upgrade('1.1.0',firstTag);
  assert.equal(ok.status,200,await ok.clone().text());const success=await ok.json();
  assert.equal(success.status,'succeeded');
  assert.equal(success.proof.candidate.runtimeRevision,store.getPluginRuntime(id).revision);
  assert.equal(success.proof.candidate.version,'1.1.0');
  assert.equal((await upgrade('1.2.0',firstTag)).status,412);
  assert.equal((await request(base+'rollback',{},firstTag)).status,412);
  const prior=store.getPluginRuntime(id),pending=upgrade('1.2.0');
  await Promise.race([entered.promise,new Promise((_,reject)=>setTimeout(()=>reject(Error('missing initialize')),4000).unref())]);
  const progress=await (await request(base+'overview')).json();
  assert.equal(progress.operation.phase,'verifying');assert.equal(progress.operation.status,'running');
  assert.equal(progress.releases.length,6);assert.equal(progress.owner,initial.owner);assert.ok(healthChecks>=4);
  assert.equal((await request('plugins/'+id)).status,200);
  await assert.rejects(controller.resolve(id),{status:503});
  assert.notEqual((await initialize()).status,200);
  resume.resolve();
  const response=await pending,rolled=await response.json();
  assert.equal(response.status,503);assert.equal(rolled.status,'rolled_back');
  assert.match(rolled.error,/initialize HTTP 503/);assert.doesNotMatch(JSON.stringify(rolled),/sensitive-not-for-history/);
  assert.ok(rolled.proof.rollback.checks.includes('resources/read'));
  assert.equal(rolled.proof.rollback.runtimeRevision,store.getPluginRuntime(id).revision);
  assert.equal(rolled.proof.rollback.version,'1.1.0');
  assert.equal(store.getPluginRuntime(id).owner,initial.owner);
  assert.ok(store.getPluginRuntime(id).revision>prior.revision);
  assert.equal((await (await initialize()).json()).result.serverInfo.version,'/v2','a new, real gateway session can reach the restored version');
  const changed=await (await upgrade('1.4.0')).json();
  assert.equal(changed.status,'rolled_back');assert.deepEqual(changed.proof.toolDiff.incompatible,['echo']);
  assert.equal((await (await initialize()).json()).result.serverInfo.version,'/v2');
  breakFallback=true;
  const failed=await (await upgrade('1.2.0')).json();
  assert.equal(failed.status,'failed');assert.match(failed.error,/回滚失败/);
  assert.equal(store.getPlugin(id).desiredState,'disabled');await assert.rejects(controller.resolve(id),{status:503});
  assert.equal(methods.includes('tools/call'),false);
  assert.ok(closedSessions>=5);
  const events=store.pluginRuntimeHistory(id,Number.MAX_SAFE_INTEGER,200).events.map(row=>row.event);
  assert.ok(events.includes('upgrade_verifying'));assert.ok(events.includes('upgrade_verifying_rollback'));
});

test('scoped-v2 readiness uses a disposable signed MCP identity and a separate Viewer request for the same runtime',async t=>{
  const id='scope.fixture',scope={owner:'b'.repeat(32),revision:12,appOrigin:'https://viewer.example.test'};
  const secret='a'.repeat(64),claims:ScopedPluginIdentity[]=[],methods:string[]=[];
  const manifest=validatePluginManifest({schemaVersion:1,id,version:'1.1.0',capabilities:['mcp','app'],
    runtime:{kind:'container',image:'example/plugin:1',port:7788,identity:'scoped-v2'},
    config:[{key:'MCP_UPSTREAM_TOKEN',type:'secret',required:true}],readiness:{requiredTools:['echo']}});
  let badMime=false;
  const server=createServer(async(req,res)=>{
    const app=req.url==='/app';
    const token=app?req.headers['x-mcp-suite-viewer-scope']:req.headers.authorization?.slice(7);
    const identity=verifyPluginScope(secret,token,app?'viewer-request':'request',id);
    if(!identity||app&&req.headers.authorization){res.writeHead(401).end();return;}
    claims.push(identity);
    if(app){res.writeHead(200,{'content-type':badMime?'text/plain':'text/html'}).end('<main>app</main>');return;}
    let raw='';for await(const chunk of req)raw+=chunk;
    const {method,id:rpcId}=JSON.parse(raw);
    methods.push(method);
    if(method==='notifications/initialized'){res.writeHead(202).end();return;}
    const result=method==='initialize'?{protocolVersion:'2025-11-25',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1.1'}}:
      method==='tools/list'?{tools:[{name:'echo',inputSchema:{type:'object'}}]}:null;
    res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({jsonrpc:'2.0',id:rpcId,result}));
  });
  const origin=await listen(server);t.after(()=>close(server));
  const target={mcpUrl:origin+'/mcp',appUrl:origin+'/app',upstreamToken:secret};
  const verify=()=>verifyPluginReadiness(manifest,target,scope,AbortSignal.timeout(3000),()=>{});
  const {summary}=await verify();
  assert.deepEqual(methods,['initialize','notifications/initialized','tools/list']);
  assert.ok(summary.checks.includes('scoped-v2'));
  assert.equal(claims.length,4);
  assert.equal(new Set(claims.map(c=>c.nonce)).size,4);
  const instance=createHash('sha256').update(JSON.stringify([scope.owner,scope.revision])).digest('hex');
  for(const claim of claims){
    assert.equal(claim.instance,instance);
    assert.equal(claim.appOrigin,scope.appOrigin);
    assert.equal(claim.keyId,claims[0].keyId);
    assert.equal(claim.sessionId,claims[0].sessionId);
    assert.equal(claim.spaceId,claims[0].spaceId);
  }
  assert.equal(JSON.stringify(summary).includes(secret),false);
  assert.equal(JSON.stringify(summary).includes(claims[0].spaceId),false);
  badMime=true;await assert.rejects(verify(),/Web 应用入口/);
  assert.notEqual(claims[4].keyId,claims[0].keyId);
  assert.notEqual(claims[4].spaceId,claims[0].spaceId);
  await assert.rejects(verifyPluginReadiness(manifest,target,{...scope,appOrigin:undefined},AbortSignal.timeout(2000),()=>{}),{status:503});
});
