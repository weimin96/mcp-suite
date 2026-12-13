// Explicit integration gate. No mock OTLP receiver or fabricated intermediate spans.
import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {randomBytes,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import express from 'express';
import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {validatePluginManifest} from '@mcp-suite/control-contracts/plugin-manifest';
import {Store} from '../apps/control-plane/src/db.ts';
import {issuePluginKey} from '../apps/control-plane/src/plugin-access.ts';
import {PluginApplicationGateway} from '../apps/control-plane/src/plugin-application-gateway.ts';
import {mountPluginGateway} from '../apps/control-plane/src/plugin-gateway.ts';
import {GatewayTraces} from '../apps/control-plane/src/plugin-gateway-trace.ts';
import {PluginRuntimeController} from '../apps/control-plane/src/plugin-runtime.ts';
import {PluginRunnerClient,runnerFence} from '../apps/control-plane/src/plugin-runner-client.ts';

const image='otel/opentelemetry-collector@sha256:5aa3a4501ec3748a48ec7bc1558ce8803d8250f3f859cd8fbc789f3f771dac83'; // core 0.167.0
const config=`receivers:
  otlp:
    protocols:
      http:
        endpoint: 0.0.0.0:4318
exporters:
  file:
    path: /dev/stdout
    format: json
    flush_interval: 100ms
service:
  telemetry:
    metrics:
      level: none
  pipelines:
    traces:
      receivers: [otlp]
      exporters: [file]`;
const random=(size=32)=>randomBytes(size).toString('hex');
const tmp=await mkdtemp('/tmp/suite-otel-');
const baseEnv={PATH:process.env.PATH};
const cleanup=[()=>rm(tmp,{recursive:true,force:true})];
async function child(file,env,pattern){
  const task=spawn(process.execPath,[file],{env:{...baseEnv,...env},stdio:['ignore','pipe','ignore']});
  const exit=once(task,'exit').then(([code])=>code);
  cleanup.push(async()=>{
    task.kill('SIGTERM');
    const timer=setTimeout(()=>task.kill('SIGKILL'),5000);
    try{assert.equal(await exit,0,'child did not drain cleanly: '+file);}finally{clearTimeout(timer);}
  });
  const ready=await Promise.race([exit.then(()=>null),
    once(task.stdout,'data',{signal:AbortSignal.timeout(15000)}).then(([chunk])=>pattern.exec(String(chunk).trim()))]);
  assert.ok(ready,'could not start '+file);
  return ready;
}
async function collector(){
  const options={encoding:'utf8',timeout:20000,stdio:['ignore','pipe','pipe']};
  const socket=execFileSync('docker',['context','inspect','--format','{{.Endpoints.docker.Host}}'],options).trim();
  assert.ok(/^unix:\/\/\/[^\s?#]+$/.test(socket),'requires a local Unix Docker context');
  const docker=(...args)=>execFileSync('docker',['--config',tmp,'--host',socket,...args],{...options,env:baseEnv}).trim();
  assert.ok(Number(docker('info','--format','{{.ServerVersion}}').split('.')[0])>=28,'requires Engine >=28 for local-only publishing');
  docker('image','inspect','--format','{{.ID}}',image);
  const name='suite-otel-'+random(8);
  const network=docker('network','create',name+'-net');
  cleanup.push(()=>docker('network','rm',network));
  const id=docker('create','--pull=never','--network',network,'--name',name,'--cap-drop','ALL',
    '--security-opt','no-new-privileges','--read-only','--memory','192m','--pids-limit','100',
    '--log-driver','local','--log-opt','max-size=1m','--log-opt','max-file=1','--log-opt','compress=false',
    '--publish','127.0.0.1::4318','-e','OTEL_CONFIG='+config,image,'--config=env:OTEL_CONFIG');
  cleanup.push(()=>docker('rm','-f',id));
  docker('start',id);
  const address=docker('port',id,'4318/tcp');
  assert.match(address,/^127\.0\.0\.1:\d+$/);
  const endpoint='http://'+address+'/v1/traces';
  for(let i=0;i<40;i++){
    const ready=await fetch(endpoint,{method:'POST',redirect:'error',headers:{'content-type':'application/json'},
      body:'{"resourceSpans":[]}',signal:AbortSignal.timeout(500)}).catch(()=>null);
    if(ready?.status===200){
      await ready.arrayBuffer();
      return {socket,endpoint,read(){docker('stop','-t','5',id);return docker('logs',id);}};
    }
    await delay(100);
  }
  throw Error('Collector failed readiness');
}

async function exercise({socket,endpoint}){
  const path=join(tmp,'registry.sqlite'),uds=join(tmp,'runner.sock');
  const secret=random(),admin=random(),marker=random(),pluginId='fixture.'+random(8);
  const env={MCP_CONTROL_TRACE_OTLP:endpoint};
  const store=new Store(path);
  cleanup.push(()=>store.close());
  await store.init();
  const ledger=await GatewayTraces.start(path,{...env,MCP_CONTROL_TRACE_STORAGE:'memory'});
  cleanup.push(()=>ledger.close());
  const controller=new PluginRuntimeController(store);
  cleanup.push(()=>controller.close());
  const apps=new PluginApplicationGateway(store,controller,undefined,'http://apps.example.test','http://admin.example.test',new Set());
  cleanup.push(()=>apps.close());
  store.registerPlugin(validatePluginManifest({schemaVersion:1,id:pluginId,version:'1.0.0',capabilities:['mcp','app'],
    runtime:{kind:'container',image:'fixture/test:1',port:8080,identity:'scoped-v2'},
    config:[{key:'MCP_UPSTREAM_TOKEN',type:'secret',required:true}]}));
  store.setPluginDesiredState(pluginId,'enabled');
  const {key,record}=issuePluginKey(store,'isolated',[pluginId]);

  // This control path uses the built Runner binary, a temporary UDS and
  // registry. Read the daemon, then reject a stale generation before action.
  await child('apps/control-plane/dist/plugin-runner.js',{...env,MCP_CONTROL_RUNNER_SOCKET:uds,
    MCP_CONTROL_SQLITE_PATH:path,MCP_CONTROL_PLUGIN_DOCKER_HOST:socket},/^Plugin Runner ready$/);
  const rpc=PluginRunnerClient.fromEnvironment(uds,false,env);
  cleanup.push(()=>rpc.close());
  const daemon=await rpc.daemon();
  assert.ok(daemon);
  const fence=runnerFence(store.getPluginRuntime(pluginId));
  await assert.rejects(rpc.stopRecord({...fence,revision:fence.revision+1}),error=>error.status===409);

  // Only endpoint resolution is a fixture. The product uses MCP, SDK
  // signature verification and the exported observer in a separate process.
  const [,port]=await child('scripts/smoke-plugin-otel-product.mjs',
    {TEST_PRODUCT_SECRET:secret,TEST_PRODUCT_ID:pluginId,TEST_PRODUCT_OTLP:endpoint},/^Product ready (\d+)$/);
  const mcpUrl='http://127.0.0.1:'+port+'/mcp';
  const app=express();
  mountPluginGateway(app,store,{resolve:async()=>({mcpUrl,upstreamToken:secret})},{admin},undefined,apps,ledger);
  app.use((error,_req,res,_next)=>{res.status(error.status??500).end();});
  const server=app.listen(0,'127.0.0.1');
  cleanup.push(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  await once(server,'listening');
  const url=new URL('http://127.0.0.1:'+server.address().port+'/mcp/'+pluginId);
  const caller=randomUUID(),spoof=random(16);
  const headers={traceparent:'00-'+spoof+'-'+random(8)+'-01','x-mcp-trace-id':caller,
    'x-mcp-suite-trace-proof':marker,baggage:marker,tracestate:marker};
  const denied=await fetch(url,{method:'POST',redirect:'error',headers:{...headers,authorization:'Bearer '+random(),
    'content-type':'application/json',accept:'application/json, text/event-stream'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{}}),signal:AbortSignal.timeout(3000)});
  await denied.arrayBuffer();
  assert.equal(denied.status,401);
  const rejected=denied.headers.get('x-mcp-trace-id')?.replaceAll('-','');
  assert.ok(rejected);
  const client=new Client({name:'fixture',version:'1.0.0'},{versionNegotiation:{mode:'legacy'}});
  const transport=new StreamableHTTPClientTransport(url,{requestInit:{headers:{...headers,authorization:'Bearer '+key}},
    fetch:(input,init)=>fetch(input,{...init,redirect:'error',
      signal:AbortSignal.any([AbortSignal.timeout(7000),...(init?.signal?[init.signal]:[])])})});
  try{
    await client.connect(transport,{timeout:8000});
    const result=await client.callTool({name:'echo',arguments:{text:marker}},undefined,{timeout:8000});
    assert.ok(!result.isError&&result.structuredContent?.text===marker,'tool round trip failed');
    await transport.terminateSession();
  }finally{await client.close();}
  return {rejected,forbidden:[spoof,caller,caller.replaceAll('-',''),key,record.id,record.spaceId,pluginId,secret,
    admin,marker,daemon,fence.owner,tmp,'mcpscope_','x-mcp-suite-trace-proof','/mcp/','echo']};
}

function verify(log,{rejected,forbidden}){
  for(const value of forbidden)assert.ok(!log.includes(value),'private field reached the Collector');
  const spans=[];
  for(const line of log.split('\n').filter(s=>s.startsWith('{"resourceSpans"'))){
    for(const row of JSON.parse(line).resourceSpans){
      const service=row.resource.attributes.find(a=>a.key==='service.name').value.stringValue;
      for(const group of row.scopeSpans)for(const span of group.spans)spans.push({...span,service});
    }
  }
  const roots=spans.filter(s=>!s.parentSpanId);
  const children=spans.filter(s=>s.parentSpanId);
  assert.ok(roots.every(s=>s.service==='mcp-suite-control-plane'));
  assert.equal(new Set(roots.map(s=>s.traceId)).size,roots.length);
  assert.equal(new Set(spans.map(s=>s.spanId)).size,spans.length);
  const linked=root=>children.filter(child=>child.traceId===root.traceId&&child.parentSpanId===root.spanId);
  for(const child of children){
    const parent=roots.find(s=>s.spanId===child.parentSpanId&&s.traceId===child.traceId);
    assert.ok(parent,'orphan downstream span');
    assert.equal(child.kind,2);
    if(child.service==='mcp-suite-runner'){
      assert.equal(child.name,parent.name);
      assert.equal(parent.kind,3);
    }else{
      assert.equal(child.service,'mcp-suite-product');
      assert.equal(child.name,'mcp.product.request');
      assert.equal(parent.name,'mcp.gateway.direct');
      assert.equal(parent.kind,2);
    }
  }
  const denied=roots.find(s=>s.traceId===rejected);
  assert.equal(denied?.name,'mcp.gateway.direct');
  assert.equal(linked(denied).length,0);
  const calls=roots.filter(s=>s.attributes?.some(a=>a.key==='mcp.gateway.method'&&a.value.stringValue==='tools/call'));
  assert.equal(calls.length,1,'exactly one gateway tool invocation');
  const call=calls[0];
  assert.equal(linked(call).length,1,'missing or duplicate product span');
  assert.equal(linked(call)[0].service,'mcp-suite-product');
  for(const span of [call,...linked(call)])assert.notEqual(span.status?.code,2);
  for(const [op,code] of [['daemon',0],['stop',2]]){
    const rpc=roots.filter(s=>s.name==='mcp.runner.'+op);
    assert.equal(rpc.length,1);
    assert.equal(linked(rpc[0]).length,1);
    assert.equal(linked(rpc[0])[0].service,'mcp-suite-runner');
    for(const span of [...rpc,...linked(rpc[0])])assert.equal(span.status?.code??0,code);
  }
  return {collector:image,spans:spans.length,traces:roots.length,
    productChildren:children.filter(s=>s.service==='mcp-suite-product').length,
    runnerChildren:children.filter(s=>s.service==='mcp-suite-runner').length,
    toolsCall:'linked',gateway401:'no downstream',runner409:'both error spans',privateFields:'absent'};
}

async function unwind(depth){
  const errors=[];
  while(cleanup.length>depth)try{await cleanup.pop()();}catch(error){errors.push(error);}
  if(errors.length)throw new AggregateError(errors,'smoke cleanup failed');
}
let result;
try{
  const instance=await collector();
  const before=cleanup.length;
  const evidence=await exercise(instance);
  await unwind(before);
  result=verify(instance.read(),evidence);
}finally{await unwind(0);}
console.log(JSON.stringify(result));
