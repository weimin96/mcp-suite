import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test,type TestContext} from 'node:test';
import express,{type Express} from 'express';
import {validTraceBinding} from '@mcp-suite/control-contracts/plugin-otlp';
import {verifyPluginScope} from '@mcp-suite/control-contracts/plugin-identity';
import {validatePluginManifest} from '@mcp-suite/control-contracts/plugin-manifest';
import {Store} from '../src/db.js';
import {issuePluginKey} from '../src/plugin-access.js';
import {PluginApplicationGateway} from '../src/plugin-application-gateway.js';
import {mountPluginGateway} from '../src/plugin-gateway.js';
import {GatewayTraces} from '../src/plugin-gateway-trace.js';
import {PluginRuntimeController} from '../src/plugin-runtime.js';

async function listen(t:TestContext,app:Express){
  const server=app.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));});
  const address=server.address();
  assert.ok(address&&typeof address==='object');
  return 'http://127.0.0.1:'+address.port;
}
const random=()=>randomBytes(32).toString('hex');
const memory={MCP_CONTROL_TRACE_STORAGE:'memory'};

test('local OTLP receives gateway spans only; scoped requests use fresh context bound to the signed target',async t=>{
  const admin=random(),secret=random(),privateMarker=random(),callerTrace=randomUUID();
  const incomingParent='00-'+'a'.repeat(32)+'-'+'b'.repeat(16)+'-01';
  const collector=express();
  const spans:{traceId:string;spanId:string;kind:number;name:string;startTimeUnixNano:string;endTimeUnixNano:string}[]=[];
  const packets:string[]=[];
  collector.post('/v1/traces',express.json(),(req,res)=>{
    packets.push(JSON.stringify([req.headers,req.body]));
    spans.push(...req.body.resourceSpans[0].scopeSpans[0].spans);
    res.json({});
  });
  const endpoint=await listen(t,collector)+'/v1/traces';
  const directory=await mkdtemp(join(tmpdir(),'trace-otlp-'));
  const path=join(directory,'control.sqlite');
  const store=new Store(path);
  await store.init();
  const ledger=await GatewayTraces.start(path,{MCP_CONTROL_TRACE_OTLP:endpoint});
  const controller=new PluginRuntimeController(store);
  const apps=new PluginApplicationGateway(store,controller,undefined,'http://apps.example.test','http://admin.example.test',new Set());
  t.after(async()=>{apps.close();await ledger.close();await controller.close();await store.close();await rm(directory,{force:true,recursive:true});});
  const scoped='scoped.fixture',remote='remote.fixture';
  const observed:{id?:string;parent?:string;state?:string;baggage?:string;verified:boolean}[]=[];
  const upstream=express();
  upstream.post('/mcp',express.json(),(req,res)=>{
    const token=req.get('authorization')?.slice(7);
    const proof=req.get('x-mcp-suite-trace-proof');
    if(req.get('traceparent'))assert.ok(token&&validTraceBinding(secret,token,req.get('traceparent'),proof));
    else assert.equal(proof,undefined);
    observed.push({id:req.get('x-mcp-trace-id'),parent:req.get('traceparent'),state:req.get('tracestate'),
      baggage:req.get('baggage'),verified:Boolean(verifyPluginScope(secret,token,'request',scoped))});
    res.set('X-MCP-Trace-Id',callerTrace).set('traceparent',incomingParent);
    res.set('mcp-session-id','isolated-'+randomUUID());
    res.json({jsonrpc:'2.0',id:req.body.id,result:{protocolVersion:'2025-11-25',capabilities:{tools:{}},
      serverInfo:{name:privateMarker,version:'1.0.0'}}});
  });
  const url=await listen(t,upstream)+'/mcp';
  for(const id of [scoped,remote]){
    store.registerPlugin(validatePluginManifest({schemaVersion:1,id,version:'1.0.0',capabilities:['mcp','app'],
      runtime:id===scoped?{kind:'container',image:'fixture/test:1',port:8080,identity:'scoped-v2'}:
        {kind:'remote',url,appUrl:url},
      config:[{key:'MCP_UPSTREAM_TOKEN',type:'secret',required:true}]}));
    store.setPluginDesiredState(id,'enabled');
  }
  const {key,record}=issuePluginKey(store,'isolated',[scoped,remote]);
  const app=express();
  mountPluginGateway(app,store,{resolve:async()=>({mcpUrl:url,upstreamToken:secret})},{admin},undefined,apps,ledger);
  app.use((error:{status?:number},_req:express.Request,res:express.Response,_next:express.NextFunction)=>{res.status(error.status??500).end();});
  const origin=await listen(t,app);
  const requestIds:string[]=[];
  for(const id of [scoped,remote]){
    const response=await fetch(origin+'/mcp/'+id,{method:'POST',headers:{
      authorization:'Bearer '+key,accept:'application/json, text/event-stream','content-type':'application/json',
      traceparent:incomingParent,'x-mcp-suite-trace-proof':privateMarker,tracestate:privateMarker,baggage:privateMarker,'X-MCP-Trace-Id':callerTrace,
    },body:JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-11-25',
      capabilities:{},clientInfo:{name:privateMarker,version:'1.0.0'}}})});
    assert.equal(response.status,200);
    assert.equal((await response.json()).result.serverInfo.name,privateMarker);
    assert.equal(response.headers.get('traceparent'),null);
    const traceId=response.headers.get('x-mcp-trace-id');
    assert.ok(traceId&&traceId!==callerTrace);
    requestIds.push(traceId);
  }
  const status='/api/admin/plugin-traces/status';
  const read=async(token:string)=>fetch(origin+status,{headers:{authorization:'Bearer '+token}});
  assert.equal((await read(key)).status,401);
  assert.equal((await (await read(admin)).json()).exporter.mode,'loopback');
  await ledger.close();
  assert.equal(spans.length,2);
  assert.equal(observed.length,2);
  for(const [index,id] of requestIds.entries()){
    const traceId=id.replaceAll('-','');
    const span=spans.find(s=>s.traceId===traceId);
    assert.ok(span);
    assert.match(span.spanId,/^[0-9a-f]{16}$/);
    assert.equal(span.kind,2);
    assert.equal(span.name,'mcp.gateway.direct');
    assert.ok(BigInt(span.endTimeUnixNano)>=BigInt(span.startTimeUnixNano));
    assert.deepEqual(observed[index],{id,parent:index===0?'00-'+traceId+'-'+span.spanId+'-01':undefined,
      state:undefined,baggage:undefined,verified:index===0});
  }
  for(const value of [callerTrace,incomingParent,privateMarker,secret,scoped,remote,key,admin,record.id,record.spaceId,'mcpscope_','/mcp/'])
    assert.ok(!packets.join('').includes(value));
  const restarted=await GatewayTraces.start(path,{MCP_CONTROL_TRACE_OTLP:endpoint});
  assert.equal(restarted.status().restored,2);
  await restarted.close();
  assert.equal(spans.length,2,'restoring records never exports historical traces');
});

