import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import {
  mapToolSchemas, mapToolWrites, type MapSessionSnapshot, type MapToolName,
} from '@openlayers-mcp/contracts'
import { parseFeatureCollection, patchAttributes, parseAttributePatch } from '@openlayers-mcp/core'
import { SessionChannel } from '../../viewer/src/session-channel.js'
import { featurePatchFor } from '../../viewer/src/feature-patch.js'
import { MapCommandBroker } from './command-broker.js'
import { SessionStore } from './session-store.js'

type Id = string | number
type Layer = MapSessionSnapshot['layers'][number]
type Feature = Layer['data']['features'][number]
const point = (x: number, y: number) => ({ type: 'Point', coordinates: [114 + x, 22 + y] })
const emptyMap = (): MapSessionSnapshot => ({ version: 1, view: { center: [0, 0], zoom: 2, rotation: 0 }, layers: [] })

const seed: MapSessionSnapshot = {
  version: 1, view: { center: [114, 22], zoom: 8, rotation: 0 },
  layers: [
    { id: 'sites', name: '站点', type: 'geojson', visible: true, style: { color: '#336699' },
      data: { type: 'FeatureCollection', features: [
        { type: 'Feature', id: 7, geometry: point(0, 0), properties: { city: '深圳', population: 100 } },
        { type: 'Feature', id: 8, geometry: point(0.1, 0.1), properties: { city: '广州', population: 200 } },
      ] } },
    { id: 'parks', name: '公园', type: 'polygon', visible: true, style: { fillOpacity: 0.4 },
      data: { type: 'FeatureCollection', features: [
        { type: 'Feature', id: 9, properties: { kind: 'park' },
          geometry: { type: 'Polygon', coordinates: [[[114, 22], [114.1, 22], [114.1, 22.1], [114, 22.1], [114, 22]]] } },
      ] } },
  ],
}
const bigSeed = (count: number): MapSessionSnapshot => ({
  version: 1, view: { center: [114, 22], zoom: 8, rotation: 0 },
  layers: [{ id: 'points', name: '大图层', type: 'geojson', visible: true, style: {},
    data: { type: 'FeatureCollection', features: Array.from({ length: count }, (_, index) => ({
      type: 'Feature' as const, id: index + 1, geometry: point((index % 100) / 100, Math.floor(index / 100) / 100),
      properties: { city: '城市-' + index, index },
    })) } }],
})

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

/** A stand-in for the OpenLayers adapter: it owns one document, enforces typed
 * feature identity and the optimistic edit revision, and normalizes GeoJSON
 * through the same core validator the real edit boundary uses. */
class FakeMap {
  map: MapSessionSnapshot
  private revisions = new Map<string,string>()
  private nextId = 1
  constructor(map: MapSessionSnapshot) { this.map = structuredClone(map) }
  snapshot() { return structuredClone(this.map) }
  view() { return this.map.view }
  restore(snapshot: MapSessionSnapshot | null) { this.map = structuredClone(snapshot ?? emptyMap()) }
  changed() {}

  private key(layerId: string, id: Id) { return layerId + '|' + typeof id + '|' + String(id) }
  private revision(layerId: string, id: Id) {
    const key = this.key(layerId, id)
    let token = this.revisions.get(key)
    if (!token) { token = randomUUID(); this.revisions.set(key, token) }
    return token
  }
  private edited(layerId: string, id: Id) { this.revisions.set(this.key(layerId, id), randomUUID()) }
  private layer(layerId: string): Layer {
    const layer = this.map.layers.find(row => row.id === layerId)
    if (!layer || layer.type === 'raster' || layer.type === 'remote-vector') throw new Error('Vector layer not found: ' + layerId)
    return layer
  }
  private locate(layerId: string, id: Id): {layer: Layer; index: number} {
    const layer = this.layer(layerId)
    const index = layer.data.features.findIndex(feature => feature.id === id)
    if (index < 0) throw new Error('Feature not found: ' + JSON.stringify(id))
    return {layer, index}
  }
  private check(layerId: string, id: Id, expectedRevision: string) {
    if (this.revision(layerId, id) !== expectedRevision) throw new Error('Feature changed; read it again before saving')
  }
  private normalizeRow(row: unknown): Feature {
    return parseFeatureCollection({type:'FeatureCollection',features:[row]}).features[0]!
  }

