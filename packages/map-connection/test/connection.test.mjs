import {test, before, after} from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {mkdtemp, mkdir, writeFile, readFile, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL,fileURLToPath} from 'node:url'
import {stripTypeScriptTypes} from 'node:module'
import {execFileSync,spawnSync} from 'node:child_process'
const root = fileURLToPath(new URL('../',import.meta.url))
let dir, lib, server, url, other, otherUrl, observed, redirected=0
const key='mcpctl_test_key'
const adapter='distinct-adapter-test-key'
const space='00000000-0000-4000-8000-123456789abc'
let reply
before(async()=>{
  dir=await mkdtemp(join(tmpdir(),'mcp-map-test-')); await writeFile(join(dir,'package.json'),'{"type":"module"}')
  for(const n of ['map-connection-policy','mcp-map-connection']) {
    const ts=await readFile(join(root,'src',n+'.ts'),'utf8')
    await writeFile(join(dir,n+'.js'),stripTypeScriptTypes(ts,{mode:'strip'}))
  }
  lib=await import(pathToFileURL(join(dir,'mcp-map-connection.js')))
  other=createServer((_req,res)=>{redirected++;res.end('{}')})
  await new Promise(r=>other.listen(0,'127.0.0.1',r));otherUrl='http://127.0.0.1:'+other.address().port
  server=createServer(async(req,res)=>{
    let body='';for await(const b of req)body+=b
    observed={path:req.url,auth:req.headers.authorization,method:req.method,body:JSON.parse(body)}
    reply(res)
  })
  await new Promise(r=>server.listen(0,'127.0.0.1',r));url='http://127.0.0.1:'+server.address().port+'/base'
})
after(async()=>{
  for(const srv of [server,other]) if(srv) {srv.closeAllConnections();await new Promise(r=>srv.close(r))}
  if(dir)await rm(dir,{force:true,recursive:true})
})
const conf=()=>lib.readControlConfig({MCP_CONTROL_URL:url+'/',MCP_CONTROL_ADAPTER_TOKEN:adapter})
const check=(status)=> e=>e instanceof lib.ControlError && e.status===status && !e.message.includes(key) && !e.message.includes(adapter)
test('configuration is explicit and bounded, and adapter bearer cannot substitute for a customer key',()=>{
  assert.equal(lib.readControlConfig({}),null)
  for(const e of [{MCP_CONTROL_URL:url},{MCP_CONTROL_ADAPTER_TOKEN:adapter}, {MCP_CONTROL_URL:'file:///tmp/a',MCP_CONTROL_ADAPTER_TOKEN:adapter},{MCP_CONTROL_URL:'http://ab:cd@host',MCP_CONTROL_ADAPTER_TOKEN:adapter},{MCP_CONTROL_URL:url+'?secret=x',MCP_CONTROL_ADAPTER_TOKEN:adapter},{MCP_CONTROL_URL:url,MCP_CONTROL_ADAPTER_TOKEN:'bad\r\ntoken'}])assert.throws(()=>lib.readControlConfig(e))
  assert.equal(lib.isAdapterAuthorized(conf(),'bEaRer '+adapter),true)
  for(const v of [undefined,key,'Bearer '+key,'Bearer '+adapter+' ','Basic '+adapter,['Bearer '+adapter]])assert.equal(lib.isAdapterAuthorized(conf(),v),false)
  assert.equal(lib.isAdapterAuthorized(null,'Bearer '+adapter),false)
})
test('live HTTP authorization contract, uppercase canonicalization, stable isolated route names',async()=>{
  reply=res=>res.end(JSON.stringify({spaceId:space.toUpperCase()}))
  const result=await lib.authorizeControlKey(conf(),'cesium',key);assert.deepEqual(result,{spaceId:space})
  assert.deepEqual(observed,{path:'/base/api/control/v1/authorize',auth:'Bearer '+adapter,method:'POST',body:{product:'cesium',apiKey:key}})
  const id=lib.scopedSessionId('cesium',space,'user.a:s0')
  assert.match(id,/^ctl-[a-f0-9]{40}$/)
  assert.equal(lib.scopedSessionId('cesium',space.toUpperCase(),'user.a:s0'),id)
  const others=[['openlayers',space,'user.a:s0'],['cesium',space.replace('789abc','789abd'),'user.a:s0'],['cesium',space,'user.a:s1']]
  for(const xs of others) assert.notEqual(lib.scopedSessionId(...xs),id)
  assert.equal(lib.isControlSessionId(id),true);assert.equal(lib.isControlSessionId('ctl-any'),false)
  for(const v of [undefined,'','a/b',' '.repeat(3),'x'.repeat(257)])assert.throws(()=>lib.scopedSessionId('cesium',space,v),check(400))
  assert.throws(()=>lib.scopedSessionId('cesium','default','a'),check(503))
})
test('live http denials, no legacy fallback, malformed and oversized replies fail closed',async()=>{
  await assert.rejects(lib.authorizeControlKey(null,'cesium',key),check(503))
  await assert.rejects(lib.authorizeControlKey(conf(),'cesium','old-style'),check(401))
  for(const [status,body,expect] of [[401,'anything',401],[403,'anything',403],[503,key,503],[204,'',503],[200,'{}',503],[200,'not-json',503],[200,'{"spaceId":"default"}',503],[200,'x'.repeat(4097),503]]) {
    reply=res=>{res.statusCode=status;res.end(body)};await assert.rejects(lib.authorizeControlKey(conf(),'cesium',key),check(expect))
  }
  reply=res=>{res.write('x'.repeat(3000));res.end('x'.repeat(3000))}
  await assert.rejects(lib.authorizeControlKey(conf(),'cesium',key),check(503))
  reply=res=>{res.statusCode=307;res.setHeader('Location',otherUrl);res.end()}
  await assert.rejects(lib.authorizeControlKey(conf(),'cesium',key),check(503));assert.equal(redirected,0)
})
test('timeout covers a response that sent HTTP headers but did not finish the body',async()=>{
  reply=res=>{res.writeHead(200);res.write('{"spaceId":')}
  const started=Date.now()
  await assert.rejects(lib.authorizeControlKey(conf(),'openlayers',key),check(503))
  assert.ok(Date.now()-started<6500)
})
test('ticket ownership, expiry, separate instances, monotonic replacement and bounded watermarks',()=>{
  let now=10000;const tickets=new lib.ViewerTickets({now:()=>now,maxSessions:1})
  const old=tickets.issue('alpha',86400000), current=tickets.issue('alpha',1000)
  const other=tickets.issue('beta')
  assert.equal(tickets.verify('alpha',old),true);assert.equal(tickets.verify('beta',old),false)
  assert.equal(new lib.ViewerTickets({now:()=>now}).verify('alpha',old),false)
  assert.equal(tickets.verify('alpha',old.slice(0,-1)+'!'),false)
  assert.equal(tickets.admit('alpha',old),true);assert.equal(tickets.admit('alpha',current),true)
  assert.equal(tickets.verify('alpha',old),false);assert.equal(tickets.admit('alpha',old),false)
  assert.equal(tickets.admit('alpha',current),true);assert.equal(tickets.admit('beta',other),false)
  now+=1000;assert.equal(tickets.verify('alpha',current),false);assert.equal(tickets.verify('alpha',old),false)
  now+=86400000;assert.equal(tickets.admit('beta',tickets.issue('beta')),true)
})
test('ACK with matching connection required; duplicates, capacity, race, timeout and shutdown preserve visibility',async()=>{
  const a={},b={},p=new lib.PendingAcks(1)
  const one=p.request('id',a,250,()=>{},()=>new Error('timed out'))
  assert.equal(p.size,1);assert.equal(p.settle('id',b,{ok:true,value:'stale'}),false)
  await assert.rejects(p.request('id',a,250,()=>{},()=>new Error('t')),/Too many pending/)
  assert.equal(p.settle('id',a,{ok:true,value:123}),true);assert.equal(await one,123);assert.equal(p.size,0)
  assert.equal(p.settle('id',a,{ok:true,value:456}),false)
  assert.equal(await p.request('sync',a,250,()=>p.settle('sync',a,{ok:true,value:88}),()=>new Error('t')),88)
  const old=p.request('old',a,250,()=>{},()=>new Error('t'));assert.equal(p.rejectClient(a,new Error('replaced')),1);await assert.rejects(old,/replaced/)
  const next=p.request('next',b,250,()=>{},()=>new Error('t'));assert.equal(p.settle('next',a,{ok:true,value:123}),false);p.clear(new Error('closed'));await assert.rejects(next,/closed/)
  await assert.rejects(p.request('fail',b,250,()=>{throw new Error('send failed')},()=>new Error('t')),/send failed/)
  const timeout=p.request('slow',b,8,()=>{},()=>new Error('expected timeout'));await assert.rejects(timeout,/expected timeout/);assert.equal(p.size,0)
  assert.equal(lib.shouldReconnectViewer(4001),false);assert.equal(lib.shouldReconnectViewer(1008),false);assert.equal(lib.shouldReconnectViewer(1006),true)
})
test('snapshots standalone: deterministic sync, browser only, detect drift, refuse handwritten replacement',async()=>{
  const vendor=join(dir,'standalone','vendor');const cli=join(root,'scripts/sync-consumer.mjs')
  const run=(...args)=>execFileSync(process.execPath,[cli,...args],{encoding:'utf8'})
  run(vendor);run('--check',vendor)
  const src=await readFile(join(vendor,'mcp-map-connection.ts'),'utf8');assert.match(src,/^\/\/ GENERATED from @local/)
  await writeFile(join(vendor,'mcp-map-connection.ts'),src+'// drift\n')
  assert.notEqual(spawnSync(process.execPath,[cli,'--check',vendor]).status,0)
  run(vendor);assert.equal(await readFile(join(vendor,'mcp-map-connection.ts'),'utf8'),src)
  const browser=join(dir,'viewer-vendor');await mkdir(browser);run('--browser',browser);await assert.rejects(readFile(join(browser,'mcp-map-connection.ts')))
  await writeFile(join(browser,'map-connection-policy.ts'),'// mine')
  assert.notEqual(spawnSync(process.execPath,[cli,'--browser',browser]).status,0)
  assert.equal(await readFile(join(browser,'map-connection-policy.ts'),'utf8'),'// mine')
})
