import { once } from 'node:events'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import type { MapSessionSnapshot } from '@openlayers-mcp/contracts'
import { SessionChannel } from '../../viewer/src/session-channel.js'
import { MapCommandBroker } from './command-broker.js'
import { SessionStore } from './session-store.js'

const seed: MapSessionSnapshot = {
  version:1,view:{center:[114,22],zoom:8,rotation:0},
  layers:[{id:'sites',name:'sites',type:'geojson',visible:true,style:{},
    data:{type:'FeatureCollection',features:[{type:'Feature',id:7,geometry:{type:'Point',coordinates:[114,22]},properties:{city:'深圳'}}]}}],
}
const blank = (): MapSessionSnapshot => ({version:1,view:{center:[0,0],zoom:2,rotation:0},layers:[]})
interface Viewer {
  socket: WebSocket
  channel: SessionChannel
  packets: Record<string, unknown>[]
  map: () => MapSessionSnapshot
  setView: (view: MapSessionSnapshot['view']) => void
  setScene: (scene: MapSessionSnapshot) => void
}
function layersRow(path:string) {
  const db=new DatabaseSync(path,{readOnly:true})
  try { return db.prepare('SELECT layers_json,layers_hash FROM ol_session WHERE sid=?').get('alice') } finally { db.close() }
}
function historyRows(path:string) {
  const db=new DatabaseSync(path,{readOnly:true})
  try { return db.prepare('SELECT direction,COUNT(*) AS n FROM ol_history WHERE sid=? GROUP BY direction').all('alice') } finally { db.close() }
}

describe('camera-only commits over a real loopback Viewer socket', () => {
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
    dir=await mkdtemp(join(tmpdir(),'ol-view-commit-'))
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

  async function connect(sid='alice'):Promise<Viewer> {
    const socket=new WebSocket(origin+'/viewer?sessionId='+sid,['openlayers-mcp','ticket.'+broker.issueViewerTicket(sid)])
    sockets.add(socket)
    await once(socket,'open')
    let map=blank()
    const packets:Record<string,unknown>[]=[]
    const channel=new SessionChannel({
      snapshot:()=>structuredClone(map),
      view:()=>map.view,
      restore:snapshot=>{map=structuredClone(snapshot??blank())},
      changed:()=>{},
    })
    socket.on('message',raw=>{
      const packet=JSON.parse(String(raw)) as Record<string,unknown>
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
    return {
      socket,channel,packets,map:()=>map,
      setView:view=>{map={...map,view}},
      setScene:scene=>{map=structuredClone(scene)},
    }
  }

  it('sends only the camera, keeps layers/history, and restores the view after a restart', async () => {
    store.commit('alice',0,'seed',seed)
    const viewer=await connect()
    expect(viewer.map()).toEqual(seed)
    const view={center:[114.25,22.5] as [number,number],zoom:10.5,rotation:0.125}
    const layersBefore=layersRow(dbPath),historyBefore=historyRows(dbPath)
    viewer.setView(view)
    await viewer.channel.saveGesture()
    const packet=viewer.packets.find(row=>row.type==='session_view_commit')!
    expect(packet).toMatchObject({type:'session_view_commit',baseRevision:1,view})
    expect(packet).not.toHaveProperty('snapshot')
    expect(JSON.stringify(packet)).not.toContain('layers')
    expect(viewer.channel.mapRevision).toBe(2)
    expect(store.load('alice')).toEqual({revision:2,canUndo:true,canRedo:false,snapshot:{...seed,view}})
    expect(layersRow(dbPath)).toEqual(layersBefore)
    expect(historyRows(dbPath)).toEqual(historyBefore)
    expect(store.status('alice')).toEqual({revision:2,canUndo:true,canRedo:false})

    const closed=once(viewer.socket,'close')
    viewer.socket.close(); await closed
    await broker.close()
    await new Promise<void>(resolve=>server.close(()=>resolve()))
    store.close()
    store=new SessionStore(dbPath)
    expect(store.load('alice')).toMatchObject({revision:2,snapshot:{view,layers:seed.layers}})

    ;({server,broker,origin}=await listen(store))
    const restored=await connect()
    expect(restored.map()).toEqual({...seed,view})
    expect(restored.packets[0]).toMatchObject({type:'session_sync',durable:true,viewCommit:true,revision:2,snapshot:{view}})
  })

  it('rejects a stale camera base and still accepts the legacy full-snapshot path', async () => {
    store.commit('alice',0,'seed',seed)
    const viewer=await connect()
    const view={center:[114.4,22.6] as [number,number],zoom:9,rotation:0}
    viewer.setView(view)
    await viewer.channel.saveGesture()
    expect(store.load('alice')).toMatchObject({revision:2,snapshot:{view}})

    viewer.socket.send(JSON.stringify({type:'session_view_commit',id:'local-stale',baseRevision:1,view:{...view,zoom:4}}))
    await expect.poll(()=>viewer.packets.find(packet=>packet.id==='local-stale')).toMatchObject({success:false,revision:2})
    expect(String(viewer.packets.find(packet=>packet.id==='local-stale')?.error)).toMatch(/Stale map revision/)
    expect(store.load('alice')).toMatchObject({revision:2,snapshot:{view}})
    await expect.poll(()=>viewer.packets.filter(packet=>packet.type==='session_hydrated').length).toBe(2)
    await expect.poll(()=>viewer.channel.ready).toBe(true)
    await expect.poll(()=>broker.isConnected('alice')).toBe(true)

    const full={...seed,view,layers:[...seed.layers,{...seed.layers[0]!,id:'second',name:'second'}]}
    await viewer.channel.mutate('local-legacy',()=>{viewer.setScene(full)})
    const legacy=viewer.packets.find(packet=>packet.type==='session_commit'&&packet.id==='local-legacy')!
    expect(legacy).toMatchObject({baseRevision:2,snapshot:full})
    expect(store.load('alice')).toEqual({revision:3,canUndo:true,canRedo:false,snapshot:full})
    store.moveHistory('alice',3,'undo','undo')
    expect(store.load('alice')).toMatchObject({snapshot:{view,layers:seed.layers}})
  })
})
