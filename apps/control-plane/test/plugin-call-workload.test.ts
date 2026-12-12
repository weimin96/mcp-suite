import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {validatePluginManifest} from '@mcp-suite/control-contracts/plugin-manifest';
import {createWorkloadPluginCaller,startPlugin,z} from '@mcp-suite/plugin-sdk';
import {Store} from '../src/db.js';
import {config,makeApp} from '../src/app.js';
import {PluginConfig} from '../src/plugin-config.js';
import {PluginRuntimeController} from '../src/plugin-runtime.js';
import {PluginRunnerClient,type RunnerFence} from '../src/plugin-runner-client.js';
import {callCredential,issueCallLease} from '../src/plugin-call-grants.js';
import {pluginTestHeaders} from './plugin-preconditions.js';

test('workload policies survive reconfiguration; identities and leases do not cross runtime generations',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'mcp-workload-policy-'));
  const store=new Store(join(dir,'db.sqlite'));await store.init();
  t.after(async()=>{await store.close();await rm(dir,{recursive:true,force:true});});
  const admin=randomBytes(32).toString('hex'),token=randomBytes(32).toString('hex');
  const target=await startPlugin({name:'fixture',version:'1.0.0',host:'127.0.0.1',port:0,token,register(server){
    server.registerTool('echo',{inputSchema:{text:z.string()}},async({text})=>({content:[{type:'text' as const,text}],structuredContent:{text}}));
  }});
  t.after(()=>target.close());
  const sourceToken=randomBytes(32).toString('hex');
  const sourceService=await startPlugin({name:'fixture-source',version:'1.0.0',host:'127.0.0.1',port:0,token:sourceToken,register(server){
    server.registerTool('status',{inputSchema:{}},async()=>({content:[{type:'text' as const,text:'ok'}]}));
  }});
  t.after(()=>sourceService.close());
  const sourceId='fixture.workload',targetId='fixture.target',scopedId='fixture.scoped';
  const identities=new Map<number,string>();
  // Only container execution is a fixture. The controller, SQLite store,
  // platform SDK, HTTP auth routes and the downstream MCP server are real.
  class RecordingRunner extends PluginRunnerClient{
    override async daemon(){return 'fixture-daemon';}
    override async apply(fence:RunnerFence,env:Record<string,string>){
      if(fence.id!==sourceId||env.MCP_UPSTREAM_TOKEN!==sourceToken)throw new Error('unexpected workload configuration');
      identities.set(fence.revision,env.MCP_WORKLOAD_IDENTITY);
      return Number(new URL(sourceService.origin).port);
    }
    override async stopRecord(){return null;}
  }
  const controller=new PluginRuntimeController(store,{
    masterKey:randomBytes(32),docker:new RecordingRunner('/fixture-unused.sock',false),pollMs:100,
  });
  t.after(()=>controller.close());
  const server=makeApp(store,config({MCP_CONTROL_ADMIN_TOKEN:admin}),controller).listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));});
  const address=server.address();assert.ok(address&&typeof address==='object');
  const gateway='http://127.0.0.1:'+address.port;
  const post=(path:string,body:unknown,key=admin,headers:Record<string,string>={})=>fetch(gateway+path,{
    method:'POST',headers:{...headers,authorization:'Bearer '+key,'content-type':'application/json'},
    body:JSON.stringify(body),signal:AbortSignal.timeout(5000),
  });
  const path='/api/admin/plugin-call-grants';
  const policy={mode:'workload',sourceId,targetId,tools:['echo'],ttlSeconds:180};
  const requestGrant=(body:unknown)=>post(path,body,admin,pluginTestHeaders(store,path,'POST',body));
  const exchange=(identity:string,id=targetId)=>post('/api/plugin-call-leases',{targetId:id,ttlSeconds:60},identity);
  const source=validatePluginManifest({schemaVersion:1,id:sourceId,version:'1.0.0',capabilities:['mcp'],
    runtime:{kind:'container',image:'fixture/workload:1',port:8080,healthPath:'/health'},readiness:{requiredTools:['status']},permissions:{calls:[targetId,scopedId]},
    config:[{key:'MCP_UPSTREAM_TOKEN',type:'secret',required:true},{key:'THEME',type:'string',default:'blue'},{key:'LEGACY',type:'secret'}]});
  store.registerPlugin(source);
  store.registerPlugin(validatePluginManifest({schemaVersion:1,id:targetId,version:'1.0.0',capabilities:['mcp'],
    runtime:{kind:'remote',url:target.origin+'/mcp',healthUrl:target.origin+'/health'},readiness:{requiredTools:['echo']},config:[{key:'MCP_UPSTREAM_TOKEN',type:'secret',required:true}]}));
  store.registerPlugin(validatePluginManifest({schemaVersion:1,id:scopedId,version:'1.0.0',capabilities:['mcp','app'],
    runtime:{kind:'container',image:'fixture/scoped:1',port:8080,identity:'scoped-v2'},
    config:[{key:'MCP_UPSTREAM_TOKEN',type:'secret',required:true}]}));
  controller.updateConfig(sourceId,{values:{MCP_UPSTREAM_TOKEN:sourceToken}});
  const outdated=pluginTestHeaders(store,path,'POST',policy);
  controller.updateConfig(targetId,{values:{MCP_UPSTREAM_TOKEN:token}});
  assert.equal((await post(path,policy)).status,428);
  assert.equal((await post(path,policy,admin,outdated)).status,412);
  for(const mode of ['lease','direct','workload']){
    assert.equal((await requestGrant({...policy,mode,targetId:scopedId})).status,409);
  }
  assert.equal((await requestGrant({...policy,tools:[]})).status,400);
  const registered=await requestGrant(policy);
  assert.equal(registered.status,201);
  const result=await registered.json();assert.equal(result.record.mode,'workload');assert.ok(!('key' in result));
  const policyId=result.record.id;
  assert.equal(store.getPluginRuntime(sourceId).revision,1);
  assert.equal(controller.config.runtime(sourceId).env.MCP_WORKLOAD_IDENTITY,undefined);
  controller.start();
  for(const id of [targetId,sourceId]){
    controller.setDesiredState(id,'enabled');
    await controller.waitForState(id,'ready',5000);
  }
  const first=identities.get(2);assert.ok(first);
  assert.throws(()=>new PluginConfig(store).runtime(sourceId),{status:503});
  assert.equal(controller.config.runtime(targetId).env.MCP_WORKLOAD_IDENTITY,undefined);
  assert.equal((await exchange(first,scopedId)).status,401);
  const leased=await exchange(first);assert.equal(leased.status,201);
  const lease=await leased.json();
  assert.deepEqual([...(callCredential(store,lease.key)?.tools??[])],['echo']);
  assert.equal(callCredential(store,first),undefined);
  assert.equal(controller.config.redactLog(sourceId,first+' '+lease.key),'[REDACTED] [REDACTED]');
  assert.throws(()=>controller.updateConfig(sourceId,{values:{LEGACY:'mcpenroll_'+randomBytes(32).toString('base64url')}}),{status:400});
  assert.throws(()=>controller.updateConfig(sourceId,{values:{LEGACY:JSON.stringify({identity:first})}}),{status:400});
  assert.equal(store.getPluginRuntime(sourceId).revision,2);

  const caller=createWorkloadPluginCaller({gateway,identity:first,pluginId:targetId,ttlSeconds:60});
  t.after(()=>caller.close());
  const replies=await Promise.all(['a','b'].map(text=>caller.call({tool:'echo',arguments:{text},timeoutMs:3000})));
  assert.deepEqual(replies.map(item=>(item as {structuredContent:unknown}).structuredContent),[{text:'a'},{text:'b'}]);
  const leaseCount=()=>store.pluginAccessRead(db=>db.prepare('SELECT count(*) AS n FROM mcp_plugin_call_leases WHERE grant_id=?').get(policyId)?.n);
  assert.equal(leaseCount(),2,'one explicit lease + one shared SDK lease');

  controller.updateConfig(sourceId,{values:{THEME:'green'}});
  await controller.waitForState(sourceId,'ready',5000);
  const next=identities.get(3);assert.ok(next&&next!==first);
  assert.equal((await exchange(first)).status,401);
  assert.equal(callCredential(store,lease.key),undefined);
  assert.equal((await exchange(next)).status,201);
  assert.equal(leaseCount(),1);
  const snapshot=controller.config.get(sourceId);
  assert.deepEqual(snapshot.values,{THEME:'green'});assert.deepEqual(snapshot.secrets,['MCP_UPSTREAM_TOKEN']);
  assert.equal(store.pluginAccessRead(db=>db.prepare("SELECT count(*) AS n FROM mcp_plugin_config WHERE plugin_id=? AND key LIKE 'MCP_WORKLOAD_%'").get(sourceId)?.n),0);
  const listing=await (await fetch(gateway+path,{headers:{authorization:'Bearer '+admin}})).json();
  assert.equal(listing.length,1);assert.equal(listing[0].stale,false);
  assert.equal(listing[0].id,policyId);assert.equal(listing[0].mode,'workload');

  // A change between readiness checks and the write must fence the lease.
  await assert.rejects(issueCallLease(store,'Bearer '+next,targetId,60,controller.config.workload,async id=>{
    if(id===targetId)controller.updateConfig(targetId,{values:{MCP_UPSTREAM_TOKEN:token}});
  }),{status:409});
  await controller.waitForState(targetId,'ready',5000);
  const renewed=await exchange(next);assert.equal(renewed.status,201);
  const last=await renewed.json();
  const revoked=await fetch(gateway+path+'/'+policyId,{method:'DELETE',headers:{authorization:'Bearer '+admin}});
  assert.equal(revoked.status,200);assert.equal(leaseCount(),0);
  assert.equal((await exchange(next)).status,401);assert.equal(callCredential(store,last.key),undefined);
  assert.equal(store.getPluginRuntime(sourceId).revision,3,'revocation does not rewrite business configuration');

  // A new registration of the same manifest starts again at configRevision 1.
  // Neither the old edge nor the first editor's still-equal revision can grant
  // it any authority. Only explicit approval of both new snapshots works.
  const before=store.getPlugin(targetId);
  assert.equal((await requestGrant(policy)).status,201);
  const priorLease=await (await exchange(next)).json();
  assert.ok(callCredential(store,priorLease.key));
  controller.setDesiredState(targetId,'disabled');
  await controller.waitForState(targetId,'stopped',5000);
  controller.unregister(targetId);
  store.registerPlugin(before.manifest);
  const replacement=store.getPlugin(targetId);
  assert.notEqual(replacement.owner,before.owner);
  assert.equal(replacement.configRevision,1);
  const staleTarget={...pluginTestHeaders(store,path,'POST',policy),'If-Match-Target':outdated['If-Match-Target']};
  assert.equal((await post(path,policy,admin,staleTarget)).status,412);
  assert.equal(callCredential(store,priorLease.key),undefined);
  assert.equal(store.pluginAccessRead(db=>db.prepare('SELECT count(*) AS n FROM mcp_plugin_call_grants').get()?.n),0);
  controller.updateConfig(targetId,{values:{MCP_UPSTREAM_TOKEN:token}});
  controller.setDesiredState(targetId,'enabled');
  await controller.waitForState(targetId,'ready',5000);
  assert.equal((await exchange(next)).status,401);
  assert.equal((await requestGrant(policy)).status,201);
  assert.equal((await exchange(next)).status,201);
  controller.updateConfig(sourceId,{values:{THEME:'mcpwork_theme'}});
  assert.equal(controller.config.get(sourceId).values.THEME,'mcpwork_theme');
});