  tool(action: MapToolName, raw: Record<string, unknown>): unknown {
    const params = (mapToolSchemas[action] as {parse:(value:unknown)=>Record<string,unknown>}).parse(raw)
    switch (action) {
      case 'get_feature': {
        const {layerId, featureId} = params as {layerId:string; featureId:Id}
        const {layer, index} = this.locate(layerId, featureId)
        return {layerId, revision: this.revision(layerId, featureId), feature: layer.data.features[index]}
      }
      case 'get_feature_geometry': {
        const {layerId, featureId} = params as {layerId:string; featureId:Id}
        const {layer, index} = this.locate(layerId, featureId)
        return {revision: this.revision(layerId, featureId), geometry: layer.data.features[index]!.geometry}
      }
      case 'update_feature_properties': {
        const {layerId, featureId, expectedRevision, properties} = params as
          {layerId:string;featureId:Id;expectedRevision:string;properties:unknown}
        this.check(layerId, featureId, expectedRevision)
        const {layer, index} = this.locate(layerId, featureId)
        const normalized = parseFeatureCollection({type:'FeatureCollection',features:[
          {type:'Feature',geometry:null,properties}]}).features[0]!
        layer.data.features[index] = {...layer.data.features[index]!, properties: normalized.properties ?? null}
        this.edited(layerId, featureId)
        return {layerId, featureId, revision: this.revision(layerId, featureId)}
      }
      case 'replace_feature_geometry': {
        const {layerId, featureId, expectedRevision, geometry} = params as
          {layerId:string;featureId:Id;expectedRevision:string;geometry:unknown}
        this.check(layerId, featureId, expectedRevision)
        const {layer, index} = this.locate(layerId, featureId)
        const normalized = parseFeatureCollection({type:'FeatureCollection',features:[
          {type:'Feature',geometry}]}).features[0]!
        layer.data.features[index] = {...layer.data.features[index]!, geometry: structuredClone(normalized.geometry)}
        this.edited(layerId, featureId)
        return {layerId, featureId, revision: this.revision(layerId, featureId)}
      }
      case 'delete_feature': {
        const {layerId, featureId, expectedRevision} = params as
          {layerId:string;featureId:Id;expectedRevision:string}
        this.check(layerId, featureId, expectedRevision)
        const {layer, index} = this.locate(layerId, featureId)
        layer.data.features.splice(index, 1)
        this.revisions.delete(this.key(layerId, featureId))
        return {layerId, featureId, deleted: true}
      }
      case 'insert_feature': {
        const {layerId, feature} = params as {layerId:string;feature:{id?:Id;geometry:unknown;properties?:unknown}}
        const id = feature.id ?? 'feature-' + this.nextId++
        const layer = this.layer(layerId)
        if (layer.data.features.some(row => String(row.id) === String(id)))
          throw new Error('Duplicate GeoJSON feature ID: ' + id)
        const row = this.normalizeRow({type:'Feature',...feature,id})
        layer.data.features.push({type:'Feature',id,properties:row.properties ?? null,geometry:structuredClone(row.geometry)})
        this.edited(layerId, id)
        return {layerId, featureId: id, revision: this.revision(layerId, id)}
      }
      case 'apply_batch_attributes': {
        const {layerId, targets, set, unset} = params as
          {layerId:string;targets:{featureId:Id;expectedRevision:string}[];set?:unknown;unset?:string[]}
        // Validate every target before touching the first one.
        for (const target of targets) this.check(layerId, target.featureId, target.expectedRevision)
        const patch = parseAttributePatch(set, unset)
        let changed = 0
        for (const target of targets) {
          const {layer, index} = this.locate(layerId, target.featureId)
          const current = layer.data.features[index]!
          const {properties, modified} = patchAttributes(current.properties ?? null, patch)
          if (!modified.length) continue
          const normalized = parseFeatureCollection({type:'FeatureCollection',features:[
            {type:'Feature',geometry:null,properties}]}).features[0]!
          layer.data.features[index] = {...current, properties: normalized.properties ?? null}
          this.edited(layerId, target.featureId)
          changed += 1
        }
        return {layerId, matched: targets.length, changed, rows: [], truncated: false, applied: true}
      }
      default:
        throw new Error('Fake adapter does not implement ' + action)
    }
  }
}

interface Viewer {
  socket: WebSocket
  channel: SessionChannel
  scene: FakeMap
  packets: Record<string, unknown>[]
}

