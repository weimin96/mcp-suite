import { createServer } from 'node:http'
import { once, on } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { WebSocket } from 'ws'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { RuntimeHandle } from './server.js'

const serviceKey = 'adapter-fixture-token'
const legacyKey = 'legacy-fixture-token'
const keyA = 'mcpctl_fixture_a'
const keyB = 'mcpctl_fixture_b'
const origin = 'http://127.0.0.1:5180'
const grants = new Map([
  [keyA, '11111111-1111-4111-8111-111111111111'],
  ['mcpctl_rotated_fixture_a', '11111111-1111-4111-8111-111111111111'],
  [keyB, '22222222-2222-4222-8222-222222222222'],
])

describe('OpenLayers control contract over HTTP/MCP and WebSocket', () => {
  let runtime: RuntimeHandle
  let fixtureEnv: NodeJS.ProcessEnv
  let id = 0
  let heartbeat: Record<string,unknown> | undefined
  let grantEnabled=true
  const managedSpace="33333333-3333-4333-8333-333333333333", keyId="44444444-4444-4444-8444-444444444444"
  const sockets = new Set<WebSocket>()
  let defaultReads=0, defaultStatus=200
  const releasedTree={schemaVersion:1,product:'openlayers',nodes:[{kind:'group',id:'map',name:'仅限授权',children:[]}]}
  const control = createServer(async (req, res) => {
    if(req.method==='GET' && req.url==='/api/control/v1/default-layers/openlayers' &&
       req.headers.authorization==='Bearer '+serviceKey) {
      defaultReads++;return void res.writeHead(defaultStatus).end(defaultStatus===200?JSON.stringify({revision:1,tree:releasedTree}):'')
    }
    if (req.method !== 'POST'
        || req.headers.authorization !== 'Bearer ' + serviceKey) {
      res.writeHead(401).end()
      return
    }
    const parts = []
    for await (const chunk of req) parts.push(chunk)
    const body = JSON.parse(Buffer.concat(parts).toString())
    const { product, apiKey } = body
    if (req.url === '/api/control/v1/heartbeat') {heartbeat=body;res.end('{"ok":true}');return}
    if (req.url === '/api/control/v1/introspect') {
      res.end(JSON.stringify({active:product==='openlayers' && body.keyId===keyId && body.spaceId===managedSpace && grantEnabled})); return
    }
    if (req.url !== '/api/control/v1/authorize') return void res.writeHead(404).end()
    if (apiKey === 'mcpctl_lifecycle') {
      if (!grantEnabled) return void res.writeHead(403).end()
      return void res.end(JSON.stringify({spaceId:managedSpace,keyId}))
    }
    if (product !== 'openlayers') return void res.writeHead(403).end()
    if (apiKey === 'mcpctl_outage') return void res.writeHead(503).end()
    if (apiKey === 'mcpctl_invalid_reply') return void res.end(JSON.stringify({ spaceId: 'not-a-uuid' }))
    if (apiKey === 'mcpctl_revoked') return void res.writeHead(403).end()
    if (apiKey === 'mcpctl_runtime_identity') return void res.writeHead(401).end()
    if (!grants.has(apiKey)) return void res.writeHead(403).end()
    res.end(JSON.stringify({ spaceId: grants.get(apiKey) }))
  })
  beforeAll(async () => {
    control.listen(0, '127.0.0.1')
    await once(control, 'listening')
    const addr = control.address()
    if (!addr || typeof addr === 'string') throw new Error('No loopback control')
    fixtureEnv = {
      OPENLAYERS_HOST: '127.0.0.1', OPENLAYERS_AUTH_TOKEN: legacyKey,
      OPENLAYERS_VIEWER_ORIGIN: origin, OPENLAYERS_VIEWER_ORIGINS: origin,
      OPENLAYERS_SERVE_VIEWER: 'false', OPENLAYERS_DEFAULT_SESSION: 'default',
      MCP_CONTROL_URL: 'http://127.0.0.1:' + addr.port, MCP_CONTROL_ADAPTER_TOKEN: serviceKey,
    }
    runtime = await (await import('./server.js')).startRuntime({port:0,env:fixtureEnv})
  })
  afterAll(async () => {
    for (const socket of sockets) socket.terminate()
    await runtime?.close()
    await new Promise<void>(resolve => control.close(() => resolve()))
  })
  const rpc = (query: string, key: string, method: string, params: object, runtimeOrigin = runtime.origin) =>
    fetch(runtimeOrigin + '/mcp' + query, {
      method: 'POST', headers: {
        accept: 'application/json, text/event-stream', 'content-type':'application/json',
        'mcp-protocol-version': '2025-11-25', authorization: 'Bearer ' + key,
      }, body: JSON.stringify({ jsonrpc:'2.0', id: ++id, method, params }),
      signal: AbortSignal.timeout(5000),
    })
  async function result(query: string, key: string, method: string, params: object, runtimeOrigin = runtime.origin) {
    const res = await rpc(query, key, method, params, runtimeOrigin)
    const txt = await res.text()
    expect(res.status, txt).toBe(200)
    const record = JSON.parse((txt.match(/^data:\s*([^\n]+)/m)?.[1] ?? txt).trim())
    expect(record.error).toBeUndefined()
    return record.result
  }
  const status = (key?: string) => fetch(runtime.origin + '/api/control/v1/status', {
    headers: key ? { authorization: 'Bearer ' + key } : {},
  })
  it('advertises complete JSON schemas and correct write hints for every new tool over real MCP', async () => {
    const {tools} = await result('?sessionId=map', keyA, 'tools/list', {})
    const expected = {
      get_feature:false, query_features:false, insert_feature:true, update_feature_properties:true,
      delete_feature:true, export_selected_geojson:false, list_business_sources:false,
      add_business_layer:true, set_layer_opacity:true, set_layer_field_style:true, move_layer:true,
      select_by_polygon:false, selection_statistics:false, buffer_feature:false, clip_feature:false,
      overlay_features:false, validate_feature_topology:false, preview_batch_attributes:false,
    }
    for (const [name,writes] of Object.entries(expected)) {
      const tool = tools.find((t:{name:string}) => t.name === name)
      expect(tool, name).toMatchObject({name,inputSchema:{type:'object'},annotations:{readOnlyHint:!writes}})
      expect(tool.description.length).toBeGreaterThan(10)
    }
    // A non-persistent Runtime must never advertise SQLite tools or pretend
    // an optimistic browser read is a committed snapshot.
    for (const name of ['query_saved_features','aggregate_saved_features','save_analysis_layer','apply_batch_attributes']) {
      expect(tools.some((t:{name:string})=>t.name === name)).toBe(false)
    }
    const input = tools.find((t:{name:string}) => t.name === 'select_by_polygon').inputSchema
    expect(input.required).toEqual(expect.arrayContaining(['layerId','polygon']))
    expect(tools.find((t:{name:string}) => t.name === 'delete_feature').annotations.destructiveHint).toBe(true)
  })
  async function readViewer(key: string, query = '?sessionId=same', runtimeOrigin = runtime.origin) {
    const data = await result(query, key, 'resources/read', {uri: 'ui://openlayers/map-viewer'}, runtimeOrigin)
    const src = data.contents[0].text.match(/src="([^"]+)"/)[1]
    const link = new URL(src)
    return { session: link.searchParams.get('sessionId')!, ticket: new URLSearchParams(link.hash.slice(1)).get('ticket')! }
  }
  function ws(session: string, ticket?: string) {
    const url = runtime.origin.replace('http:', 'ws:') + '/viewer?sessionId=' + encodeURIComponent(session)
    return new WebSocket(url, ticket ? ['openlayers-mcp','ticket.' + ticket] : ['openlayers-mcp'],
      { headers: { Origin: origin } })
  }
  async function openViewer(binding: {session: string;ticket: string}, label: string) {
    const socket = ws(binding.session, binding.ticket)
    sockets.add(socket)
    await once(socket,'open')
    socket.on('message', raw => {
      const command = JSON.parse(raw.toString())
      socket.send(JSON.stringify({type:'result', id:command.id, result:{success:true, data:{label, action:command.action}}}))
    })
    socket.send(JSON.stringify({type:'ready',sessionId:binding.session,engine:'openlayers',protocolVersion:1}))
    for (let i=0;i<100 && !runtime.broker.isConnected(binding.session);i++) await delay(5)
    expect(runtime.broker.isConnected(binding.session)).toBe(true)
    return socket
  }
  async function rejectWs(session: string, ticket?: string) {
    const socket = ws(session,ticket)
    socket.on('error', () => {})
    return await new Promise<number>((resolve, reject) => {
      socket.once('unexpected-response', (request,response) => {
        response.resume()
        resolve(response.statusCode!)
        request.destroy()
      })
      socket.once('open', () => { socket.close(); reject(new Error('Unexpected Viewer access')) })
      socket.once('error', reject)
    })
  }
  it('runs spatial tools through HTTP against only the authorized committed Space, without a Viewer', async () => {
    const dir = await mkdtemp(join(tmpdir(),'ol-offline-spatial-'))
    const statePath = join(dir,'map.db')
    let durable: RuntimeHandle | undefined
    try {
      durable = await (await import('./server.js')).startRuntime({port:0,statePath,env:fixtureEnv})
      const query = '?sessionId=shared', endpoint = durable.origin
      const [alice,bob] = await Promise.all([readViewer(keyA,query,endpoint),readViewer(keyB,query,endpoint)])
      const store = new (await import('./session-store.js')).SessionStore(statePath)
      try {
        for (const [binding,id] of [[alice,'alice-only'],[bob,7]] as const) {
          store.commit(binding.session,0,'saved',{version:1,view:{center:[0,0],zoom:8,rotation:0},layers:[{
            id:'same-layer',name:'Layer',visible:true,type:'geojson',style:{},data:{type:'FeatureCollection',
              features:[{type:'Feature',id,geometry:{type:'Point',coordinates:[1,1]},properties:{}}]},
          }]})
        }
      } finally { store.close() }
      const args = {layerId:'same-layer',polygon:{type:'Polygon',coordinates:[[[0,0],[2,0],[2,2],[0,2],[0,0]]]}}
      const select = (key:string) => result(query,key,'tools/call',{name:'select_by_polygon',arguments:args},endpoint)
      expect((await select(keyA)).structuredContent).toMatchObject({featureIds:['alice-only'],total:1})
      expect((await select(keyB)).structuredContent).toMatchObject({featureIds:[7],total:1})
      expect((await result(query,keyA,'tools/call',{name:'get_runtime_status',arguments:{}}, endpoint)).structuredContent)
        .toMatchObject({connected:false,durable:true,revision:1})
      expect((await rpc(query,'mcpctl_revoked','tools/call',{name:'select_by_polygon',arguments:args},endpoint)).status).toBe(403)
    } finally {
      try { await durable?.close() } finally { await rm(dir,{recursive:true,force:true}) }
    }
  })
  it('uses committed SQLite rows across HTTP, saves results once and resyncs only the scoped Viewer', async () => {
    const dir=await mkdtemp(join(tmpdir(),'ol-p56-'))
    let app:RuntimeHandle|undefined, socket:WebSocket|undefined
    try {
      app=await (await import('./server.js')).startRuntime({port:0,statePath:join(dir,'p56.db'),env:fixtureEnv})
      const endpoint=app.origin, q='?sessionId=p56', alice=await readViewer(keyA,q,endpoint)
      const call=(name:string,args:object,key=keyA)=>result(q,key,'tools/call',{name,arguments:args},endpoint)
      const tools=(await result(q,keyA,'tools/list',{},endpoint)).tools
      for (const [name,readOnlyHint] of [
        ['query_saved_features',true],['aggregate_saved_features',true],['save_analysis_layer',false],
        ['validate_feature_topology',true],['preview_batch_attributes',true],['apply_batch_attributes',false],
      ] as const) expect(tools.find((t:{name:string})=>t.name===name)).toMatchObject({inputSchema:{type:'object'},annotations:{readOnlyHint}})
      socket=new WebSocket(endpoint.replace('http:','ws:')+'/viewer?sessionId='+encodeURIComponent(alice.session),
        ['openlayers-mcp','ticket.'+alice.ticket],{headers:{Origin:origin}})
      await once(socket,'open')
      const messages=on(socket,'message')
      const next=async()=>JSON.parse((await messages.next()).value![0].toString())
      const send=(payload:object)=>socket!.send(JSON.stringify(payload))
      send({type:'ready',sessionId:alice.session,engine:'openlayers',protocolVersion:1,persistence:true})
      expect(await next()).toMatchObject({type:'session_sync',revision:0,snapshot:null})
      send({type:'session_hydrated',revision:0})
      const feature=(id:number,cost:number)=>({type:'Feature',id,properties:{cost,secret:'not projected'},geometry:{type:'Point',coordinates:[10+id,10]}})
      const scene={version:1,view:{center:[10,10],zoom:5,rotation:0},layers:[{id:'sites',name:'Sites',type:'geojson',visible:true,
        style:{},data:{type:'FeatureCollection',features:[feature(2,8),feature(1,5)]}}]}
      send({type:'session_commit',id:'seed',baseRevision:0,snapshot:scene})
      expect(await next()).toMatchObject({id:'seed',success:true,revision:1})
      const page=await call('query_saved_features',{layerId:'sites',fields:['cost'],limit:1})
      expect(page.structuredContent).toMatchObject({revision:1,total:2,nextOffset:1,rows:[{featureId:1,properties:{cost:5}}]})
      expect(page.structuredContent.rows[0]).not.toHaveProperty('geometry')
      expect(page.structuredContent.rows[0].properties).not.toHaveProperty('secret')
      const aggregate={layerId:'sites',field:'cost',bbox:[11.5,9,12,11]}
      expect((await call('aggregate_saved_features',aggregate)).structuredContent).toMatchObject({revision:1,matchedCount:1,sum:8})
      expect((await call('aggregate_saved_features',aggregate,keyB)).isError).toBe(true)
      const args={outputLayerId:'buffer',name:'Walkable area',expectedRevision:1,
        analysis:{tool:'buffer_feature',params:{layerId:'sites',featureId:1,unit:'meters',distance:100}}}
      expect((await call('save_analysis_layer',args,keyB)).isError).toBe(true)
      expect((await call('save_analysis_layer',args)).structuredContent).toMatchObject({created:true,revision:2,layerId:'buffer'})
      const update=await next()
      expect(update).toMatchObject({type:'session_sync',revision:2})
      expect(update.snapshot.layers[0]).toEqual(scene.layers[0])
      expect(update.snapshot.layers[1].data.features[0].properties._olAnalysis).toMatchObject({sourceRevision:1,tool:'buffer_feature',params:args.analysis.params})
      expect((await call('get_runtime_status',{})).structuredContent).toMatchObject({revision:2,connected:false})
      expect((await call('save_analysis_layer',args)).isError).toBe(true)
      expect((await call('query_saved_features',{layerId:'sites',offset:1,expectedRevision:1})).isError).toBe(true)
      send({type:'session_hydrated',revision:2})
      await expect.poll(()=>app!.broker.isConnected(alice.session)).toBe(true)
      const closed=once(socket,'close');socket.close();await closed
      // Both the indexed rows and the materialized result are accessible offline.
      expect((await call('query_saved_features',{layerId:'buffer',fields:[]})).structuredContent).toMatchObject({total:1,revision:2})
      expect((await call('undo_map_edit',{expectedRevision:2})).structuredContent).toMatchObject({revision:3})
      expect((await call('query_saved_features',{layerId:'buffer'})).isError).toBe(true)
      expect((await call('aggregate_saved_features',{layerId:'sites',field:'cost'})).structuredContent).toMatchObject({revision:3,sum:13})
      expect((await rpc(q,'mcpctl_revoked','tools/call',{name:'query_saved_features',arguments:{layerId:'sites'}},endpoint)).status).toBe(403)
    } finally {
      socket?.terminate()
      try {await app?.close()} finally {await rm(dir,{recursive:true,force:true})}
    }
  })
  it('requires a separate service credential and never falls back on invalid authorization', async () => {
    expect((await status()).status).toBe(401)
    for (const key of [keyA, legacyKey]) expect((await status(key)).status).toBe(401)
    expect(await (await status(serviceKey)).json()).toEqual({product:'openlayers',viewerConnected:0,viewerReady:0})
    // Revocation stays a user credential failure (403); only a rejected Runtime adapter is 503.
    for (const [key, expected] of [[serviceKey,401],['mcpctl_revoked',403],['mcpctl_forbidden',403],
      ['mcpctl_runtime_identity',503],['mcpctl_outage',503],['mcpctl_invalid_reply',503]] as const) {
      expect((await rpc('?sessionId=same',key,'tools/list',{})).status).toBe(expected)
    }
    expect((await rpc('',keyA,'tools/list',{})).status).toBe(400)
    expect((await rpc('?sessionId=a&sessionId=b', keyA, 'tools/list', {})).status).toBe(400)
    const binding = await readViewer(legacyKey, '')
    expect(binding.session).toBe('default')
    expect(binding.ticket).toBeTruthy()
    expect((await readViewer(legacyKey)).session).toBe('same')
  })
  it('releases defaults only on the admitted managed socket; withdrawal/rejection clears, outage cannot expose local config',async()=>{
    // No sleeps: each fresh authorized connection gets one quota-free read.
    const read=async(key:string)=>{
      const b=await readViewer(key,'?sessionId=default-tree')
      const socket=ws(b.session,b.ticket);sockets.add(socket);await once(socket,'open')
      try {
        socket.send(JSON.stringify({type:'ready',sessionId:b.session,engine:'openlayers',protocolVersion:1}))
        const packet=once(socket,'message')
        socket.send(JSON.stringify({type:'default_layers_read',sessionId:'untrusted-alternate-id'}))
        return JSON.parse((await packet)[0].toString())
      } finally {const closed=once(socket,'close');socket.close();await closed}
    }
    try {
      const before=defaultReads
      expect(await read(legacyKey)).toEqual({type:'default_layers',mode:'none',revision:null,tree:null})
      expect(defaultReads).toBe(before)
      const first=await read(keyA)
      expect(first).toEqual({type:'default_layers',mode:'managed',revision:'1',tree:releasedTree})
      defaultStatus=503
      expect(await read(keyA)).toEqual(first)
      defaultStatus=404
      expect(await read(keyA)).toMatchObject({type:'default_layers_error',discard:true})
      defaultStatus=503
      expect(await read(keyA)).toMatchObject({type:'default_layers_error'})
      defaultStatus=204
      expect(await read(keyA)).toEqual({type:'default_layers',mode:'managed',revision:null,tree:null})
    } finally {defaultStatus=200}
  })
  it('isolates same-name clients, new/rotated keys, Viewer tickets, commands and replacement', async () => {
    const [a,b] = await Promise.all([readViewer(keyA),readViewer(keyB)])
    expect(a.session).not.toBe(b.session)
    expect((await readViewer('mcpctl_rotated_fixture_a')).session).toBe(a.session)
    expect((await readViewer(keyA,'?sessionId=second')).session).not.toBe(a.session)
    expect((await rpc('?sessionId=' + a.session,legacyKey,'tools/list',{})).status).toBe(400)
    expect(await rejectWs(a.session,b.ticket)).toBe(401)
    expect(await rejectWs(a.session)).toBe(401)
    const [sa,sb] = await Promise.all([openViewer(a,'A'),openViewer(b,'B')])
    const readMap = async (key:string) => (await result('?sessionId=same',key,'tools/call',{ name:'get_map_state',arguments:{} })).structuredContent
    expect(await Promise.all([readMap(keyA),readMap(keyB)])).toEqual([{label:'A',action:'get_map_state'},{label:'B',action:'get_map_state'}])
    // Identical layer and external session IDs in two customer spaces must go to distinct Viewers.
    const exportMap = async (key: string) => (await result('?sessionId=same',key,'tools/call',{
      name:'export_layer_geojson',arguments:{id:'same-layer'},
    })).structuredContent
    expect(await Promise.all([exportMap(keyA),exportMap(keyB)])).toEqual([
      {label:'A',action:'export_layer_geojson'}, {label:'B',action:'export_layer_geojson'},
    ])
    const readFeature = async (key:string) => (await result('?sessionId=same',key,'tools/call',{
      name:'get_feature',arguments:{layerId:'same-layer',featureId:7},
    })).structuredContent
    expect(await Promise.all([readFeature(keyA),readFeature(keyB)])).toEqual([
      {label:'A',action:'get_feature'},{label:'B',action:'get_feature'},
    ])
    expect(await (await status(serviceKey)).json()).toEqual({product:'openlayers',viewerConnected:2,viewerReady:2})
    const publicHealth = await (await fetch(runtime.origin + '/health')).text()
    expect(publicHealth).not.toContain(a.session)
    expect(publicHealth).not.toContain(b.session)
    // A WS upgraded with an older ticket can still be waiting to send ready
    // when a fresh tab takes over. Connected and ready are different counts.
    const delayed = ws(a.session,a.ticket)
    sockets.add(delayed)
    await once(delayed,'open')
    expect(await (await status(serviceKey)).json()).toEqual({product:'openlayers',viewerConnected:3,viewerReady:2})
    const newBinding = await readViewer(keyA)
    const displaced = once(sa,'close')
    const replacement = await openViewer(newBinding,'new A')
    expect((await displaced)[0]).toBe(4001)
    const delayedClose = once(delayed,'close')
    delayed.send(JSON.stringify({type:'ready',sessionId:a.session,engine:'openlayers',protocolVersion:1}))
    expect((await delayedClose)[0]).toBe(1008)
    expect(await rejectWs(a.session,a.ticket)).toBe(401)
    expect(await readMap(keyA)).toEqual({label:'new A',action:'get_map_state'})
    expect(await readMap(keyB)).toEqual({label:'B',action:'get_map_state'})
    const closed = once(replacement,'close')
    replacement.close()
    await closed
    const reconnected = await openViewer(newBinding, 'A reconnect')
    expect(await readMap(keyA)).toEqual({label:'A reconnect',action:'get_map_state'})
    reconnected.close(); sb.close()
  })
  it('reports aggregate heartbeat and rejects revoked credentials, existing and reconnecting Viewer', async () => {
    expect(Object.keys(heartbeat ?? {}).sort()).toEqual(['inFlightRequests','instanceId','mcpSessions','product','viewerConnected','viewerReady'].sort())
    expect(heartbeat).toMatchObject({product:'openlayers',mcpSessions:0,viewerConnected:0,viewerReady:0,inFlightRequests:0})
    const binding=await readViewer('mcpctl_lifecycle','?sessionId=lifecycle')
    const live=await openViewer(binding,'live'), closed=once(live,'close')
    grantEnabled=false
    try {
      expect((await rpc('?sessionId=lifecycle','mcpctl_lifecycle','tools/list',{})).status).toBe(403)
      expect(await rejectWs(binding.session,binding.ticket)).toBe(401)
      expect((await closed)[0]).toBe(1008)
    } finally { grantEnabled=true;live.terminate() }
  })
  it('preserves request scope in the modern MCP factory as well as legacy stateless HTTP', async () => {
    const expected = await readViewer(keyB)
    const revision = '2026-07-28'
    const method = 'tools/call', name = 'get_runtime_status'
    const res = await fetch(runtime.origin + '/mcp?sessionId=same', {
      method: 'POST', headers: {
        authorization: 'Bearer ' + keyB, accept: 'application/json, text/event-stream',
        'content-type': 'application/json', 'mcp-method':method, 'mcp-name':name, 'mcp-protocol-version':revision,
      }, body: JSON.stringify({jsonrpc:'2.0', id:++id, method, params:{
        name, arguments:{}, _meta:{'io.modelcontextprotocol/protocolVersion':revision,'io.modelcontextprotocol/clientCapabilities':{}},
      }}),
    })
    const body = await res.text()
    expect(res.status, body).toBe(200)
    const records = body.match(/^data:.*$/gm)?.map(line => JSON.parse(line.slice(5))) ?? [JSON.parse(body)]
    expect(records.find(row => row.result)?.result.structuredContent.sessionId).toBe(expected.session)
  })
})

