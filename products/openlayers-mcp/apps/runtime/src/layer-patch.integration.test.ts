import { once } from 'node:events'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import type { LayerMetadataPatch, MapSessionSnapshot } from '@openlayers-mcp/contracts'
import { applyLayerMetadataPatch } from '@openlayers-mcp/core'
import { SessionChannel } from '../../viewer/src/session-channel.js'
import { MapCommandBroker } from './command-broker.js'
import { SessionStore } from './session-store.js'

const seed: MapSessionSnapshot = {
  version:1,view:{center:[114,22],zoom:8,rotation:0},
  layers:[
    {id:'sites',name:'站点',type:'geojson',visible:true,style:{color:'#336699'},
      data:{type:'FeatureCollection',features:[
        {type:'Feature',id:7,geometry:{type:'Point',coordinates:[114,22]},properties:{city:'深圳'}},
        {type:'Feature',id:8,geometry:{type:'Point',coordinates:[114.1,22.1]},properties:{city:'广州'}},
      ]}},
    {id:'parks',name:'公园',type:'polygon',visible:true,opacity:0.6,
      style:{fillOpacity:0.4,fieldStyle:{field:'kind',categories:[{value:'park',color:'#22aa44'}],fallback:'#999999'}},
      data:{type:'FeatureCollection',features:[
        {type:'Feature',id:9,geometry:null,properties:{kind:'park'}},
      ]}},
  ],
}
const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0))
function readOnly<T>(path:string, read:(db:DatabaseSync)=>T):T {
  const db=new DatabaseSync(path,{readOnly:true})
  try { return read(db) } finally { db.close() }
}
function sessionRow(path:string, sid='alice') {
  return readOnly(path, db =>
    db.prepare('SELECT revision,view_json,layers_json,layers_hash FROM ol_session WHERE sid=?').get(sid)) as
    {revision:number;view_json:string;layers_json:string;layers_hash:string} | undefined
}
function historyRows(path:string, sid='alice') {
  return readOnly(path, db =>
    db.prepare('SELECT direction,COUNT(*) n FROM ol_history WHERE sid=? GROUP BY direction ORDER BY direction').all(sid))
}
interface Viewer {
  socket: WebSocket
  channel: SessionChannel
  packets: Record<string, unknown>[]
  map: () => MapSessionSnapshot
  setView: (view: MapSessionSnapshot['view']) => void
  setScene: (scene: MapSessionSnapshot) => void
  apply: (patch: LayerMetadataPatch) => MapSessionSnapshot
}