describe('content-only feature patches over a real loopback Viewer socket', () => {
  let dir: string, dbPath: string, store: SessionStore, server: Server, broker: MapCommandBroker, origin: string
  const sockets = new Set<WebSocket>()

  async function listen(active: SessionStore) {
    const nextServer = createServer()
    const nextBroker = new MapCommandBroker({ store: active, timeoutMs: 4000, requireViewerTicket: true })
    nextBroker.attach(nextServer)
    nextServer.listen(0, '127.0.0.1')
    await once(nextServer, 'listening')
    const address = nextServer.address() as AddressInfo
    return { server: nextServer, broker: nextBroker, origin: 'ws://127.0.0.1:' + address.port }
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ol-feature-patch-wire-'))
    dbPath = join(dir, 'state.db')
    store = new SessionStore(dbPath)
    ;({ server, broker, origin } = await listen(store))
  })
  afterEach(async () => {
    for (const socket of sockets) socket.terminate()
    sockets.clear()
    await broker.close()
    await new Promise<void>(resolve => server.close(() => resolve()))
    store.close()
    await rm(dir, { recursive: true, force: true })
  })

  /** Connect a Viewer that runs the real SessionChannel and the real patch
   * derivation against a fake map document. */
  async function connect(sid = 'alice', legacy = false): Promise<Viewer> {
    const socket = new WebSocket(origin + '/viewer?sessionId=' + sid, ['openlayers-mcp', 'ticket.' + broker.issueViewerTicket(sid)])
    sockets.add(socket)
    await once(socket, 'open')
    const scene = new FakeMap(emptyMap())
    const packets: Record<string, unknown>[] = []
    const channel = new SessionChannel({
      snapshot: () => scene.snapshot(), view: () => scene.view(),
      restore: snapshot => scene.restore(snapshot), changed: () => {},
    })
    const sendPacket = (packet: Record<string, unknown>) => {
      packets.push(packet)
      socket.send(JSON.stringify(packet))
    }
    socket.on('message', raw => {
      const packet = JSON.parse(String(raw)) as Record<string, unknown>
      // Simulate a Viewer that was built before the capability existed.
      if (legacy) delete packet.featurePatch
      packets.push(packet)
      channel.receive(packet)
      if (packet.type === 'command') void runCommand(packet)
    })
    async function runCommand(packet: Record<string, unknown>) {
      const action = packet.action as MapToolName
      const params = (packet.params ?? {}) as Record<string, unknown>
      const id = String(packet.id)
      try {
        if (!mapToolWrites[action]) {
          const data = await channel.run(() => scene.tool(action, params))
          sendPacket({ type: 'result', id, result: { success: true, data } })
          return
        }
        const includeCommandResult = packet.commitResult === true && channel.durable
        const data = await channel.mutateFeaturePatch(id, () => scene.tool(action, params),
          result => featurePatchFor(action, params, result), includeCommandResult)
        if (!includeCommandResult) sendPacket({ type: 'result', id, result: { success: true, data } })
      } catch (error) {
        sendPacket({ type: 'result', id, result: { success: false, error: error instanceof Error ? error.message : String(error) } })
      }
    }
    channel.attach({
      send: packet => sendPacket(packet),
      close: () => socket.close(4000, 'Session resync required'),
    })
    socket.send(JSON.stringify({ type: 'ready', sessionId: sid, engine: 'openlayers', protocolVersion: 1, persistence: true, mutationResult: true }))
    await expect.poll(() => channel.ready).toBe(true)
    await expect.poll(() => broker.isConnected(sid)).toBe(true)
    return { socket, channel, scene, packets }
  }

  const syncCount = (viewer: Viewer) => viewer.packets.filter(packet => packet.type === 'session_sync').length
  async function settled(viewer: Viewer, before = 0, sid = 'alice') {
    await expect.poll(() => syncCount(viewer)).toBeGreaterThan(before)
    await expect.poll(() => viewer.channel.ready).toBe(true)
    await expect.poll(() => broker.isConnected(sid)).toBe(true)
  }
  async function sendPatch(viewer: Viewer, sid: string, id: string, baseRevision: number, patch: unknown) {
    viewer.socket.send(JSON.stringify({ type: 'session_feature_patch', id, baseRevision, patch }))
    await expect.poll(() => viewer.packets.find(packet => packet.id === id)).toBeDefined()
    return viewer.packets.find(packet => packet.id === id)!
  }
  const readFeature = (sid: string, layerId: string, featureId: Id) =>
    broker.send(sid, 'get_feature', { layerId, featureId }) as Promise<{revision: string; feature: Feature}>

  it('commits one attribute edit as a feature patch, one revision and one undo step', async () => {
    store.commit('alice', 0, 'seed', seed)
    const viewer = await connect()
    expect(viewer.packets[0]).toMatchObject({ type: 'session_sync', durable: true, featurePatch: true,
      viewCommit: true, layerPatch: true, revision: 1, snapshot: seed })
    const before = sessionRow(dbPath)!
    const current = await readFeature('alice', 'sites', 7)

    const receipt = await broker.send('alice', 'update_feature_properties', {
      layerId: 'sites', featureId: 7, expectedRevision: current.revision,
      properties: { city: '深圳', population: 120 },
    }, { operationId: 'props-1', expectedMapRevision: 1 })
    expect(receipt).toMatchObject({ status: 'committed', action: 'update_feature_properties', revision: 2,
      expectedMapRevision: 1, result: { layerId: 'sites', featureId: 7 } })

    // The wire carries one feature edit, never the layer document.
    const packet = viewer.packets.find(row => row.type === 'session_feature_patch')!
    expect(packet).toMatchObject({ type: 'session_feature_patch', baseRevision: 1,
      patch: { op: 'properties', layerId: 'sites', featureId: 7, expectedRevision: current.revision,
        properties: { city: '深圳', population: 120 } } })
    expect(packet).not.toHaveProperty('snapshot')
    const wire = JSON.stringify(packet)
    expect(wire).not.toContain('"layers"')
    expect(wire).not.toContain('FeatureCollection')
    expect(Buffer.byteLength(wire)).toBeLessThan(1024)

    const after = sessionRow(dbPath)!
    const beforeLayers = JSON.parse(before.layers_json) as Record<string, unknown>[]
    const afterLayers = JSON.parse(after.layers_json) as Record<string, unknown>[]
    expect(after.revision).toBe(2)
    expect(after.layers_hash).not.toBe(before.layers_hash)
    expect(after.view_json).toBe(before.view_json)
    const sitesFeatures = (afterLayers[0]!.data as {features: Feature[]}).features
    expect(sitesFeatures[0]!.properties).toEqual({ city: '深圳', population: 120 })
    expect(sitesFeatures[0]!.geometry).toEqual(seed.layers[0]!.data.features[0]!.geometry)
    expect(sitesFeatures[0]!.id).toBe(7)
    expect(JSON.stringify(sitesFeatures[1])).toBe(JSON.stringify((beforeLayers[0]!.data as {features:Feature[]}).features[1]))
    expect(JSON.stringify(afterLayers[1])).toBe(JSON.stringify(beforeLayers[1]))
    expect(store.load('alice')).toMatchObject({ revision: 2, canUndo: true, canRedo: false })
    expect(store.mutationReceipt('alice', 'props-1')).toMatchObject({ status: 'committed', revision: 2 })
    expect(historyRows(dbPath)).toEqual([{ direction: 'undo', n: 2 }])
    expect(viewer.scene.map.layers).toEqual(store.load('alice').snapshot!.layers)

    // A retried operation returns the stored receipt without a second patch.
    expect(await broker.send('alice', 'update_feature_properties', {
      layerId: 'sites', featureId: 7, expectedRevision: current.revision,
      properties: { city: '深圳', population: 120 },
    }, { operationId: 'props-1', expectedMapRevision: 1 })).toEqual(receipt)
    expect(viewer.packets.filter(row => row.type === 'session_feature_patch')).toHaveLength(1)
    expect(store.status('alice').revision).toBe(2)

    const afterUndoSyncs = syncCount(viewer)
    await viewer.channel.history('undo')
    await settled(viewer, afterUndoSyncs)
    expect(store.load('alice').snapshot).toEqual(seed)
    expect(viewer.scene.map.layers).toEqual(seed.layers)

    const afterRedoSyncs = syncCount(viewer)
    await viewer.channel.history('redo')
    await settled(viewer, afterRedoSyncs)
    expect(store.load('alice').snapshot!.layers[0]!.data.features[0]!.properties)
      .toEqual({ city: '深圳', population: 120 })
    expect(historyRows(dbPath)).toEqual([{ direction: 'undo', n: 2 }])
  })

  it('replaces one geometry without touching identity, attributes, other layers or the camera', async () => {
    store.commit('alice', 0, 'seed', seed)
    const viewer = await connect()
    const view = { center: [115, 23] as [number, number], zoom: 11.5, rotation: 0.1 }
    viewer.scene.map = { ...viewer.scene.map, view }
    await viewer.channel.saveGesture()
    expect(store.load('alice')).toMatchObject({ revision: 2, snapshot: { view } })

    const geometry = { type: 'Polygon', coordinates: [[[114, 22], [114.2, 22], [114.2, 22.2], [114, 22.2], [114, 22]]] }
    const current = await broker.send('alice', 'get_feature_geometry', { layerId: 'parks', featureId: 9 }) as { revision: string }
    await broker.send('alice', 'replace_feature_geometry', {
      layerId: 'parks', featureId: 9, expectedRevision: current.revision, geometry,
    }, { operationId: 'geom-1', expectedMapRevision: 2 })

    const packet = viewer.packets.find(row => row.type === 'session_feature_patch')!
    expect(packet).toMatchObject({ type: 'session_feature_patch', baseRevision: 2,
      patch: { op: 'geometry', layerId: 'parks', featureId: 9, geometry } })
    expect(JSON.stringify(packet)).not.toContain('FeatureCollection')
    const snapshot = store.load('alice').snapshot!
    expect(snapshot.view).toEqual(view)
    expect(snapshot.layers[1]!.data.features[0]).toEqual({ type: 'Feature', id: 9, properties: { kind: 'park' }, geometry })
    expect(snapshot.layers[0]!.data).toEqual(seed.layers[0]!.data)
    expect(viewer.scene.map.layers).toEqual(snapshot.layers)
    expect(historyRows(dbPath)).toEqual([{ direction: 'undo', n: 2 }])

    const afterUndoSyncs = syncCount(viewer)
    await viewer.channel.history('undo')
    await settled(viewer, afterUndoSyncs)
    expect(store.load('alice').snapshot!.layers[1]!.data.features[0]!.geometry)
      .toEqual(seed.layers[1]!.data.features[0]!.geometry)
    expect(store.load('alice').snapshot!.view).toEqual(view)
  })

  it('commits a batch as one history entry and undoes every target at once', async () => {
    store.commit('alice', 0, 'seed', seed)
    const viewer = await connect()
    const first = await readFeature('alice', 'sites', 7)
    const second = await readFeature('alice', 'sites', 8)
    const result = await broker.send('alice', 'apply_batch_attributes', {
      layerId: 'sites',
      targets: [{ featureId: 7, expectedRevision: first.revision }, { featureId: 8, expectedRevision: second.revision }],
      set: { verified: true, population: 150 }, unset: ['city'],
    }, { operationId: 'batch-1', expectedMapRevision: 1 })
    expect(result).toMatchObject({ status: 'committed', action: 'apply_batch_attributes', revision: 2 })

    const packet = viewer.packets.find(row => row.type === 'session_feature_patch')!
    expect(packet).toMatchObject({ type: 'session_feature_patch', patch: { op: 'attributes', layerId: 'sites',
      targets: [{ featureId: 7 }, { featureId: 8 }], set: { verified: true, population: 150 }, unset: ['city'] } })
    expect(packet).not.toHaveProperty('snapshot')
    expect(JSON.stringify(packet)).not.toContain('FeatureCollection')

    const features = store.load('alice').snapshot!.layers[0]!.data.features
    expect(features[0]!.properties).toEqual({ population: 150, verified: true })
    expect(features[1]!.properties).toEqual({ population: 150, verified: true })
    expect(features[0]!.geometry).toEqual(seed.layers[0]!.data.features[0]!.geometry)
    expect(viewer.scene.map.layers).toEqual(store.load('alice').snapshot!.layers)
    // One patch is exactly one undo step.
    expect(historyRows(dbPath)).toEqual([{ direction: 'undo', n: 2 }])

    const afterUndoSyncs = syncCount(viewer)
    await viewer.channel.history('undo')
    await settled(viewer, afterUndoSyncs)
    expect(store.load('alice').snapshot!.layers[0]!.data.features.map(feature => feature.properties))
      .toEqual([{ city: '深圳', population: 100 }, { city: '广州', population: 200 }])
    expect(historyRows(dbPath)).toEqual([{ direction: 'redo', n: 1 }, { direction: 'undo', n: 1 }])
  })

  it('inserts and deletes single features through their own patches', async () => {
    store.commit('alice', 0, 'seed', seed)
    const viewer = await connect()
    const inserted = await broker.send('alice', 'insert_feature', {
      layerId: 'sites',
      feature: { type: 'Feature', geometry: point(0.2, 0.2), properties: { city: '东莞' } },
    }, { operationId: 'insert-1', expectedMapRevision: 1 }) as { result: { featureId: Id } }
    const featureId = inserted.result.featureId
    expect(featureId).toBeDefined()
    const insertPacket = viewer.packets.find(row => row.type === 'session_feature_patch'
      && (row.patch as {op?: string}).op === 'insert')!
    expect(insertPacket).toMatchObject({ baseRevision: 1, patch: { op: 'insert', layerId: 'sites',
      feature: { type: 'Feature', id: featureId, geometry: point(0.2, 0.2), properties: { city: '东莞' } } } })
    expect(JSON.stringify(insertPacket)).not.toContain('FeatureCollection')

    const added = store.load('alice').snapshot!.layers[0]!.data.features
    expect(added).toHaveLength(3)
    expect(added[2]).toEqual({ type: 'Feature', id: featureId, properties: { city: '东莞' }, geometry: point(0.2, 0.2) })
    expect(viewer.scene.map.layers).toEqual(store.load('alice').snapshot!.layers)

    const current = await readFeature('alice', 'sites', featureId)
    await broker.send('alice', 'delete_feature', {
      layerId: 'sites', featureId, expectedRevision: current.revision,
    }, { operationId: 'delete-1', expectedMapRevision: 2 })
    const deletePacket = viewer.packets.find(row => row.type === 'session_feature_patch'
      && (row.patch as {op?: string}).op === 'delete')!
    expect(deletePacket).toMatchObject({ baseRevision: 2,
      patch: { op: 'delete', layerId: 'sites', featureId, expectedRevision: current.revision } })
    expect(store.load('alice').snapshot!.layers[0]!.data.features).toHaveLength(2)
    expect(viewer.scene.map.layers).toEqual(store.load('alice').snapshot!.layers)
    expect(historyRows(dbPath)).toEqual([{ direction: 'undo', n: 3 }])

    // The removed identity may be inserted again; a live one may not.
    const afterUndoSyncs = syncCount(viewer)
    await viewer.channel.history('undo')
    await settled(viewer, afterUndoSyncs)
    expect(store.load('alice').snapshot!.layers[0]!.data.features).toHaveLength(3)
    await expect(broker.send('alice', 'insert_feature', {
      layerId: 'sites', feature: { type: 'Feature', id: 7, geometry: point(0.3, 0.3) },
    }, { operationId: 'insert-dup', expectedMapRevision: store.status('alice').revision }))
      .rejects.toThrow(/Duplicate GeoJSON feature ID/)
  })

  it('rejects stale revisions, unknown layers or features and illegal content without writing', async () => {
    store.commit('alice', 0, 'seed', seed)
    const viewer = await connect()
    const current = await readFeature('alice', 'sites', 7)
    // A successful edit invalidates the revision the next caller still holds.
    await broker.send('alice', 'update_feature_properties', {
      layerId: 'sites', featureId: 7, expectedRevision: current.revision, properties: { city: '深圳' },
    }, { operationId: 'props-first', expectedMapRevision: 1 })
    const committed = sessionRow(dbPath)!
    const committedHistory = historyRows(dbPath)

    const stale = broker.send('alice', 'update_feature_properties', {
      layerId: 'sites', featureId: 7, expectedRevision: current.revision, properties: { city: '旧版本' },
    }, { operationId: 'props-stale', expectedMapRevision: 2 })
    await expect(stale).rejects.toThrow(/Feature changed/)
    expect(viewer.packets.filter(row => row.type === 'session_feature_patch')).toHaveLength(1)
    expect(store.mutationReceipt('alice', 'props-stale')).toMatchObject({ status: 'unknown' })
    expect(sessionRow(dbPath)).toEqual(committed)
    expect(historyRows(dbPath)).toEqual(committedHistory)

    const base = store.status('alice').revision
    const revision = randomUUID()
    const illegal: [string, unknown, RegExp][] = [
      ['missing-layer', { op: 'properties', layerId: 'nope', featureId: 7, expectedRevision: revision, properties: null }, /Layer not found/],
      ['missing-feature', { op: 'delete', layerId: 'sites', featureId: 404, expectedRevision: revision }, /Feature not found/],
      ['typed-id', { op: 'delete', layerId: 'sites', featureId: '7', expectedRevision: revision }, /Feature not found/],
      ['bad-geometry', { op: 'geometry', layerId: 'sites', featureId: 7, expectedRevision: revision,
        geometry: { type: 'Point', coordinates: [200, 22] } }, /invalid; expected WGS84|Invalid feature patch/],
      ['bad-properties', { op: 'properties', layerId: 'sites', featureId: 7, expectedRevision: revision, properties: 5 }, /properties/],
      ['bad-attributes', { op: 'attributes', layerId: 'sites', targets: [{ featureId: 7, expectedRevision: revision }], set: 5 },
        /set must be an object|invalid fields/],
      ['empty-attributes', { op: 'attributes', layerId: 'sites', targets: [{ featureId: 7, expectedRevision: revision }] },
        /Supply 1–64 distinct fields|Invalid feature patch/],
      ['unknown-op', { op: 'replace-layer', layerId: 'sites' }, /Invalid feature patch/],
      ['extra-key', { op: 'delete', layerId: 'sites', featureId: 7, expectedRevision: revision, data: {} }, /Invalid feature patch/],
      ['unknown-layer-field', { op: 'properties', layerId: 'parks', featureId: 9, expectedRevision: revision,
        properties: null, visible: false }, /Invalid feature patch/],
      ['bad-revision', { op: 'delete', layerId: 'sites', featureId: 7, expectedRevision: 'not-a-uuid' }, /Invalid feature patch/],
    ]
    let syncs = syncCount(viewer)
    for (const [id, patch, reason] of illegal) {
      const answer = await sendPatch(viewer, 'alice', id, base, patch)
      expect(answer).toMatchObject({ success: false })
      expect(String(answer.error)).toMatch(reason)
      await settled(viewer, syncs)
      syncs = syncCount(viewer)
    }
    expect(sessionRow(dbPath)).toEqual(committed)
    expect(store.status('alice')).toMatchObject({ revision: base })
    expect(historyRows(dbPath)).toEqual(committedHistory)
  })

  it('restores patched content after a Runtime restart', async () => {
    store.commit('alice', 0, 'seed', seed)
    const viewer = await connect()
    const first = await readFeature('alice', 'sites', 7)
    await broker.send('alice', 'update_feature_properties', {
      layerId: 'sites', featureId: 7, expectedRevision: first.revision, properties: { city: '深圳', population: 999 },
    }, { operationId: 'restart-1', expectedMapRevision: 1 })
    const geometry = { type: 'Point', coordinates: [114.5, 22.5] }
    const second = await broker.send('alice', 'get_feature_geometry', { layerId: 'parks', featureId: 9 }) as { revision: string }
    await broker.send('alice', 'replace_feature_geometry', {
      layerId: 'parks', featureId: 9, expectedRevision: second.revision, geometry,
    }, { operationId: 'restart-2', expectedMapRevision: 2 })
    const committed = store.load('alice').snapshot!

    const closed = once(viewer.socket, 'close')
    viewer.socket.close()
    await closed
    await broker.close()
    await new Promise<void>(resolve => server.close(() => resolve()))
    store.close()
    store = new SessionStore(dbPath)
    expect(store.load('alice').snapshot).toEqual(committed)

    ;({ server, broker, origin } = await listen(store))
    const restored = await connect()
    expect(restored.scene.map).toEqual(committed)
    expect(restored.packets[0]).toMatchObject({ type: 'session_sync', featurePatch: true, revision: 3, snapshot: committed })
  })

  it('keeps the full-snapshot path for a Viewer that never saw featurePatch', async () => {
    store.commit('alice', 0, 'seed', seed)
    const viewer = await connect('alice', true)
    expect(viewer.packets[0]).toMatchObject({ type: 'session_sync', durable: true, revision: 1, snapshot: seed })
    expect(viewer.packets[0]).not.toHaveProperty('featurePatch')
    const current = await readFeature('alice', 'sites', 7)
    await broker.send('alice', 'update_feature_properties', {
      layerId: 'sites', featureId: 7, expectedRevision: current.revision, properties: { city: '深圳', population: 120 },
    }, { operationId: 'legacy-props', expectedMapRevision: 1 })
    const packet = viewer.packets.find(row => row.type === 'session_commit')!
    expect(packet).toMatchObject({ type: 'session_commit', baseRevision: 1, snapshot: { layers: expect.any(Array) } })
    expect(packet).not.toHaveProperty('patch')
    expect(JSON.stringify(packet)).toContain('FeatureCollection')
    expect(store.load('alice').snapshot!.layers[0]!.data.features[0]!.properties)
      .toEqual({ city: '深圳', population: 120 })
    expect(viewer.scene.map.layers).toEqual(store.load('alice').snapshot!.layers)
  })

  it('keeps a large-layer patch proportional to one feature, not to the document', async () => {
    store.commit('big', 0, 'seed', bigSeed(5200))
    const legacy = await connect('big', true)
    const first = await broker.send('big', 'get_feature', { layerId: 'points', featureId: 1 }) as { revision: string }
    await broker.send('big', 'update_feature_properties', {
      layerId: 'points', featureId: 1, expectedRevision: first.revision, properties: { city: '甲' },
    })
    const fullPacket = legacy.packets.find(row => row.type === 'session_commit')!
    const closed = once(legacy.socket, 'close')
    legacy.socket.close()
    await closed

    const viewer = await connect('big')
    const second = await broker.send('big', 'get_feature', { layerId: 'points', featureId: 2 }) as { revision: string }
    await broker.send('big', 'update_feature_properties', {
      layerId: 'points', featureId: 2, expectedRevision: second.revision, properties: { city: '乙' },
    })
    const patchPacket = viewer.packets.find(row => row.type === 'session_feature_patch')!

    const fullBytes = Buffer.byteLength(JSON.stringify(fullPacket))
    const patchBytes = Buffer.byteLength(JSON.stringify(patchPacket))
    expect(store.load('big').snapshot!.layers[0]!.data.features).toHaveLength(5200)
    expect(fullBytes).toBeGreaterThan(400_000)
    expect(patchBytes).toBeLessThan(2048)
    expect(fullBytes / patchBytes).toBeGreaterThan(200)
    // The patch payload grows with the edited feature, not with the layer size.
    expect(JSON.stringify(patchPacket)).not.toContain('FeatureCollection')
    const stored = store.load('big').snapshot!.layers[0]!.data.features
    expect(stored[0]!.properties).toEqual({ city: '甲' })
    expect(stored[1]!.properties).toEqual({ city: '乙' })
    expect(stored[2]!.properties).toEqual({ city: '城市-2', index: 2 })
  })
})

