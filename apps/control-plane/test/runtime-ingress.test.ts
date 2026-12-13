import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtempSync,rmSync,chmodSync,symlinkSync} from 'node:fs';
import {request,type RequestListener} from 'node:http';
import {join} from 'node:path';
import {test,type TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {startMcpIngress,startMcpSocket} from '../src/plugin-runtime-ingress.js';

async function setup(t:TestContext,handler:RequestListener){
  const root=mkdtempSync('/tmp/ingress-test-'),socket=join(root,'data.sock');
  const control=(await startMcpSocket(handler,socket))!;
  const edge=await startMcpIngress(socket,0);
  t.after(async()=>{await edge.close();await control.close();rmSync(root,{recursive:true,force:true});});
  return {root,socket,control,origin:edge.origin};
}
test('only MCP routes cross either hop; no arbitrary destinations, browser origins, header overrides or admin routes',async t=>{
  let dispatched=0;
  const {origin,socket}=await setup(t,(req,res)=>{
    ++dispatched;
    const result=[req.url,req.headers.authorization,req.headers.host,req.headers['x-forwarded-host']??null,req.headers.cookie??null];
    res.writeHead(200,{'content-type':'application/json','mcp-session-id':'s','x-mcp-trace-id':'trace','set-cookie':'secret=none','location':'http://example.invalid'});
    res.end(JSON.stringify(result));
  });
  for(const path of ['/api/admin/plugin-keys','/readyz','/mcp/..%2fapi','/mcp/a/b','/mcp?target=http://example.invalid']){
    assert.equal((await fetch(origin+path)).status,404);
    assert.equal(await new Promise<number|undefined>((resolve,reject)=>{
      const r=request({socketPath:socket,path},res=>{res.resume();resolve(res.statusCode);});
      r.once('error',reject);r.end();
    }),404);
  }
  assert.equal((await fetch(origin+'/mcp',{headers:{origin:'https://example.invalid'}})).status,403);
  assert.equal((await fetch(origin+'/mcp',{method:'PUT'})).status,405);
  assert.equal((await fetch(origin+'/mcp',{method:'POST',body:'x'.repeat(1_048_577)})).status,413);
  assert.equal(dispatched,0);
  const reply=await fetch(origin+'/mcp/fixture.a?sessionId=abc',{headers:{
    authorization:'Bearer synthetic','x-forwarded-host':'untrusted.invalid',cookie:'x=1'}});
  assert.equal(reply.status,200);
  assert.equal(reply.headers.get('mcp-session-id'),'s');
  assert.equal(reply.headers.get('x-mcp-trace-id'),'trace');
  assert.equal(reply.headers.get('set-cookie'),null);
  assert.equal(reply.headers.get('location'),null);
  assert.deepEqual(await reply.json(),['/mcp/fixture.a?sessionId=abc','Bearer synthetic','localhost',null,null]);
  assert.equal(dispatched,1);
});

test('the MCP-only hop preserves isolated Viewer selectors without interpreting them as paths',async t=>{
  const {origin}=await setup(t,(req,res)=>res.end(JSON.stringify([req.url,req.headers['x-cesium-session-id']??null])));
  const viewer='/mcp/product.openlayers?sessionId=viewer%3A42';
  const query=await fetch(origin+viewer);
  assert.equal(query.status,200);
  assert.deepEqual(await query.json(),[viewer,null]);
  const header=await fetch(origin+'/mcp/product.cesium',{method:'POST',headers:{'x-cesium-session-id':'viewer:42'}});
  assert.deepEqual(await header.json(),['/mcp/product.cesium','viewer:42']);
  for(const value of ['42&sessionId=evil','42%26other%3D1','42%2F..','x%00','x'.repeat(129)]){
    assert.equal((await fetch(origin+'/mcp/plugin?sessionId='+value)).status,404);
  }
});

test('SSE flushes before completion, disconnect cancels upstream once and an unavailable authority is never retried',async t=>{
  let count=0,closed!:Promise<unknown>;
  const {origin,control}=await setup(t,(_req,res)=>{
    ++count;closed=once(res,'close');
    res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: live\n\n');
  });
  const timeout=AbortSignal.timeout(3000);
  const response=await fetch(origin+'/mcp/plugin',{headers:{accept:'text/event-stream'},signal:timeout});
  const reader=response.body!.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value),'data: live\n\n');
  await reader.cancel();
  await Promise.race([closed,delay(2000,null,{ref:false}).then(()=>assert.fail('upstream not cancelled'))]);
  await control.close();
  assert.equal((await fetch(origin+'/mcp',{method:'POST',body:'{}'})).status,503);
  assert.equal(count,1);
});

test('socket paths must remain private and cannot be replaced with links',async t=>{
  const {origin,root,socket}=await setup(t,(_req,res)=>res.end());
  await assert.rejects(startMcpSocket((_req,res)=>res.end(),socket),/已被占用/);
  assert.equal((await fetch(origin+'/mcp')).status,200);
  const alias=join(root,'link.sock');symlinkSync(socket,alias);
  await assert.rejects(startMcpIngress(alias,0),/私有/);
  chmodSync(root,0o755);
  try{
    await assert.rejects(startMcpIngress(socket,0),/私有/);
    assert.equal((await fetch(origin+'/mcp')).status,503);
  }finally{chmodSync(root,0o700);}
});