describe('metadata-only layer patches over a real loopback Viewer socket', () => {
  let dir:string, dbPath:string, store:SessionStore, server:Server, broker:MapCommandBroker, origin:string
  const sockets=new Set<WebSocket>()

  async function listen(active:SessionStore) {
    const nextServer=createServer()
    const nextBroker=new MapCommandBroker({store:active,timeoutMs:1000,requireViewerTicket:true})
    nextBroker.attach(nextServer)
    nextServer.listen(0,'127.0.0.1')
    await once(nextServer,'listening')
    const address=nextServer.address() as AddressInfo
    return {server:nextServer,broker:nextBroker,origin:'ws://127.0.0.1:'+address.port}
  }

  beforeEach(async () => {
    dir=await mkdtemp(join(tmpdir(),'ol-layer-patch-wire-'))
    dbPath=join(dir,'state.db')
    store=new SessionStore(dbPath)
    ;({server,broker,origin}=await listen(store))
  })
  afterEach(async () => {
    for(const socket of sockets) socket.terminate()
    sockets.clear()
    await broker.close()
    await new Promise<void>(resolve=>server.close(()=>resolve()))
    store.close()
    await rm(dir,{recursive:true,force:true})
  })

  async function connect(sid='alice', legacy=false):Promise<Viewer> {
    const socket=new WebSocket(origin+'/viewer?sessionId='+sid,['openlayers-mcp','ticket.'+broker.issueViewerTicket(sid)])
    sockets.add(socket)
    await once(socket,'open')
    let map: MapSessionSnapshot = {version:1,view:{center:[0,0],zoom:2,rotation:0},layers:[]}
    const packets:Record<string,unknown>[]=[]
    const channel=new SessionChannel({
      snapshot:()=>structuredClone(map),
      view:()=>map.view,
      restore:snapshot=>{map=structuredClone(snapshot??{version:1,view:{center:[0,0],zoom:2,rotation:0},layers:[]})},
      changed:()=>{},
    })
    socket.on('message',raw=>{
      const packet=JSON.parse(String(raw)) as Record<string,unknown>
      // Simulate an older Runtime that never advertised the patch capability.
      if(legacy)delete packet.layerPatch
      packets.push(packet)
      channel.receive(packet)
    })
    channel.attach({
      send:packet=>{packets.push(packet);socket.send(JSON.stringify(packet))},
      close:()=>socket.close(4000,'Session resync required'),
    })
    socket.send(JSON.stringify({type:'ready',sessionId:sid,engine:'openlayers',protocolVersion:1,persistence:true,mutationResult:true}))
    await expect.poll(()=>channel.ready).toBe(true)
    await expect.poll(()=>broker.isConnected(sid)).toBe(true)
    const apply = (patch: LayerMetadataPatch) => {
      map={...map,layers:applyLayerMetadataPatch(map.layers,patch)}
      return map
    }
    return {
      socket,channel,packets,map:()=>map,
      setView:view=>{map={...map,view}},
      setScene:scene=>{map=structuredClone(scene)},
      apply,
    }
  }
  const syncCount = (viewer:Viewer) => viewer.packets.filter(packet=>packet.type==='session_sync').length
  async function settled(viewer:Viewer, before=0) {
    await expect.poll(()=>syncCount(viewer)).toBeGreaterThan(before)
    await expect.poll(()=>viewer.channel.ready).toBe(true)
    await expect.poll(()=>broker.isConnected('alice')).toBe(true)
  }
  async function sendPatch(viewer:Viewer,id:string,baseRevision:number,patch:unknown) {
    viewer.socket.send(JSON.stringify({type:'session_layer_patch',id,baseRevision,patch}))
    await expect.poll(()=>viewer.packets.find(packet=>packet.id===id)).toBeDefined()
    return viewer.packets.find(packet=>packet.id===id)!
  }

  it('sends only a layer patch, changes only the target, and restores it with undo/redo', async () => {
    store.commit('alice',0,'seed',seed)
    const viewer=await connect()
    expect(viewer.packets[0]).toMatchObject({type:'session_sync',durable:true,viewCommit:true,layerPatch:true,
      revision:1,snapshot:seed})
    const before=sessionRow(dbPath)!
    const pending=viewer.channel.mutateLayerMetadata('local-visible',{layerId:'sites',visible:false},
      ()=>viewer.apply({layerId:'sites',visible:false}))
    await tick()
    const packet=viewer.packets.find(row=>row.id==='local-visible')!
    expect(packet).toMatchObject({type:'session_layer_patch',baseRevision:1,
      patch:{layerId:'sites',visible:false}})
    expect(packet).not.toHaveProperty('snapshot')
    const wire=JSON.stringify(packet)
    expect(wire).not.toContain('"layers"')
    expect(wire).not.toContain('FeatureCollection')
    expect(wire).not.toContain('"features"')
    await pending
    expect(viewer.channel.mapRevision).toBe(2)
    const result=viewer.packets.find(row=>row.type==='session_commit_result'&&row.id==='local-visible')!
    expect(result).toMatchObject({success:true,revision:2,layers:expect.any(Array)})
    expect(JSON.stringify(result)).not.toContain('FeatureCollection')
    expect(JSON.stringify(result)).not.toContain('"features"')

    const after=sessionRow(dbPath)!
    const beforeLayers=JSON.parse(before.layers_json) as Record<string,unknown>[]
    const afterLayers=JSON.parse(after.layers_json) as Record<string,unknown>[]
    expect(after.revision).toBe(2)
    expect(after.layers_hash).not.toBe(before.layers_hash)
    expect(after.view_json).toBe(before.view_json)
    expect(afterLayers[0]).toMatchObject({id:'sites',visible:false})
    expect(JSON.stringify(afterLayers[1])).toBe(JSON.stringify(beforeLayers[1]))
    expect(JSON.stringify(afterLayers[0]!.data)).toBe(JSON.stringify(beforeLayers[0]!.data))
    expect(store.load('alice')).toMatchObject({revision:2,canUndo:true,canRedo:false})
    expect(viewer.map().layers).toEqual(store.load('alice').snapshot!.layers)

    const afterUndoSyncs=syncCount(viewer)
    await viewer.channel.history('undo')
    await settled(viewer,afterUndoSyncs)
    expect(store.load('alice').snapshot).toEqual(seed)
    expect(viewer.map().layers[0]).toMatchObject({visible:true})
    expect(viewer.channel.canUndo).toBe(true)
    expect(viewer.channel.canRedo).toBe(true)

    const afterRedoSyncs=syncCount(viewer)
    await viewer.channel.history('redo')
    await settled(viewer,afterRedoSyncs)
    expect(store.load('alice').snapshot?.layers[0]).toMatchObject({visible:false})
    expect(viewer.channel.canRedo).toBe(false)
    expect(historyRows(dbPath)).toEqual([{direction:'undo',n:2}])
  })

  it('applies opacity, field style and order patches without rewriting feature data or the camera', async () => {
    store.commit('alice',0,'seed',seed)
    const viewer=await connect()
    const view={center:[115,23] as [number,number],zoom:11.5,rotation:0.1}
    viewer.setView(view)
    await viewer.channel.saveGesture()
    expect(store.load('alice')).toMatchObject({revision:2,snapshot:{view}})

    await viewer.channel.mutateLayerMetadata('opacity',{layerId:'sites',opacity:0.35},
      ()=>viewer.apply({layerId:'sites',opacity:0.35}))
    await viewer.channel.mutateLayerMetadata('style',{layerId:'parks',fieldStyle:null},
      ()=>viewer.apply({layerId:'parks',fieldStyle:null}))
    await viewer.channel.mutateLayerMetadata('move',{layerId:'sites',index:1},
      ()=>viewer.apply({layerId:'sites',index:1}))

    const snapshot=store.load('alice').snapshot!
    expect(snapshot.view).toEqual(view)
    expect(snapshot.layers.map(layer=>layer.id)).toEqual(['parks','sites'])
    expect(snapshot.layers[1]).toMatchObject({id:'sites',opacity:0.35})
    expect(snapshot.layers[0]!.style).not.toHaveProperty('fieldStyle')
    expect(snapshot.layers[1]!.data).toEqual(seed.layers[0]!.data)
    expect(snapshot.layers[0]!.data).toEqual(seed.layers[1]!.data)
    expect(viewer.map().layers).toEqual(snapshot.layers)
    for(const id of ['opacity','style','move']) {
      const packet=viewer.packets.find(row=>row.id===id)!
      expect(packet).toMatchObject({type:'session_layer_patch'})
      expect(packet).not.toHaveProperty('snapshot')
      expect(JSON.stringify(packet)).not.toContain('FeatureCollection')
    }

    // Undo restores the previous order and metadata while retaining the camera.
    const afterUndoSyncs=syncCount(viewer)
    await viewer.channel.history('undo')
    await settled(viewer,afterUndoSyncs)
    expect(store.load('alice').snapshot?.layers.map(layer=>layer.id)).toEqual(['sites','parks'])
    expect(store.load('alice').snapshot?.view).toEqual(view)
    expect(store.load('alice').snapshot?.layers[0]).toMatchObject({opacity:0.35})
  })

  it('rejects a stale base, unknown layers and illegal fields without persisting anything', async () => {
    store.commit('alice',0,'seed',seed)
    const viewer=await connect()
    const before=sessionRow(dbPath)!
    let syncs=syncCount(viewer)
    const stale=await sendPatch(viewer,'stale',0,{layerId:'sites',visible:false})
    expect(stale).toMatchObject({success:false,revision:1})
    expect(String(stale.error)).toMatch(/Stale map revision/)
    await settled(viewer,syncs)

    syncs=syncCount(viewer)
    const missing=await sendPatch(viewer,'missing',1,{layerId:'missing',visible:false})
    expect(missing).toMatchObject({success:false})
    expect(String(missing.error)).toMatch(/Layer not found/)
    await settled(viewer,syncs)

    syncs=syncCount(viewer)
    const unknown=await sendPatch(viewer,'unknown-field',1,{layerId:'sites',data:{type:'FeatureCollection',features:[]}})
    expect(unknown).toMatchObject({success:false})
    expect(String(unknown.error)).toMatch(/Unrecognized key|Invalid layer patch/)
    await settled(viewer,syncs)

    syncs=syncCount(viewer)
    const outOfRange=await sendPatch(viewer,'out-of-range',1,{layerId:'sites',opacity:1.2})
    expect(outOfRange).toMatchObject({success:false})
    expect(String(outOfRange.error)).toMatch(/opacity/)
    await settled(viewer,syncs)

    expect(sessionRow(dbPath)).toEqual(before)
    expect(store.status('alice')).toEqual({revision:1,canUndo:true,canRedo:false})
    expect(historyRows(dbPath)).toEqual([{direction:'undo',n:1}])
  })

  it('restores patched metadata after restart and keeps the legacy full-snapshot path', async () => {
    store.commit('alice',0,'seed',seed)
    const viewer=await connect()
    await viewer.channel.mutateLayerMetadata('visible',{layerId:'sites',visible:false},
      ()=>viewer.apply({layerId:'sites',visible:false}))
    const patched=store.load('alice').snapshot!
    const added={...seed.layers[0]!,id:'added',name:'新增',data:{type:'FeatureCollection' as const,features:[]}}
    const full={...patched,layers:[...patched.layers,added]}
    await viewer.channel.mutate('legacy-add',()=>viewer.setScene(full))
    const legacy=viewer.packets.find(packet=>packet.id==='legacy-add')!
    expect(legacy).toMatchObject({type:'session_commit',snapshot:full})
    expect(store.load('alice').snapshot).toEqual(full)

    const closed=once(viewer.socket,'close')
    viewer.socket.close(); await closed
    await broker.close()
    await new Promise<void>(resolve=>server.close(()=>resolve()))
    store.close()
    store=new SessionStore(dbPath)
    expect(store.load('alice').snapshot).toEqual(full)

    ;({server,broker,origin}=await listen(store))
    const restored=await connect()
    expect(restored.map()).toEqual(full)
    expect(restored.packets[0]).toMatchObject({type:'session_sync',layerPatch:true,revision:3,snapshot:full})
  })

  it('falls back to the full snapshot for a Viewer that never saw layerPatch', async () => {
    store.commit('legacy',0,'seed',seed)
    const viewer=await connect('legacy',true)
    expect(viewer.packets[0]).toMatchObject({type:'session_sync',durable:true,revision:1,snapshot:seed})
    expect(viewer.packets[0]).not.toHaveProperty('layerPatch')
    await viewer.channel.mutateLayerMetadata('legacy-visible',{layerId:'sites',visible:false},
      ()=>viewer.apply({layerId:'sites',visible:false}))
    const packet=viewer.packets.find(row=>row.id==='legacy-visible')!
    expect(packet).toMatchObject({type:'session_commit',baseRevision:1,snapshot:{layers:expect.any(Array)}})
    expect(packet).not.toHaveProperty('patch')
    expect(store.load('legacy').snapshot?.layers[0]).toMatchObject({visible:false})
    expect(viewer.map().layers).toEqual(store.load('legacy').snapshot!.layers)
  })

  it('persists an MCP-driven metadata edit through the Viewer patch and its receipt', async () => {
    store.commit('alice',0,'seed',seed)
    const viewer=await connect()
    viewer.socket.on('message',raw=>{
      const packet=JSON.parse(String(raw)) as Record<string,unknown>
      if(packet.type!=='command'||packet.action!=='set_layer_opacity')return
      const params=packet.params as {id:string;opacity:number}
      const patch:LayerMetadataPatch={layerId:params.id,opacity:params.opacity}
      void viewer.channel.mutateLayerMetadata(String(packet.id),patch,
        ()=>{viewer.apply(patch);return {id:params.id,opacity:params.opacity}},true)
        .catch(()=>{})
    })
    const result=await broker.send('alice','set_layer_opacity',{id:'sites',opacity:0.25},
      {operationId:'opacity-op',expectedMapRevision:1})
    expect(result).toMatchObject({status:'committed',action:'set_layer_opacity',revision:2,
      result:{id:'sites',opacity:0.25}})
    expect(store.load('alice').snapshot?.layers[0]).toMatchObject({opacity:0.25})
    expect(store.mutationReceipt('alice','opacity-op')).toMatchObject({status:'committed',revision:2})
    const packet=viewer.packets.find(row=>row.type==='session_layer_patch'&&String(row.id).startsWith('mcp-'))!
    expect(packet).toMatchObject({type:'session_layer_patch',commandResult:{data:{id:'sites',opacity:0.25}}})
    expect(JSON.stringify(packet)).not.toContain('FeatureCollection')

    // A replayed operation returns the stored receipt without a second history entry.
    expect(await broker.send('alice','set_layer_opacity',{id:'sites',opacity:0.25},
      {operationId:'opacity-op',expectedMapRevision:1})).toEqual(result)
    expect(store.status('alice').revision).toBe(2)
  })
})
