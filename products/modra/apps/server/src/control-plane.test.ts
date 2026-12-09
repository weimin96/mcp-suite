import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {existsSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {ApiKeyRepository} from './api-keys.js';
import {ControlPlane} from './control-plane.js';

const token=()=>randomBytes(32).toString('base64url');
const rootFor=(t:TestContext)=>{
  const root=mkdtempSync(join(tmpdir(),'modra-control-test-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));return root;
};

test('runtime summary never treats missing or invalid health as zero viewers',async t=>{
  const keys=new ApiKeyRepository(join(rootFor(t),'keys.json'));
  const admin=token(),cesium=token(),openlayers=token();
  const env={MODRA_ADMIN_TOKEN:admin,MCP_CONTROL_CESIUM_TOKEN:cesium};
  assert.throws(()=>new ControlPlane({...env,MCP_CONTROL_OPENLAYERS_TOKEN:cesium},keys),/独立/);
  assert.throws(()=>new ControlPlane({...env,MODRA_API_TOKEN:admin},keys),/独立/);
  assert.throws(()=>new ControlPlane({...env,MCP_CONTROL_CESIUM_TOKEN:admin},keys),/独立/);
  assert.throws(()=>new ControlPlane({...env,MODRA_ADMIN_TOKEN:undefined},keys),/独立/);
  let reply:Record<string,unknown>={product:'cesium',viewerConnected:2,viewerReady:1};
  const server=createServer((req,res)=>{
    if(req.headers.authorization!=='Bearer '+cesium||req.url!=='/nested/api/control/v1/status'){
      res.writeHead(403);res.end();return;
    }
    res.setHeader('content-type','application/json');res.end(JSON.stringify(reply));
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));});
  const address=server.address();assert.ok(address&&typeof address==='object');
  const endpoint='http://127.0.0.1:'+address.port+'/nested';
  const unconfigured=new ControlPlane({},keys);
  assert.equal(unconfigured.authorize('cesium',undefined,'invalid').status,503);
  const unconfiguredRows=await unconfigured.summaries(null);
  assert.equal(unconfiguredRows[1].state,'unconfigured');
  assert.equal(unconfiguredRows[1].viewerConnected,null);
  const control=new ControlPlane({...env,MCP_CONTROL_CESIUM_URL:endpoint,
    MCP_CONTROL_OPENLAYERS_URL:endpoint,MCP_CONTROL_OPENLAYERS_TOKEN:openlayers},keys);
  const [local,c,o]=await control.summaries(null);
  assert.equal(local.viewerReady,null);
  assert.deepEqual([c.state,c.viewerConnected,c.viewerReady],['reachable',2,1]);
  assert.deepEqual([o.state,o.viewerConnected],['unavailable',null]);
  for(reply of [{product:'cesium',viewerConnected:1,viewerReady:2},{product:'openlayers',viewerConnected:0,viewerReady:0},
    {product:'cesium',viewerConnected:1,viewerReady:1,padding:'x'.repeat(4096)}]){
    const [,bad]=await control.summaries(null);
    assert.deepEqual([bad.state,bad.viewerConnected,bad.viewerReady],['unavailable',null,null]);
  }
  reply={product:'cesium',viewerConnected:0,viewerReady:0};
  assert.equal((await control.summaries(null))[1].viewerReady,0);
});

async function api(t:TestContext,environment:Record<string,string>){
  const root=rootFor(t);
  // Deliberately whitelist the environment: never inherit real credentials, production URLs or storage.
  const child=spawn(process.execPath,['--import','tsx','src/index.ts'],{
    cwd:fileURLToPath(new URL('../',import.meta.url)),
    env:{PATH:process.env.PATH,HOST:'127.0.0.1',PORT:'0',MODRA_WORKERS:'1',
      MODRA_KERNEL_BIN:process.env.MODRA_KERNEL_BIN,MODRA_PROJECT_ROOT:join(root,'projects'),
      MODRA_API_KEYS_FILE:join(root,'keys.json'),...environment},
    stdio:['ignore','pipe','pipe']});
  const exited=once(child,'exit');
  t.after(async()=>{if(child.exitCode===null&&child.signalCode===null){child.kill();await exited;}});
  child.stderr.resume();
  const lines=createInterface({input:child.stdout});
  let base='';
  for await(const line of lines){
    const match=/listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(line);
    if(match){base=match[1];break;}
  }
  assert.ok(base,'test service did not start');
  return (path:string,method='GET',credential?:string,body?:unknown,extra:Record<string,string>={})=>
    fetch(base+path,{method,redirect:'manual',headers:{...(body!==undefined?{'content-type':'application/json'}:{}),
      ...(credential?{authorization:'Bearer '+credential}:{}),...extra},
      body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(8000)});
}

test('real HTTP: scoped credentials, stable space, cookie revocation and independent administration', {timeout:30000},async t=>{
  const admin=token(),legacy=token(),cesium=token(),openlayers=token();
  const req=await api(t,{MODRA_ADMIN_TOKEN:admin,MODRA_API_TOKEN:legacy,
    MCP_CONTROL_CESIUM_TOKEN:cesium,MCP_CONTROL_OPENLAYERS_TOKEN:openlayers});
  const keyPath='/api/admin/keys';
  assert.equal((await req(keyPath,'GET',legacy)).status,401);
  assert.equal((await req(keyPath,'GET',cesium)).status,401);
  assert.equal((await req(keyPath,'POST',admin,{name:'test',grants:[]})).status,400);
  const issued=await req(keyPath,'POST',admin,{name:'test',grants:['cesium']});assert.equal(issued.status,201);
  const {key,record}=await issued.json();assert.ok(key.startsWith('mcpctl_'));
  const authorize=(product:string,k:string,adapter?:string,extra?:Record<string,string>)=>
    req('/api/control/v1/authorize','POST',adapter,{product,apiKey:k},extra);
  const allow=await authorize('cesium',key,cesium);assert.equal(allow.status,200);
  const {spaceId}=await allow.json();assert.notEqual(record.id,spaceId);
  assert.match(spaceId,/^[a-f\d-]{36}$/);
  assert.equal((await authorize('openlayers',key,openlayers)).status,403);
  assert.equal((await authorize('cesium',key,openlayers)).status,401);
  assert.equal((await authorize('cesium',key,admin)).status,401);
  assert.equal((await authorize('cesium',key,cesium,{origin:'http://localhost'})).status,403);
  assert.equal((await req('/api/projects','GET',key)).status,401);
  assert.equal((await req('/mcp','POST',key,{})).status,401);
  assert.equal((await req('/api/login','POST',undefined,{token:key})).status,401);
  const adminCookie=(await req('/api/login','POST',undefined,{token:admin})).headers.get('set-cookie')!.split(';')[0];
  assert.equal((await authorize('cesium',key,undefined,{cookie:adminCookie})).status,401);
  const grantPath=keyPath+'/'+record.id+'/grants';
  assert.equal((await req(grantPath,'PATCH',legacy,{grants:['modra']})).status,401);
  assert.equal((await req(grantPath,'PATCH',undefined,{grants:['modra','cesium','openlayers']},{cookie:adminCookie})).status,200);
  assert.deepEqual(await (await authorize('openlayers',key,openlayers)).json(),{spaceId});
  const userCookie=(await req('/api/login','POST',undefined,{token:key})).headers.get('set-cookie')!.split(';')[0];
  assert.equal((await req(keyPath,'GET',undefined,undefined,{cookie:userCookie})).status,401);
  const project=await req('/api/projects','POST',key,{name:'inside only'});assert.equal(project.status,201);
  const {id}=await project.json();
  assert.equal((await req('/api/projects/'+id,'GET',undefined,undefined,{cookie:userCookie})).status,200);
  const other=await (await req(keyPath,'POST',admin,{name:'another platform'})).json();
  assert.equal((await req('/api/projects/'+id,'GET',other.key)).status,404);
  const events=await req('/api/projects/'+id+'/events','GET',key);
  assert.equal(events.status,200);
  const reader=events.body!.getReader();
  assert.equal((await reader.read()).done,false);
  assert.equal((await req(grantPath,'PATCH',admin,{grants:['cesium']})).status,200);
  assert.equal((await reader.read()).done,true);
  assert.equal((await req('/api/projects','GET',undefined,undefined,{cookie:userCookie})).status,401);
  const next=await (await req(keyPath+'/'+record.id+'/rotate','POST',admin)).json();
  assert.equal((await authorize('cesium',key,cesium)).status,403);
  assert.deepEqual(await (await authorize('cesium',next.key,cesium)).json(),{spaceId});
  assert.deepEqual(next.record.grants,['cesium']);
  const monitor=await (await req('/api/admin/monitor','GET',admin)).json();
  assert.equal(monitor.runtimes.length,3);
  assert.equal(typeof monitor.runtimes.find((r:{product:string})=>r.product==='cesium').lastApiActivityAt,'string');
  assert.equal((await req(keyPath+'/'+next.record.id+'/grants','PATCH',admin,{grants:['modra','cesium']})).status,200);
  assert.equal((await req('/api/projects/'+id,'GET',next.key)).status,200);
  assert.equal((await req(keyPath+'/'+next.record.id,'DELETE',admin)).status,200);
  assert.equal((await authorize('cesium',next.key,cesium)).status,403);
  assert.equal((await req('/api/projects/'+id,'GET',next.key)).status,401);
});

test('legacy admin can manage Modra-only keys but cannot turn on other products', {timeout:20000},async t=>{
  const legacy=token(),req=await api(t,{MODRA_API_TOKEN:legacy});
  const path='/api/admin/keys';
  const result=await req(path,'POST',legacy,{name:'old API request'});assert.equal(result.status,201);
  const {record}=await result.json();assert.deepEqual(record.grants,['modra']);
  assert.equal((await req(path,'POST',legacy,{name:'other',grants:['cesium']})).status,403);
  assert.equal((await req(path+'/'+record.id+'/grants','PATCH',legacy,{grants:['cesium']})).status,403);
});

test('managed Runtime: central grants, stable projects, cookie/SSE revocation, no local writer', {timeout:20000},async t=>{
  const adapter=token(),initial='modra_sk_'+token(),rotated='mcpctl_'+token(),legacy=token();
  const spaceId=randomUUID(),firstId=randomUUID(),nextId=randomUUID();
  let active=initial,available=true,seenHeartbeat:Record<string,unknown>|undefined;
  const authority=createServer(async(req,res)=>{
    if(req.method!=='POST'||!req.url?.startsWith('/api/control/v1/')){res.writeHead(404);res.end();return;}
    const chunks:Buffer[]=[];
    for await(const chunk of req)chunks.push(chunk);
    const input=JSON.parse(Buffer.concat(chunks).toString());
    res.setHeader('content-type','application/json');
    const send=(status:number,data:unknown)=>{res.writeHead(status);res.end(JSON.stringify(data));};
    if(!available){send(503,{});return;}
    if(input.product!=='modra'||req.headers.authorization!=='Bearer '+adapter){send(401,{});return;}
    const keyId=active===initial?firstId:nextId;
    if(req.url==='/api/control/v1/heartbeat'){seenHeartbeat=input;send(200,{ok:true});return;}
    if(req.url==='/api/control/v1/authorize'&&input.apiKey===active&&active){send(200,{spaceId,keyId});return;}
    if(req.url==='/api/control/v1/introspect'&&active&&input.keyId===keyId&&input.spaceId===spaceId){send(200,{active:true});return;}
    send(403,{});
  });
  authority.listen(0,'127.0.0.1');await once(authority,'listening');
  t.after(async()=>{authority.closeAllConnections();await new Promise<void>(r=>authority.close(()=>r()));});
  const address=authority.address();assert.ok(address&&typeof address==='object');
  const url='http://127.0.0.1:'+address.port,registry=join(rootFor(t),'untouched','keys.json');
  const req=await api(t,{MCP_CONTROL_URL:url,MCP_CONTROL_ADAPTER_TOKEN:adapter,
    MCP_CONTROL_PUBLIC_URL:'https://console.example.test/mcp',MODRA_API_KEYS_FILE:registry,
    MODRA_API_TOKEN:legacy,MODRA_ADMIN_TOKEN:token()});
  const keyPath='/api/admin/keys';
  assert.equal((await req(keyPath,'POST',legacy,{name:'not a writer'})).status,410);
  assert.equal((await req('/admin/keys')).headers.get('location'),'https://console.example.test/mcp/admin/keys');
  assert.equal((await req('/api/projects','GET',legacy)).status,401);
  assert.equal((await req('/api/projects')).status,401);
  const project=await req('/api/projects','POST',initial,{name:'retained space'});assert.equal(project.status,201);
  const {id}=await project.json();
  const login=await req('/api/login','POST',undefined,{token:initial});assert.equal(login.status,200);
  const cookie=login.headers.get('set-cookie')!.split(';')[0];
  const getWithCookie=(path:string)=>req(path,'GET',undefined,undefined,{cookie});
  assert.equal((await getWithCookie('/api/projects/'+id)).status,200);
  const events=await getWithCookie('/api/projects/'+id+'/events');assert.equal(events.status,200);
  const reader=events.body!.getReader();assert.equal((await reader.read()).done,false);
  active=rotated;
  assert.equal((await req('/api/projects/'+id,'GET',rotated)).status,200);
  assert.equal((await getWithCookie('/api/projects/'+id)).status,401);
  assert.equal((await req('/api/projects/'+id,'GET',initial)).status,403);
  assert.equal((await reader.read()).done,true);
  available=false;
  assert.equal((await req('/api/projects','GET',rotated)).status,503);
  assert.equal((await req('/api/projects','GET',legacy)).status,401);
  assert.equal(existsSync(registry),false);
  assert.ok(seenHeartbeat);
  assert.deepEqual([seenHeartbeat.mcpSessions,seenHeartbeat.viewerConnected,seenHeartbeat.viewerReady],[0,null,null]);
});
