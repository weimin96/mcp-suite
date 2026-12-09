import { createServer, type Server } from 'node:http'
import { once, on } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { MapCommandBroker, ViewerUnavailableError } from './command-broker.js'
import { SessionStore } from './session-store.js'

const scene = {
  version:1,view:{center:[114,22],zoom:8,rotation:0},
  layers:[{id:'sites',name:'sites',type:'geojson',visible:false,style:{},
    data:{type:'FeatureCollection',features:[{type:'Feature',id:7,geometry:{type:'Point',coordinates:[114,22]},properties:{city:'深圳'}}]}}],
}

describe('durable sessions over a ticketed Viewer WebSocket', () => {
  let dir:string, dbPath:string, origin:string, server:Server, store:SessionStore, broker:MapCommandBroker
  const sockets = new Set<WebSocket>()
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(),'openlayers-broker-'))
    dbPath = join(dir,'state.db')
    store = new SessionStore(dbPath)
    server = createServer()
    broker = new MapCommandBroker({store,timeoutMs:300,requireViewerTicket:true})
    broker.attach(server)
    server.listen(0,'127.0.0.1'); await once(server,'listening')
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw new Error('missing server')
    origin = 'ws://127.0.0.1:' + addr.port
  })
  afterEach(async () => {
    for (const socket of sockets) socket.terminate()
    sockets.clear()
    await broker.close()
    await new Promise<void>(resolve => server.close(() => resolve()))
    store.close()
    await rm(dir,{recursive:true,force:true})
  })
  async function connect(sid = 'alice', capability=true) {
    const socket = new WebSocket(origin + '/viewer?sessionId=' + sid,['openlayers-mcp','ticket.' + broker.issueViewerTicket(sid)])
    sockets.add(socket)
    await once(socket,'open')
    const msgs = on(socket,'message')
    const send = (msg:object) => socket.send(JSON.stringify(msg))
    const next = async () => JSON.parse((await msgs.next()).value![0].toString())
    send({type:'ready',sessionId:sid,engine:'openlayers',protocolVersion:1,persistence:capability})
    return {socket,send,next,sid}
  }
  async function hydrate(client:Awaited<ReturnType<typeof connect>>,revision = 0) {
    expect(await client.next()).toMatchObject({type:'session_sync',durable:true,revision})
    expect(broker.isConnected(client.sid)).toBe(false)
    client.send({type:'session_hydrated',revision})
    await expect.poll(() => broker.isConnected(client.sid)).toBe(true)
  }
  it('scopes WFS caches to a live authorized Viewer and rejects offline full-data tools instead of reporting zero', async () => {
    const fieldStyle={field:'class',categories:[{value:'main',color:'#bb2233'}],fallback:'#000000'}
    const source = {id:'roads',name:'Roads WFS',type:'remote-vector',visible:true,sourceId:'city-roads',style:{fieldStyle},opacity:0.4,
      data:{type:'FeatureCollection',features:[]}}
    store.commit('alice',0,'attach',{...scene,layers:[...scene.layers,source]})
    await expect(broker.send('alice','list_layers',{})).resolves.toContainEqual({
      id:'roads',name:'Roads WFS',visible:true,type:'remote-vector',sourceId:'city-roads',
      opacity:0.4,fieldStyle,featureCount:null,viewport:{state:'unavailable',count:null}})
    await expect(broker.send('alice','query_viewport_features',{layerId:'roads'})).rejects.toBeInstanceOf(ViewerUnavailableError)
    await expect(broker.send('alice','query_saved_features',{layerId:'roads'})).rejects.toThrow(/remote|WFS/i)
    await expect(broker.send('alice','aggregate_saved_features',{layerId:'roads',field:'speed'})).rejects.toThrow(/remote|WFS/i)
    await expect(broker.send('alice','export_layer_geojson',{id:'roads'})).rejects.toThrow(/remote WFS/i)
    const analysis={tool:'buffer_feature',params:{layerId:'roads',featureId:'r1',distance:1,unit:'meters'}}
    await expect(broker.send('alice','buffer_feature',analysis.params)).rejects.toThrow(/remote WFS/i)
    await expect(broker.send('alice','save_analysis_layer',{outputLayerId:'out',name:'out',expectedRevision:1,analysis})).rejects.toThrow(/remote WFS/i)
    await expect(broker.send('bob','list_layers',{})).resolves.toEqual([])
    expect(store.load('alice')).toMatchObject({revision:1,snapshot:{layers:[scene.layers[0],source]}})
    const c=await connect('alice')
    await hydrate(c,1)
    const result=broker.send('alice','query_viewport_features',{layerId:'roads',limit:1})
    const cmd=await c.next()
    expect(cmd).toMatchObject({type:'command',action:'query_viewport_features',params:{layerId:'roads',limit:1}})
    c.send({type:'result',id:cmd.id,result:{success:true,data:{scope:'viewport',rows:[{featureId:'r1'}]}}})
    await expect(result).resolves.toEqual({scope:'viewport',rows:[{featureId:'r1'}]})
    await expect(broker.send('bob','query_viewport_features',{layerId:'roads'})).rejects.toBeInstanceOf(ViewerUnavailableError)
    expect(store.load('alice').revision).toBe(1)
  })
  it('requires the persistence handshake, blocks before restore, and rejects a premature successful write result', async () => {
    const old = await connect('alice',false)
    expect((await once(old.socket,'close'))[0]).toBe(1008)
    const c = await connect()
    expect(await c.next()).toMatchObject({durable:true,snapshot:null,revision:0})
    await expect(broker.send(c.sid,'set_view',{})).rejects.toBeInstanceOf(ViewerUnavailableError)
    c.send({type:'session_hydrated',revision:23})
    c.send({type:'session_hydrated',revision:0})
    await expect.poll(() => broker.isConnected(c.sid)).toBe(true)
    const result = expect(broker.send(c.sid,'set_view',{longitude:1,latitude:2})).rejects.toThrow('without committing')
    const cmd = await c.next()
    c.send({type:'result',id:cmd.id,result:{success:true,data:'not saved'}})
    await result
    expect(await c.next()).toMatchObject({type:'session_sync',snapshot:null,revision:0})
    expect(store.status(c.sid).revision).toBe(0)
  })
  it('commits before reporting MCP success, serves canonical exports offline, and ignores client-supplied session hints', async () => {
    const c = await connect()
    await hydrate(c)
    const result = broker.send(c.sid,'add_geojson_layer',{})
    const cmd = await c.next()
    c.send({type:'session_commit',id:cmd.id,baseRevision:0,snapshot:scene,sessionId:'bob'})
    expect(await c.next()).toMatchObject({type:'session_commit_result',success:true,id:cmd.id,revision:1})
    expect(store.load(c.sid)).toMatchObject({revision:1,snapshot:scene})
    c.send({type:'result',id:cmd.id,result:{success:true,data:{id:'sites'}}})
    await expect(result).resolves.toEqual({id:'sites'})
    expect(store.load('bob').snapshot).toBeNull()
    c.socket.close(); await once(c.socket,'close')
    await expect(broker.send(c.sid,'export_layer_geojson',{id:'sites'})).resolves.toEqual(scene.layers[0]!.data)
    await expect(broker.send('bob','list_layers',{})).resolves.toEqual([])
    await expect(broker.send('bob','export_layer_geojson',{id:'sites'})).rejects.toThrow('Layer not found')
  })
  it('persists P2 only as display metadata, sees old P0 data, restores layer order, and never exports raster features', async () => {
    const fieldStyle = {field:'city',categories:[{value:'深圳',color:'#aa3366'}],fallback:'#999999'}
    store.commit('alice',0,'old',scene)
    const raster = {id:'roads',name:'Roads',type:'raster',visible:true,opacity:0.25,sourceId:'roads',
      style:{},data:{type:'FeatureCollection',features:[]}}
    const vector = {...scene.layers[0]!,opacity:0.5,style:{fieldStyle}}
    store.commit('alice',1,'new',{...scene,layers:[raster,vector]})
    await expect(broker.send('alice','list_layers',{})).resolves.toEqual([
      {id:'roads',name:'Roads',type:'raster',visible:true,opacity:0.25,sourceId:'roads',featureCount:0},
      {id:'sites',name:'sites',type:'geojson',visible:false,featureCount:1,opacity:0.5,fieldStyle}])
    await expect(broker.send('alice','export_layer_geojson',{id:'roads'})).rejects.toThrow(/vector/)
    await expect(broker.send('alice','buffer_feature',{layerId:'roads',featureId:7,distance:10,unit:'meters'})).rejects.toThrow(/vector/)
    for (const invalid of [{...raster,sourceId:'https://invalid.test/tiles'},
      {...raster,url:'https://invalid.test/'},{...raster,opacity:1.01},
      {...raster,data:{...raster.data,url:'https://invalid.test/'}},{...raster,data:vector.data},
      {...raster,style:{fieldStyle}},{...vector,sourceId:'roads'},
      {...vector,style:{fieldStyle:{...fieldStyle,fallback:'url(x)'}}}]) {
      expect(() => store.commit('alice',2,'invalid',{...scene,layers:[invalid]})).toThrow()
    }
    expect(store.status('alice').revision).toBe(2)
    store.moveHistory('alice',2,'undo','undo')
    expect(store.load('alice').snapshot).toEqual(scene)
    store.moveHistory('alice',3,'redo','redo')
    expect(store.load('alice').snapshot).toEqual({...scene,layers:[raster,vector]})
  })
  it('answers P3 against the committed session while the Viewer is offline without adding history', async () => {
    store.commit('alice',0,'original',scene)
    const polygon = {type:'Polygon',coordinates:[[[113.9,21.9],[114.1,21.9],[114.1,22.1],[113.9,22.1],[113.9,21.9]]]}
    const params = {layerId:'sites',polygon}
    const result = await broker.send('alice','select_by_polygon',params)
    expect(result).toMatchObject({total:1,featureIds:[7],nextOffset:null})
    await expect(broker.send('bob','select_by_polygon',params)).rejects.toThrow()
    expect(store.status('alice').revision).toBe(1)
    expect(store.load('alice').snapshot).toEqual(scene)
  })
  it('requires committed snapshots before a successful feature or business-layer mutation ACK', async () => {
    const c = await connect()
    await hydrate(c)
    for (const [name,args] of [
      ['insert_feature',{layerId:'sites',feature:{type:'Feature',id:1,properties:null,geometry:null}}],
      ['set_layer_opacity',{id:'sites',opacity:0.5}],
      ['apply_batch_attributes',{layerId:'sites',targets:[{featureId:7,expectedRevision:'00000000-0000-4000-8000-000000000001'}],set:{tag:'new'}}],
    ] as const) {
      const pending = expect(broker.send(c.sid,name,args)).rejects.toThrow('without committing')
      const cmd = await c.next()
      c.send({type:'result',id:cmd.id,result:{success:true}})
      await pending
      await hydrate(c)
    }
    expect(store.status(c.sid).revision).toBe(0)
  })
  it('handles a real SQLite write rejection without reporting success or exposing database details', async () => {
    const c = await connect(); await hydrate(c)
    const db = new DatabaseSync(dbPath)
    try { db.exec("CREATE TRIGGER stop_write BEFORE INSERT ON ol_commit BEGIN SELECT RAISE(ABORT,'internal fixture path /secret'); END") }
    finally { db.close() }
    const result = expect(broker.send(c.sid,'add_marker',{})).rejects.toThrow('Session storage unavailable')
    const cmd = await c.next()
    c.send({type:'session_commit',id:cmd.id,baseRevision:0,snapshot:scene,commandResult:{data:{layerId:'sites'}}})
    expect(await c.next()).toMatchObject({type:'session_commit_result',success:false,error:'Session storage unavailable',revision:0})
    expect(await c.next()).toMatchObject({type:'session_sync',snapshot:null,revision:0})
    await result
    expect(store.load(c.sid)).toMatchObject({revision:0,snapshot:null})
  })
  it('distinguishes a lost Viewer result from a failed write so a caller does not blindly retry', async () => {
    const c = await connect(); await hydrate(c)
    const result = expect(broker.send(c.sid,'add_geojson_layer',{})).rejects.toThrow('committed at revision 1')
    const cmd = await c.next()
    c.send({type:'session_commit',id:cmd.id,baseRevision:0,snapshot:scene})
    expect(await c.next()).toMatchObject({success:true,revision:1})
    c.socket.close()
    await result
    await expect(broker.send(c.sid,'export_layer_geojson',{id:'sites'})).resolves.toEqual(scene.layers[0]!.data)
  })
  it('settles an MCP mutation with the same message that commits it', async () => {
    const c = await connect(); await hydrate(c)
    const data = {layerId:'sites',featureCount:1}
    const result = expect(broker.send(c.sid,'add_geojson_layer',{})).resolves.toEqual(data)
    const cmd = await c.next()
    c.send({type:'session_commit',id:cmd.id,baseRevision:0,snapshot:scene,commandResult:{data}})
    expect(await c.next()).toMatchObject({type:'session_commit_result',success:true,revision:1})
    c.socket.close(); await once(c.socket,'close')
    await result
    expect(cmd).toMatchObject({commitResult:true})
    const fresh = await connect(); await hydrate(fresh,1)
    await expect(broker.send(c.sid,'export_layer_geojson',{id:'sites'})).resolves.toEqual(scene.layers[0]!.data)
  })
  it('replays local edit receipts without duplicating writes, rejects stale edits and hydrates a replacement from disk', async () => {
    const c = await connect(); await hydrate(c)
    const edit = {type:'session_commit',id:'local-1',baseRevision:0,snapshot:scene}
    c.send(edit); expect(await c.next()).toMatchObject({success:true,revision:1,replayed:false})
    c.send(edit); expect(await c.next()).toMatchObject({success:true,revision:1,replayed:true})
    c.send({...edit,id:'local-2'})
    expect(await c.next()).toMatchObject({success:false,revision:1})
    await hydrate(c,1)
    const pending = expect(broker.send(c.sid,'remove_layer',{id:'sites'})).rejects.toThrow('replaced')
    const cmd = await c.next()
    const replaced = once(c.socket,'close')
    const fresh = await connect()
    await hydrate(fresh,1); await pending
    expect((await replaced)[0]).toBe(4001)
    fresh.send({...edit,baseRevision:1,id:cmd.id})
    expect(await fresh.next()).toMatchObject({success:false,error:'Command expired or is not a pending map mutation'})
    expect(store.load(c.sid)).toMatchObject({revision:1,snapshot:scene})
  })
  it('does not apply an expired MCP write and refuses an oversized committed layer export', async () => {
    const c = await connect(); await hydrate(c)
    const result = expect(broker.send(c.sid,'add_marker',{})).rejects.toThrow('timed out')
    const cmd = await c.next(); await result
    c.send({type:'session_commit',id:cmd.id,baseRevision:0,snapshot:scene})
    expect(await c.next()).toMatchObject({success:false,revision:0})
    await hydrate(c)
    const large = structuredClone(scene)
    large.layers[0]!.data.features = Array.from({length:1200},(_,i)=>({...scene.layers[0]!.data.features[0]!,id:i,properties:{city:'A'.repeat(1024)}}))
    c.send({type:'session_commit',id:'large',baseRevision:0,snapshot:large})
    expect(await c.next()).toMatchObject({success:true,revision:1})
    await expect(broker.send(c.sid,'export_layer_geojson',{id:'sites'})).rejects.toThrow('1 MiB')
  })
  it('scopes local and MCP history and requires the current Viewer to rehydrate a changed head', async () => {
    const c = await connect(); await hydrate(c)
    c.send({type:'session_commit',id:'edit',baseRevision:0,snapshot:scene})
    expect(await c.next()).toMatchObject({success:true,canUndo:true,revision:1})
    c.send({type:'session_history',id:'history-1',baseRevision:1,direction:'undo'})
    expect(await c.next()).toMatchObject({success:true,revision:2,canRedo:true,syncRequired:true})
    await hydrate(c,2)
    expect(await broker.send(c.sid,'list_layers',{})).toEqual([])
    expect(() => broker.moveHistory('bob','redo',0)).toThrow()
    expect(broker.moveHistory(c.sid,'redo',2,'history-2')).toMatchObject({revision:3})
    await hydrate(c,3)
    expect(await broker.send(c.sid,'export_layer_geojson',{id:'sites'})).toEqual(scene.layers[0]!.data)
  })
})