test('OTLP is opt-in, accepts only local collectors and treats partial success, redirects and overload explicitly',async t=>{
  const app=express();
  let deliveries=0,redirects=0;
  app.post('/elsewhere',(_req,res)=>{redirects++;res.json({});});
  app.post('/v1/traces',express.json(),(req,res)=>{
    deliveries++;
    if(deliveries===1){res.status(503).end();return;}
    if(deliveries===2){
      assert.equal(req.body.resourceSpans[0].scopeSpans[0].spans.length,2);
      res.json({partialSuccess:{rejectedSpans:'1',errorMessage:'sensitive-collector-detail'}});return;
    }
    if(deliveries===3){res.redirect(307,'/elsewhere');return;}
    res.json({padding:'x'.repeat(8193)});
  });
  const endpoint=await listen(t,app)+'/v1/traces';
  const run=async(url?:string,n=1)=>{
    const ledger=await GatewayTraces.start('',{...memory,MCP_CONTROL_TRACE_OTLP:url});
    for(let i=0;i<n;i++)ledger.open('direct',true).finish(200);
    await ledger.close();
    return ledger.status().exporter;
  };
  assert.equal((await run()).mode,'off');
  for(const invalid of ['https://example.test:4318/v1/traces','http://localhost:4318/v1/traces',endpoint+'?key=bad',
    endpoint.replace('127.0.0.1','private@127.0.0.1'),endpoint.replace('127.0.0.1','127.0.0.2')]){
    const result=await run(invalid);
    assert.equal(result.mode,'invalid');
    assert.ok(result.degraded);
  }
  assert.equal(deliveries,0);
  const partial=await run(endpoint,2);
  assert.ok('delivered' in partial&&partial.delivered===1&&partial.dropped===1);
  assert.ok(!JSON.stringify(partial).includes('sensitive-collector-detail'));
  assert.equal(deliveries,2);
  for(let i=0;i<2;i++){
    const refused=await run(endpoint);
    assert.ok('dropped' in refused&&refused.dropped===1&&refused.degraded);
  }
  assert.equal(deliveries,4);
  assert.equal(redirects,0);
});
