import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {join} from 'node:path';
import {test} from 'node:test';
import {BoundaryTraces} from '@mcp-suite/control-contracts/plugin-otlp';
import {PluginRunnerClient} from '../src/plugin-runner-client.js';

test('Runner client opt-in, stable UDS payload, fixed method set, trace correlation and redaction',async t=>{
  const root=await mkdtemp('/tmp/suite-trace-');
  const socket=join(root,'test.sock');
  const marker=randomBytes(32).toString('hex');
  const received:string[]=[];
  const collector=createServer(async(req,res)=>{
    let raw='';
    for await(const chunk of req)raw+=chunk;
    received.push(raw);
    res.writeHead(200,{'content-type':'application/json'}).end('{}');
  }).listen(0,'127.0.0.1');
  await once(collector,'listening');
  const address=collector.address();assert.ok(address&&typeof address==='object');
  const endpoint='http://127.0.0.1:'+address.port+'/v1/traces';
  const observed:(string|undefined)[]=[];
  const server=new BoundaryTraces(endpoint,'runner');
  const rpc=createServer(async(req,res)=>{
    let raw='';
    for await(const chunk of req)raw+=chunk;
    const body=JSON.parse(raw);
    assert.deepEqual(Object.keys(body),['method','args']);
    assert.equal(req.headers.baggage,undefined);
    assert.ok(!Array.isArray(req.headers.traceparent));
    observed.push(req.headers.traceparent);
    const operation=server.start(body.method,req.headers.traceparent);
    const failed=body.method==='logs';
    operation?.finish(failed);
    operation?.finish(!failed);
    res.writeHead(failed?409:200,{'content-type':'application/json'})
      .end(JSON.stringify(failed?{ok:false,error:marker}:{ok:true,result:marker}));
  }).listen(socket);
  await once(rpc,'listening');
  t.after(async()=>{
    for(const listener of [rpc,collector]){
      listener.closeAllConnections();
      await new Promise<void>(resolve=>listener.close(()=>resolve()));
    }
    await rm(root,{recursive:true,force:true});
  });
  const off=PluginRunnerClient.fromEnvironment(socket,false,{});
  assert.equal(await off.daemon(),marker);
  assert.equal(off.traceStatus().mode,'off');
  await off.close();
  const client=PluginRunnerClient.fromEnvironment(socket,false,{MCP_CONTROL_TRACE_OTLP:endpoint});
  assert.equal(await client.daemon(),marker);
  await assert.rejects(client.logs(marker,12),{status:409});
  assert.equal(observed[0],undefined);
  const trace=observed[1]!;
  assert.match(trace,/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
  assert.notEqual(observed[2],trace);
  for(const bad of [undefined,'',trace+', '+trace,trace.slice(0,-2)+'00',trace.toUpperCase(),
    trace.replace(trace.split('-')[1],'0'.repeat(32)),trace.replace(trace.split('-')[2],'0'.repeat(16))])
    assert.equal(server.start('daemon',bad),undefined);
  assert.equal(server.start(marker,trace),undefined);
  await Promise.all([client.close(),server.close()]);
  assert.equal(client.traceStatus().delivered,2);
  assert.equal(server.status().delivered,2);
  assert.ok(!received.join('').includes(marker));
  const spans=received.flatMap(text=>JSON.parse(text).resourceSpans[0].scopeSpans[0].spans);
  assert.equal(spans.length,4);
  for(const [index,method] of ['daemon','logs'].entries()){
    const rows=spans.filter(s=>s.name==='mcp.runner.'+method);
    const parent=rows.find(s=>s.kind===3),child=rows.find(s=>s.kind===2);
    assert.equal(rows.length,2);
    assert.equal(parent.traceId,child.traceId);
    assert.equal(parent.spanId,child.parentSpanId);
    assert.equal(parent.status.code,index?2:0);
    assert.equal(parent.status.code,child.status.code);
  }
});