describe('feature patch derivation', () => {
  it('derives a patch for every content edit and nothing for whole-layer edits', () => {
    const derive = featurePatchFor
    const revision = randomUUID()
    expect(derive('update_feature_properties', { layerId: 'a', featureId: 1, expectedRevision: revision, properties: null }, {}))
      .toEqual({ op: 'properties', layerId: 'a', featureId: 1, expectedRevision: revision, properties: null })
    expect(derive('replace_feature_geometry', { layerId: 'a', featureId: 1, expectedRevision: revision, geometry: null,
      allowDimensionLoss: true }, {})).toEqual({ op: 'geometry', layerId: 'a', featureId: 1, expectedRevision: revision, geometry: null })
    expect(derive('delete_feature', { layerId: 'a', featureId: 1, expectedRevision: revision }, {}))
      .toEqual({ op: 'delete', layerId: 'a', featureId: 1, expectedRevision: revision })
    expect(derive('insert_feature', { layerId: 'a', feature: { type: 'Feature', geometry: point(0, 0) } }, { featureId: 'x' }))
      .toEqual({ op: 'insert', layerId: 'a', feature: { type: 'Feature', id: 'x', geometry: point(0, 0) } })
    expect(derive('apply_batch_attributes', { layerId: 'a', targets: [{ featureId: 1, expectedRevision: revision }],
      unset: ['city'] }, {})).toEqual({ op: 'attributes', layerId: 'a',
      targets: [{ featureId: 1, expectedRevision: revision }], unset: ['city'] })
    // Whole-layer and non-feature edits keep the full snapshot.
    for (const action of ['add_geojson_layer', 'remove_layer', 'set_layer_visibility', 'set_view'] as const)
      expect(derive(action, { id: 'a', featureId: 1, expectedRevision: revision }, {})).toBeUndefined()
    // Degenerate input falls back instead of sending a patch the Runtime would reject.
    expect(derive('update_feature_properties', { layerId: 'a', featureId: 1, expectedRevision: revision }, {})).toBeUndefined()
    expect(derive('insert_feature', { layerId: 'a', feature: { type: 'Feature', geometry: point(0, 0) } }, {})).toBeUndefined()
    expect(derive('apply_batch_attributes', { layerId: 'a', targets: [] }, {})).toBeUndefined()
  })
})
