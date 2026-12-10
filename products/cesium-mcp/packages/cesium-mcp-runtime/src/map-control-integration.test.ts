import { createServer, type Server } from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { createRuntimeHttpServer } from './index.js'
import { createNetworkPolicy } from './network-policy.js'

const A = 'mcpctl_fixture_a', B = 'mcpctl_fixture_b', adapter = 'fixture-adapter', local = 'fixture-service'
const version = '2026-07-28'
const headers = (token:string) => ({ authorization:'Bearer ' + token })
const revoked = new Set<string>()
let heartbeat: Record<string, unknown> | undefined
const managedSpace='33333333-3333-4333-8333-333333333333', keyId='44444444-4444-4444-8444-444444444444'
const control = createServer(async (req,res) => {
  if (req.method === 'GET' && req.url === '/api/control/v1/default-layers/cesium' && req.headers.authorization === 'Bearer ' + adapter) {
    res.end(JSON.stringify({revision:2,tree:{product:'cesium',schemaVersion:1,nodes:[]}})); return
  }
  if (req.method !== 'POST' || req.headers.authorization !== 'Bearer ' + adapter) {
    res.writeHead(401).end(); return
  }
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  const body = JSON.parse(Buffer.concat(chunks).toString())
  const { product, apiKey } = body
  if (req.url === '/api/control/v1/heartbeat') {heartbeat=body;res.end('{"ok":true}');return}
  if (req.url === '/api/control/v1/introspect') {
    res.end(JSON.stringify({active:product==='cesium' && body.keyId===keyId && body.spaceId===managedSpace && !revoked.has('mcpctl_lifecycle')}));return
  }
  if (req.url !== '/api/control/v1/authorize') return void res.writeHead(404).end()
  if (product !== 'cesium' || revoked.has(apiKey)) { res.writeHead(403).end(); return }
  if (apiKey === 'mcpctl_lifecycle') return void res.end(JSON.stringify({spaceId:managedSpace,keyId}))
  if (apiKey === 'mcpctl_unavailable') { res.writeHead(503).end(); return }
  if (apiKey === 'mcpctl_bad-reply') { res.end('{}'); return }
  if (apiKey === 'mcpctl_runtime_identity') { res.writeHead(401).end(); return }
  if (apiKey !== A && apiKey !== B) { res.writeHead(403).end(); return }
  res.end(JSON.stringify({ spaceId: apiKey === A ? '12345678-aaaa-4321-8123-0123456789ab' : '87654321-bbbb-4321-8123-0123456789ab' }))
})
async function listen(server:Server) {
  await new Promise<void>(r => server.listen(0,'127.0.0.1',r))
  return 'http://127.0.0.1:' + (server.address() as {port:number}).port
}
const sockets = new Set<WebSocket>()
let runtime: Server, base: string
async function rpc(key:string, session:string|undefined, name='listSessions', arg:Record<string,unknown>={}, query='') {
  const resource = name === 'ui://cesium/viewer', method = resource ? 'resources/read' : 'tools/call'
  const res = await fetch(base + '/mcp' + query, {method:'POST', headers:{
    ...headers(key), accept:'application/json, text/event-stream', 'content-type':'application/json',
    'Mcp-Method':method,'Mcp-Name':name,'MCP-Protocol-Version':version,
    ...(session ? {'X-Cesium-Session-Id':session} : {}),
  }, body:JSON.stringify({jsonrpc:'2.0',id:1,method,params:{
    ...(resource ? {uri:name}: {name,arguments:arg}),
    _meta:{'io.modelcontextprotocol/protocolVersion':version,
      'io.modelcontextprotocol/clientInfo':{name:'control-contract',version:'1'},'io.modelcontextprotocol/clientCapabilities':{}},
  }})})
  const text = await res.text()
  const data = text.split(/\r?\n/).find(line=>line.startsWith('data:'))
  return {status:res.status, body:JSON.parse(data ? data.slice(5) : text || '{}')}
}
async function viewer(key:string) {
  const {status,body} = await rpc(key,'same-thread','ui://cesium/viewer')
  expect(status).toBe(200)
  const html: string = body.result.contents[0].text
  for (const secret of [key,adapter,local]) expect(html).not.toContain(secret)
  const id = /var SESSION_ID = "([^"]+)"/.exec(html)![1]!
  const ticket = /var PARENT_TOKEN = "([^"]+)"/.exec(html)![1]!
  expect(id).toMatch(/^ctl-[a-f0-9]{40}$/)
  return { id,ticket }
}
async function connect(id:string,ticket:string) {
  const ws = new WebSocket(base.replace('http:', 'ws:') + '/?session=' + id, ['cesium-mcp', 'cesium-token.' + Buffer.from(ticket).toString('base64url')])
  sockets.add(ws)
  ws.on('message', raw => {
    const m = JSON.parse(raw.toString())
    if (m.id && m.method) ws.send(JSON.stringify({id:m.id,result:{success:true}}))
  })
  await new Promise<void>((resolve,reject) => {ws.once('open',resolve);ws.once('error',reject)})
  return ws
}
const status = (key:string) => fetch(base + '/api/control/v1/status', {headers:headers(key)})
beforeAll(async () => {
  const url = await listen(control)
  runtime = createRuntimeHttpServer(createNetworkPolicy({CESIUM_AUTH_TOKEN:local, MCP_CONTROL_URL:url,MCP_CONTROL_ADAPTER_TOKEN:adapter}))
  base = await listen(runtime)
})
afterAll(async () => {
  for (const ws of sockets) if(ws.readyState === WebSocket.OPEN) ws.terminate()
  await Promise.all([runtime,control].map(server => new Promise<void>(r=>server.close(()=>r()))))
})

