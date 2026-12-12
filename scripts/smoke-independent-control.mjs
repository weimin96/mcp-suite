// Cross-process black-box acceptance. Never uses an external database, credentials, or product ports.
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { randomUUID, randomBytes, createHash } from 'node:crypto'
import { mkdtemp, writeFile, rm, access, open } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { WebSocket } from 'ws'

const root = fileURLToPath(new URL('../', import.meta.url))
const entry = {
  control: 'apps/control-plane/dist/main.js', migrate: 'apps/control-plane/dist/migrate.js', exporter:'apps/control-plane/dist/export.js',
  modra: 'products/modra/apps/server/dist/index.js', cesium: 'products/cesium-mcp/packages/cesium-mcp-runtime/dist/cli.js',
  openlayers: 'products/openlayers-mcp/apps/runtime/dist/cli.js', kernel: 'products/modra/crates/modra-kernel/target/release/modra-kernel'
}
for (const f of Object.values(entry)) await access(join(root, f)).catch(() => { throw Error('Build required before smoke: ' + f) })
const dir = await mkdtemp(join(tmpdir(),'mcp-control-e2e-'))
const processEnv = {PATH:process.env.PATH, LANG:'C', LC_ALL:'C', HOME:dir, TMPDIR:dir}
const children = new Map(), active = new Set()
const products = ['modra','cesium','openlayers']
const secret = () => randomBytes(32).toString('base64url')
const token = Object.fromEntries(['admin',...products].map(x => [x,secret()]))
const safe = async (label, run) => { await run(); console.log('PASS ' + label) }
const host = '127.0.0.1'
async function ports(n) {
  const servers = []
  try {
    for (let i=0;i<n;i++) {
      const server=createServer()
      await new Promise((res,rej)=>server.once('error',rej).listen(0,host,res))
      servers.push(server)
    }
    return servers.map(s=>s.address().port)
  } finally { await Promise.all(servers.map(s=>new Promise(r=>s.close(r)))) }
}
function start(name, exe, args, env) {
  const p=spawn(exe,args,{cwd:root,env:{...processEnv,...env},stdio:['ignore','ignore','pipe']})
  let log=''
  p.stderr.on('data',b=>{log=(log+b).slice(-2400)})
  p.once('error',()=>{})
  p.done=new Promise(r=>p.once('close',()=>{active.delete(p);r()}))
  // Restrict diagnostics to temp fixture processes; redact all generated credentials.
  p.diagnostic=()=>log.replace(/(?:mcpctl_|modra_sk_)[A-Za-z0-9_-]+/g,'[redacted]').split(/\r?\n/).slice(-4).join(' ')
  children.set(name,p);active.add(p)
  return p
}
async function stop(p) {
  if (!p||!active.has(p)) return
  p.kill('SIGTERM')
  const kill=setTimeout(()=>{if(active.has(p))p.kill('SIGKILL')},4000)
  try{await p.done}finally{clearTimeout(kill)}
}
async function wait(label, check, ms=16000, child) {
  const until=Date.now()+ms
  while(Date.now()<until) {
    if(child&&!active.has(child)) throw Error(label+' process exited: '+child.diagnostic())
    try{if(await check()) return}catch{}
    await sleep(180)
  }
  throw Error(label+' did not reach expected state'+(child?' ('+child.diagnostic()+')':''))
}
const signalController=new AbortController()
for (const sig of ['SIGINT','SIGTERM']) process.once(sig,()=>{signalController.abort();for(const child of active)child.kill('SIGTERM')})
const fetchLocal=(url,options={})=>fetch(url,{...options,redirect:'error',signal:AbortSignal.any([AbortSignal.timeout(5500),signalController.signal])})
const get=(url,bearer)=>fetchLocal(url,{headers:bearer?{authorization:'Bearer '+bearer}:{}})
function request(url,method,body,key){return fetchLocal(url,{method,headers:{...(key?{authorization:'Bearer '+key}:{}),'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})})}
async function body(r,code,label){assert.equal(r.status,code,label+' status '+r.status);return r.json()}
const [controlPort,modraPort,cesiumPort,cesiumWs,olPort] = await ports(5)
const base=p=>'http://'+host+':'+p
const cp=base(controlPort),address={modra:base(modraPort),cesium:base(cesiumPort),openlayers:base(olPort)}
const storage = {MCP_CONTROL_SQLITE_PATH:join(dir,'control.sqlite')}
const cesiumServiceToken=secret()
const controlEnv={...storage,MCP_CONTROL_PLUGIN_MASTER_KEY:randomBytes(32).toString('hex'),...Object.fromEntries(products.map(p=>['MCP_PLUGIN_'+p.toUpperCase()+'_MCP_URL',address[p]+'/mcp'])),MCP_CONTROL_HOST:host,MCP_CONTROL_PORT:String(controlPort),...Object.fromEntries(Object.entries(token).map(([k,v])=>['MCP_CONTROL_'+k.toUpperCase()+'_TOKEN',v]))}
const runtimeCfg=product=>({MCP_CONTROL_URL:cp,MCP_CONTROL_ADAPTER_TOKEN:token[product]})
const auth=(product,key)=>request(cp+'/api/control/v1/authorize','POST',{product,apiKey:key},token[product])
const admin=(suffix,method='GET',data)=>request(cp+'/api/admin/'+suffix,method,data,token.admin)
const monitor=async()=> (await body(await admin('monitor'),200,'monitor')).runtimes
const bootControl=async()=>{
  const proc=start('control',process.execPath,[entry.control],controlEnv)
  await wait('control readyz',async()=> (await (await get(cp+'/readyz')).json()).ok===true,16000,proc)
}
const bootModra=async()=>{
  const proc=start('modra',process.execPath,[entry.modra],{...runtimeCfg('modra'),MCP_CONTROL_PUBLIC_URL:cp,
    PORT:String(modraPort),HOST:host,MODRA_PROJECT_ROOT:join(dir,'projects'),MODRA_API_KEYS_FILE:join(dir,'never-create-registry.json'),
    MODRA_KERNEL_BIN:join(root,entry.kernel),MODRA_WORKERS:'1',MODRA_SESSION_SECRET:secret()})
  await wait('Modra remote-managed /api/health',async()=> (await (await get(address.modra+'/api/health')).json()).management==='central',16000,proc)
}
async function rpc(product,key,method,params={}) {
  const version=product==='cesium'?'2026-07-28':'2025-11-25'
  const headers={authorization:'Bearer '+key,accept:'application/json, text/event-stream','content-type':'application/json','mcp-protocol-version':version,
    ...(product==='cesium'?{'Mcp-Method':method,'X-Cesium-Session-Id':'fixture-session',...(params.uri?{'Mcp-Name':params.uri}:{})}:{})}
  if(product==='cesium')params={...params,_meta:{'io.modelcontextprotocol/protocolVersion':version,'io.modelcontextprotocol/clientInfo':{name:'suite-smoke',version:'1'},'io.modelcontextprotocol/clientCapabilities':{}}}
  return fetchLocal(address[product]+'/mcp'+(product==='openlayers'?'?sessionId=fixture-session':''),{method:'POST',headers,body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})})
}
const parseRpc=text=>JSON.parse(text.match(/^data:\s*(.*)$/m)?.[1]??text)
async function bindViewer(product,key){
  const cesium=product==='cesium',uri=cesium?'ui://cesium/viewer':'ui://openlayers/map-viewer'
  const reply=await rpc(product,key,'resources/read',{uri});assert.equal(reply.status,200,product+' resource status')
  const html=parseRpc(await reply.text()).result.contents[0].text
  let session,ticket,wsUrl,protocols
  if(cesium){
    session=html.match(/var SESSION_ID = "([^"]+)"/)?.[1]
    ticket=html.match(/var PARENT_TOKEN = "([^"]+)"/)?.[1]
    assert.ok(ticket,product+' ticket')
    wsUrl='ws://'+host+':'+cesiumWs+'/?session='+session;protocols=['cesium-mcp','cesium-token.'+Buffer.from(ticket).toString('base64url')]
  }else{
    const embedded=new URL(html.match(/src="([^"]+)"/)?.[1])
    session=embedded.searchParams.get('sessionId');ticket=new URLSearchParams(embedded.hash.slice(1)).get('ticket');assert.ok(ticket,product+' ticket')
    wsUrl='ws://'+host+':'+olPort+'/viewer?sessionId='+session;protocols=['openlayers-mcp','ticket.'+ticket]
  }
  assert.ok(/^ctl-[0-9a-f]{40}$/.test(session),product+' scoped session')
  const connect=()=>new WebSocket(wsUrl,protocols,{handshakeTimeout:4000,headers:{Origin:address[product]}})
  const live=connect();live.on('error',()=>{})
  live.on('message',raw=>{if(cesium){const m=JSON.parse(raw.toString());if(m.id&&m.method)live.send(JSON.stringify({id:m.id,result:{success:true}}))}})
  await new Promise((yes,no)=>{live.once('open',yes);live.once('error',()=>no(Error(product+' valid Viewer handshake rejected')))})
  if(!cesium)live.send(JSON.stringify({type:'ready',sessionId:session,engine:'openlayers',protocolVersion:1}))
  let closeCode
  live.once('close',code=>{closeCode=code})
  return {waitClosed:async()=>{await wait(product+' live Viewer revocation',()=>closeCode!==undefined,22000);assert.equal(closeCode,1008,product+' Viewer closed by policy')},
    denied:async()=>{const ws=connect();ws.on('error',()=>{});try{
      const status=await new Promise((yes,no)=>{ws.once('open',()=>no(Error(product+' reaccepted revoked ticket')));ws.once('unexpected-response',(req,response)=>{response.resume();yes(response.statusCode);req.destroy()});ws.once('error',()=>no(Error(product+' reconnect failed without HTTP denial')))})
      assert.equal(status,401,product+' reconnect unauthorized')
    }finally{ws.terminate()}},
    dispose:()=>live.terminate()}
}
const checkProducts=async(key,expected,subset=products)=>{
  for(const product of subset){
    const yes=expected.includes(product)
    const resp=await rpc(product,key,'tools/list')
    const text=await resp.text()
    if(!yes){assert.ok([401,403].includes(resp.status),product+' must reject key, actual '+resp.status);continue}
    assert.equal(resp.status,200,product+' tools/list HTTP status')
    const msg=parseRpc(text)
    assert.ok(!msg.error&&msg.result?.tools?.some(t=>typeof t.name==='string'&&t.name.length>0),product+' must list actual tools')
  }
}
try{
  const oldKey='modra_sk_'+secret(),oldId=randomUUID(),oldSpace=randomUUID(),snapshot=join(dir,'v1.json')
  await writeFile(snapshot,JSON.stringify({version:1,keys:[{id:oldId,name:'Synthetic migration',keyHash:createHash('sha256').update(oldKey).digest('hex'),keyHint:'modra_sk_••••'+oldKey.slice(-4),spaceId:oldSpace,enabled:true,createdAt:new Date().toISOString()}]}),{mode:0o600})
  execFileSync(process.execPath,[entry.migrate,snapshot,'--apply'],{cwd:root,env:{...processEnv,...storage},stdio:'pipe',timeout:12000})
  await bootControl()
  await safe('standalone UI, DB readiness and admin gate',async()=>{
    const disk=await open(storage.MCP_CONTROL_SQLITE_PATH,'r')
    try{const header=Buffer.alloc(16);await disk.read(header,0,16,0);assert.equal(header.toString('ascii'),'SQLite format 3\0')}finally{await disk.close()}
    const page=await get(cp+'/admin');assert.equal(page.status,200);assert.match(await page.text(),/<script[^>]+src=/i)
    assert.equal((await get(cp+'/api/admin/keys')).status,401)
    const keys=await body(await admin('keys'),200,'admin keys');assert.ok(keys.some(row=>row.id===oldId))
    assert.ok(keys.every(row=>!('keyHash'in row)&&!('key'in row)))
  })
  await bootModra()
  const cm=start('cesium',process.execPath,[entry.cesium,'--transport','http','--port',String(cesiumPort)],{...runtimeCfg('cesium'),CESIUM_HOST:host,CESIUM_WS_PORT:String(cesiumWs),CESIUM_AUTH_TOKEN:cesiumServiceToken,CESIUM_STATE_DIR:join(dir,'cesium')})
  const ol=start('openlayers',process.execPath,[entry.openlayers],{...runtimeCfg('openlayers'),OPENLAYERS_HOST:host,OPENLAYERS_RUNTIME_PORT:String(olPort),OPENLAYERS_AUTH_TOKEN:secret(),OPENLAYERS_VIEWER_ORIGIN:address.openlayers,OPENLAYERS_SERVE_VIEWER:'false'})
  await wait('Cesium runtime',async()=> (await get(base(cesiumWs)+'/api/control/v1/status',token.cesium)).status===200,16000,cm)
  await wait('OpenLayers runtime',async()=> (await get(address.openlayers+'/api/control/v1/status',token.openlayers)).status===200,16000,ol)
  let all,rotated,scope,fixture,legacyReplacement
  await safe('Modra managed mode cannot create local keys or a second registry',async()=>{
    assert.equal((await request(address.modra+'/api/admin/keys','POST',{name:'second writer',grants:products},token.admin)).status,410)
    await assert.rejects(access(join(dir,'never-create-registry.json')),{code:'ENOENT'})
  })
  await safe('migrated v1 Key keeps Space ID, remains Modra-only',async()=>{
    assert.deepEqual(await body(await auth('modra',oldKey),200,'legacy auth'),{keyId:oldId,spaceId:oldSpace})
    await checkProducts(oldKey,['modra'])
    fixture=await body(await request(address.modra+'/api/projects','POST',{name:'Smoke migration'},oldKey),201,'create Modra project')
    assert.ok(fixture.id)
    const replacement=await body(await admin('keys/'+oldId+'/rotate','POST'),200,'legacy rotation')
    legacyReplacement=replacement.key
    const grant=await body(await auth('modra',replacement.key),200,'legacy replacement');assert.equal(grant.spaceId,oldSpace)
    assert.equal((await body(await get(address.modra+'/api/projects/'+fixture.id,replacement.key),200,'retained Modra model')).id,fixture.id)
  })
  await safe('three real MCP tool lists; product scope enforced',async()=>{
    all=await body(await admin('keys','POST',{name:'all',grants:products}),201,'all scopes')
    scope=await body(await admin('keys','POST',{name:'cesium only',grants:['cesium']}),201,'single scope')
    await checkProducts(all.key,products);await checkProducts(scope.key,['cesium'])
    const list=await body(await get(address.modra+'/api/projects',all.key),200,'other space');assert.ok(!list.some(x=>x.id===fixture.id))
  })
  await safe('three real products registered and ready through plugin platform',async()=>{
    for(const p of products){
      const appUrl=p==='cesium'?base(cesiumWs):address[p]
      const healthUrl=p==='cesium'?appUrl+'/api/status':address[p]+(p==='modra'?'/api/health':'/health')
      await body(await admin('plugins','POST',{schemaVersion:1,id:'product.'+p,name:p,version:'1.0.0',capabilities:['mcp','app'],runtime:{kind:'remote',url:address[p]+'/mcp',appUrl,healthUrl},...(p==='cesium'?{config:[{key:'MCP_UPSTREAM_TOKEN',type:'secret',required:true}]}:{})}),201,p+' register')
      if(p==='cesium')await body(await admin('plugins/product.cesium/config','PUT',{values:{MCP_UPSTREAM_TOKEN:cesiumServiceToken}}),200,'cesium probe credential')
      await body(await admin('plugins/product.'+p+'/desired-state','PUT',{desiredState:'enabled'}),200,p+' enable')
    }
    try{await wait('plugin runtimes ready',async()=>{const rows=await body(await admin('plugins'),200,'plugin list');return products.every(p=>rows.some(r=>r.manifest.id==='product.'+p&&r.observedState==='ready'))},12000)}catch(error){console.error((await body(await admin('plugins'),200,'plugin list')).map(r=>[r.manifest.id,r.observedState,r.lastError]));throw error}
    for(const p of products){
      const row=await body(await admin('plugins/product.'+p+'/application'),200,p+' app entry')
      assert.equal(new URL(row.url).origin,p==='cesium'?base(cesiumWs):address[p])
    }
    for(const p of products){
      const version=p==='cesium'?'2026-07-28':'2025-11-25'
      const endpoint=cp+'/mcp/product.'+p+(p==='openlayers'?'?sessionId=plugin-smoke':'')
      const headers={authorization:'Bearer '+all.key,accept:'application/json, text/event-stream','content-type':'application/json','mcp-protocol-version':version}
      const post=(method,params={},id=1)=>fetchLocal(endpoint,{method:'POST',headers,body:JSON.stringify({jsonrpc:'2.0',...(id===null?{}:{id}),method,params})})
      let params={}
      if(p==='cesium'){
        headers['X-Cesium-Session-Id']='plugin-smoke'
        params={_meta:{'io.modelcontextprotocol/protocolVersion':version,'io.modelcontextprotocol/clientInfo':{name:'suite-smoke',version:'1'},'io.modelcontextprotocol/clientCapabilities':{}}}
      }else{
        const init=await post('initialize',{protocolVersion:version,capabilities:{},clientInfo:{name:'suite-smoke',version:'1'}})
        assert.equal(init.status,200,p+' gateway initialize')
        headers['mcp-session-id']=init.headers.get('mcp-session-id')
        assert.ok(headers['mcp-session-id'],p+' gateway session')
        await init.text()
        const notice=await post('notifications/initialized',{},null)
        assert.ok(notice.ok,p+' gateway initialized notification')
        await notice.text()
      }
      const result=await post('tools/list',params)
      assert.equal(result.status,200,p+' gateway tools/list')
      assert.ok(parseRpc(await result.text()).result?.tools?.length,p+' gateway tool definitions')
    }
  })
  await safe('three runtimes reported live heartbeats independently',async()=>{
    await wait('all heartbeats',async()=>{const rows=await monitor();return products.every(p=>rows.some(r=>r.product===p&&r.state==='reachable'&&r.instances?.length===1))},25000)
  })
  await safe('product shutdown cannot take down map authorization',async()=>{
    await stop(children.get('modra'))
    for(const p of ['cesium','openlayers']){const g=await body(await auth(p,all.key),200,'authorize while Modra offline');assert.ok(g.spaceId)}
    // Exercise both map DATA planes, not just the central authorize endpoint.
    await checkProducts(all.key,['cesium','openlayers'],['cesium','openlayers'])
    await wait('expired Modra heartbeat',async()=>{const r=await monitor();return r.some(v=>v.product==='modra'&&v.state==='unavailable'&&!v.instances.length)&&['cesium','openlayers'].every(p=>r.some(v=>v.product===p&&v.state==='reachable'))},39500)
    await bootModra()
  })
  await safe('rotation keeps Space ID, rejects old key on three products',async()=>{
    const before=await body(await auth('cesium',all.key),200,'before rotate')
    rotated=await body(await admin('keys/'+all.record.id+'/rotate','POST'),200,'rotate all')
    for(const p of products){const after=await body(await auth(p,rotated.key),200,p);assert.equal(after.spaceId,before.spaceId);assert.notEqual(after.keyId,before.keyId)}
    await checkProducts(all.key,[]);await checkProducts(rotated.key,products)
  })
  await safe('authority restart retains keys and denies requests during outage',async()=>{
    await stop(children.get('control'))
    for(const p of products){
      const path=p==='modra'?'/api/projects':p==='openlayers'?'/mcp?sessionId=fixture-session':'/mcp'
      const args=p==='modra'?{}:{method:'POST',body:'{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'}
      const r=await fetchLocal(address[p]+path,{...args,headers:{authorization:'Bearer '+rotated.key,'content-type':'application/json',accept:'application/json, text/event-stream','X-Cesium-Session-Id':'fixture-session'}})
      assert.equal(r.status,503,p+' must not fall back')
    }
    await bootControl();await checkProducts(rotated.key,products)
  })
  await safe('revocation closes both live Viewers, denies reconnect and survives authority restart',async()=>{
    const sockets=[]
    try{
      for(const p of ['cesium','openlayers'])sockets.push(await bindViewer(p,rotated.key))
      assert.equal((await body(await admin('keys/'+rotated.record.id,'DELETE'),200,'disable')).enabled,false)
      await checkProducts(rotated.key,[])
      await Promise.all(sockets.map(socket=>socket.denied()));await Promise.all(sockets.map(socket=>socket.waitClosed()))
    }finally{for(const socket of sockets)socket.dispose()}
    await stop(children.get('control'));await bootControl();await checkProducts(rotated.key,[])
    await checkProducts(scope.key,['cesium'])
  })
  await safe('frozen export opens in standalone Modra without losing model or reviving keys',async()=>{
    const snapshot=join(dir,'rollback.json')
    execFileSync(process.execPath,[entry.exporter,'--freeze-and-export',snapshot],{env:{...processEnv,...storage},cwd:root,stdio:'pipe',timeout:12000})
    assert.equal((await admin('keys','POST',{name:'frozen',grants:['modra']})).status,409,'unexpected writable registry after freeze')
    for(const name of ['modra','cesium','openlayers','control'])await stop(children.get(name))
    const standalone=start('modra',process.execPath,[entry.modra],{PORT:String(modraPort),HOST:host,
      MODRA_PROJECT_ROOT:join(dir,'projects'),MODRA_API_KEYS_FILE:snapshot,MODRA_KERNEL_BIN:join(root,entry.kernel),MODRA_WORKERS:'1',MODRA_ADMIN_TOKEN:secret()})
    await wait('standalone Modra restart',async()=> (await (await get(address.modra+'/api/health')).json()).management==='local',16000,standalone)
    assert.equal((await body(await get(address.modra+'/api/projects/'+fixture.id,legacyReplacement),200,'retained rollback model')).id,fixture.id)
    assert.ok([401,403].includes((await get(address.modra+'/api/projects',rotated.key)).status),'disabled key must stay disabled after rollback')
  })
} finally {
  for(const p of ['modra','cesium','openlayers','control']) await stop(children.get(p))
  await rm(dir,{recursive:true,force:true})
}
