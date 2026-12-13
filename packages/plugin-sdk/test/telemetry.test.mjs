import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {signScopedPluginIdentity} from '../dist/plugin-identity.js';
import {scopedTraceBinding} from '../dist/plugin-otlp.js';
import {createScopedPluginTelemetry} from '../src/telemetry.mjs';

test('product spans require their own fresh, audience-bound scope, correlated parent and detached proof',async t=>{
  const packets=[];
  const listen=async handle=>{
    const server=createServer(handle).listen(0,'127.0.0.1');
    await once(server,'listening');
    t.after(async()=>{
      server.closeAllConnections();
      await new Promise(done=>server.close(done));
    });
    return 'http://127.0.0.1:'+server.address().port;
  };
  const endpoint=await listen(async(req,res)=>{
    let raw='';
    for await(const chunk of req)raw+=chunk;
    packets.push(raw);
    res.writeHead(200,{'content-type':'application/json'}).end('{}');
  })+'/v1/traces';
  const random=()=>randomBytes(32).toString('hex');
  const secret=random(),marker=random(),pluginId='fixture.hidden';
  const identity={kind:'request',pluginId,keyId:randomUUID(),spaceId:randomUUID(),instance:random(),
    sessionId:'intent-'+marker,appOrigin:'https://apps.example.test'};
  const create=endpoint=>createScopedPluginTelemetry({pluginId,secret,endpoint});
  const traces=create(endpoint),inactive=create(),invalid=create('http://localhost:4318/v1/traces');
  const url=await listen((req,res)=>{
    for(const observer of [inactive,invalid,traces,traces])observer.observe(req,res);
    res.writeHead(418).end(marker);
  });
  const trace=randomUUID(),span=randomBytes(8).toString('hex');
  const parent='00-'+trace.replaceAll('-','')+'-'+span+'-01';
  const token=signScopedPluginIdentity(secret,identity);
  const proof=scopedTraceBinding(secret,token,parent);
  const headers={authorization:'Bearer '+token,traceparent:parent,'x-mcp-trace-id':trace,
    'x-mcp-suite-trace-proof':proof,tracestate:marker,baggage:marker};
  const call=async extra=>{
    const res=await fetch(url,{method:'POST',body:marker,headers:{...headers,...extra},signal:AbortSignal.timeout(3000)});
    assert.equal(res.status,418);
    assert.equal(await res.text(),marker,'observation does not grant, reject or change application responses');
  };
  for(const other of [signScopedPluginIdentity(secret,{...identity,pluginId:'other'}),
    signScopedPluginIdentity(secret,{...identity,kind:'viewer-request'}),
    signScopedPluginIdentity(secret,identity,Date.now()-120_000)])
    await call({authorization:'Bearer '+other,'x-mcp-suite-trace-proof':scopedTraceBinding(secret,other,parent)});
  for(const bad of [{authorization:'Bearer '+secret},{'x-mcp-suite-trace-proof':random()},
    {'x-mcp-trace-id':randomUUID()},{traceparent:parent.replace(span,'c'.repeat(16))},
    {'x-mcp-suite-trace-proof':scopedTraceBinding(secret,signScopedPluginIdentity(secret,identity),parent)}])await call(bad);
  await call({});
  await Promise.all([traces.close(),inactive.close(),invalid.close()]);
  assert.equal(inactive.status().mode,'off');
  assert.equal(invalid.status().mode,'invalid');
  assert.equal(invalid.status().delivered,0);
  assert.equal(traces.status().delivered,1);
  assert.equal(packets.length,1);
  const entry=JSON.parse(packets[0]).resourceSpans[0].scopeSpans[0].spans[0];
  assert.equal(entry.name,'mcp.product.request');
  assert.equal(entry.traceId,trace.replaceAll('-',''));
  assert.equal(entry.parentSpanId,span);
  assert.equal(entry.status.code,2);
  for(const value of [secret,marker,pluginId,proof,token,identity.spaceId,identity.keyId,identity.instance])
    assert.ok(!packets[0].includes(value));
});