describe('shared control-plane ingress (real HTTP, MCP and WebSocket)', () => {
  it('requires distinct operator credentials and complete opt-in even on loopback', () => {
    expect(()=>createNetworkPolicy({MCP_CONTROL_URL:'http://localhost'})).toThrow()
    expect(()=>createNetworkPolicy({MCP_CONTROL_URL:'http://localhost',MCP_CONTROL_ADAPTER_TOKEN:adapter})).toThrow()
    expect(()=>createNetworkPolicy({CESIUM_AUTH_TOKEN:adapter,MCP_CONTROL_URL:'http://localhost',MCP_CONTROL_ADAPTER_TOKEN:adapter})).toThrow()
  })
  it('does not fall back on a missing/ambiguous external session, denial, unavailability, invalid reply or revoked key', async () => {
    expect((await rpc(A,undefined)).status).toBe(400)
    expect((await rpc(A,'same-thread','listSessions',{},'?session=elsewhere')).status).toBe(400)
    expect((await rpc('mcpctl_unknown','same-thread')).status).toBe(403)
    // The control plane rejected our Runtime adapter bearer: an operator fault, not a user credential.
    expect((await rpc('mcpctl_runtime_identity','same-thread')).status).toBe(503)
    for (const key of ['mcpctl_unavailable','mcpctl_bad-reply']) expect((await rpc(key,'same-thread')).status).toBe(503)
    revoked.add(B)
    try {expect((await rpc(B,'same-thread')).status).toBe(403)} finally {revoked.delete(B)}
  })
  it('serves only the active, correctly scoped managed Cesium Viewer; standalone sessions cannot see that catalog', async () => {
    const a = await viewer(A), b = await viewer(B)
    const read = (id:string, token:string) => fetch(base + '/api/default-layers?session=' + id, {headers:headers(token)})
    expect(await (await read(a.id,a.ticket)).json()).toEqual({revision:2,tree:{product:'cesium',schemaVersion:1,nodes:[]}})
    for (const t of [A,adapter,local,b.ticket]) expect((await read(a.id,t)).status).toBe(401)
    expect((await read('legacy',local)).status).toBe(403)
    const wrong = await fetch(base + '/api/default-layers?session=' + a.id, {headers:{...headers(a.ticket),'X-Cesium-Session-Id':b.id}})
    expect(wrong.status).toBe(400)
  })
  it('reports aggregate heartbeat; disabling a grant rejects new Viewer HTTP/WS and closes the active Viewer', async () => {
    expect(Object.keys(heartbeat ?? {}).sort()).toEqual(['inFlightRequests','instanceId','mcpSessions','product','viewerConnected','viewerReady'].sort())
    expect(heartbeat).toMatchObject({product:'cesium',mcpSessions:0,viewerConnected:0,viewerReady:0,inFlightRequests:0})
    const key='mcpctl_lifecycle', binding=await viewer(key), socket=await connect(binding.id,binding.ticket)
    const closed=new Promise<number>(resolve=>socket.once('close',resolve))
    revoked.add(key)
    try {
      expect((await rpc(key,'same-thread')).status).toBe(403)
      const path='/api/sessions/'+binding.id+'/checkpoints?session='+binding.id
      expect((await fetch(base+path,{headers:headers(binding.ticket)})).status).toBe(401)
      expect(await closed).toBe(1008)
      await expect(connect(binding.id,binding.ticket)).rejects.toThrow('401')
    } finally { revoked.delete(key);socket.terminate() }
  })
  it('isolates two spaces with the same external ID, protects reconnect and exposes only readiness counts', async () => {
    for(const key of [local,A,'wrong']) expect((await status(key)).status).toBe(401)
    const a = await viewer(A), b = await viewer(B)
    expect(a.id).not.toBe(b.id)
    const list = await rpc(A,undefined,'listSessions',{},'?session=same-thread')
    expect(JSON.parse(list.body.result.content[0].text)).toEqual([{sessionId:a.id,connected:false,isDefault:false}])
    await expect(connect(b.id,a.ticket)).rejects.toThrow('401')
    await expect(connect(a.id,local)).rejects.toThrow('401')
    const old = await connect(a.id,a.ticket)
    const fresh = await viewer(A)
    expect(fresh.id).toBe(a.id)
    const closeCode = new Promise<number>(r=>old.once('close',r))
    await connect(a.id,fresh.ticket)
    expect(await closeCode).toBe(4001)
    await expect(connect(a.id,a.ticket)).rejects.toThrow('401')
    const path = '/api/sessions/' + a.id + '/checkpoints?session=' + a.id
    for (const token of [b.ticket,A,local,a.ticket]) {
      expect((await fetch(base + path, {headers:headers(token)})).status).toBe(401)
    }
    expect((await fetch(base + path, {headers:headers(fresh.ticket)})).status).toBe(200)
    expect(await (await status(adapter)).json()).toEqual({product:'cesium',viewerConnected:1,viewerReady:1})
    expect(JSON.parse((await rpc(B,'same-thread')).body.result.content[0].text)[0]).toMatchObject({sessionId:b.id,connected:false})
    expect(JSON.parse((await rpc(local,undefined)).body.result.content[0].text)).toEqual([])
    expect((await rpc(local,a.id)).status).toBe(403)
    expect((await rpc(B,'same-thread','flyTo',{longitude:10,latitude:10,sessionId:a.id})).body.result.isError).toBe(true)
    const isolated = await rpc(B,'same-thread','getMapContext')
    expect(isolated.body.result.content[0].text).not.toContain(a.id)
    const legacy = await rpc(local,'same-thread','getMapContext')
    expect(legacy.body.result.content[0].text).not.toContain(a.id)
    expect(legacy.body.result.content[0].text).toContain('same-thread')
  })
})
