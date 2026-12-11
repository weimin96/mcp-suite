import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { FileAssetStore } from './asset-store.js'
import { MapSessionManager } from './map-session.js'
import { WorkStore, WorkStoreError } from './work-store.js'

const directories: string[] = []

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'cesium-work-store-'))
  directories.push(directory)
  const assetStore = new FileAssetStore({ directory: join(directory, 'assets') })
  let now = Date.parse('2026-12-11T00:00:00.000Z')
  const mapSessions = new MapSessionManager({
    now: () => now,
    ttlMs: 24 * 60 * 60 * 1000,
    onSessionDeleted: sessionId => assetStore.deleteSession(sessionId),
  })
  const workStore = new WorkStore({ directory: join(directory, 'works'), assetStore, now: () => now })
  return {
    directory,
    assetStore,
    mapSessions,
    workStore,
    advance: (ms: number) => { now += ms },
  }
}

function seedSession(
  mapSessions: MapSessionManager,
  assetStore: FileAssetStore,
  sessionId: string,
  options: { visible?: boolean; note?: string } = {},
) {
  const asset = assetStore.createGeoJsonArtifact({
    sessionId,
    fileName: 'work-fixture.geojson',
    geoJson: {
      type: 'FeatureCollection',
      features: [{
        type: 'Feature',
        properties: { name: 'fixture' },
        geometry: { type: 'Point', coordinates: [114.0579, 22.5431] },
      }],
    },
  })
  mapSessions.registerVisualizationLayer(sessionId, 'asset_fixture', {
    assetId: asset.assetId,
    name: asset.name,
    format: asset.format,
    mimeType: asset.mimeType,
    size: asset.size,
    metadata: asset.metadata,
  }, {
    id: 'fixture-layer',
    name: 'Fixture layer',
    type: 'GeoJSON',
    visible: options.visible ?? true,
    color: '#2563EB',
    dataRefId: asset.assetId,
  })
  mapSessions.updateView(sessionId, {
    longitude: 114.0579,
    latitude: 22.5431,
    height: 12000,
    heading: 0,
    pitch: -45,
    roll: 0,
  })
  if (options.note) {
    mapSessions.applyBrowserEvent(sessionId, {
      eventId: 'note_fixture',
      type: 'note.submitted',
      payload: { text: options.note, assetId: asset.assetId },
    })
  }
  return asset
}

afterEach(async () => {
  while (directories.length) await rm(directories.pop()!, { recursive: true, force: true })
})

describe('WorkStore immutable versions', () => {
  it('saves independent immutable versions while the live session keeps changing', async () => {
    const { mapSessions, assetStore, workStore } = await fixture()
    const sessionId = 'work-session-v1'
    seedSession(mapSessions, assetStore, sessionId, { note: 'first note' })
    const spaceId = workStore.localSpaceId

    const first = workStore.save({
      spaceId,
      sessionId,
      state: mapSessions.get(sessionId)!,
      title: 'Fixture work',
      source: 'manual',
    })
    expect(first.created).toBe(true)
    expect(first.version.revision).toBe(1)
    expect(first.version.parentRevision).toBeUndefined()
    expect(first.version.snapshotRef).toBe(`cesium-work/${spaceId}/${first.work.workId}/v1`)
    expect(first.version.snapshotRef).not.toContain(sessionId)

    mapSessions.upsertLayer(sessionId, { id: 'fixture-layer', visible: false })
    const second = workStore.save({
      spaceId,
      sessionId,
      state: mapSessions.get(sessionId)!,
      workId: first.work.workId,
      source: 'ai',
    })
    expect(second.created).toBe(true)
    expect(second.version.revision).toBe(2)
    expect(second.version.parentRevision).toBe(1)

    const v1 = workStore.get(first.work.workId, 1)
    const v2 = workStore.get(first.work.workId, 2)
    expect(v1.snapshot.state.layers[0]?.visible).toBe(true)
    expect(v2.snapshot.state.layers[0]?.visible).toBe(false)
    expect(v1.version.snapshotDigest).not.toBe(v2.version.snapshotDigest)

    const unchanged = workStore.save({
      spaceId,
      sessionId,
      state: mapSessions.get(sessionId)!,
      workId: first.work.workId,
      source: 'ai',
    })
    expect(unchanged.created).toBe(false)
    expect(unchanged.version.revision).toBe(2)
  })

  it('survives Runtime restart and source-session asset cleanup', async () => {
    const { directory, mapSessions, assetStore, workStore } = await fixture()
    const sessionId = 'work-session-restart'
    const sourceAsset = seedSession(mapSessions, assetStore, sessionId, { note: 'keep this note' })
    const saved = workStore.save({
      spaceId: workStore.localSpaceId,
      sessionId,
      state: mapSessions.get(sessionId)!,
      title: 'Restart work',
      source: 'manual',
    })

    mapSessions.clear(sessionId)
    expect(assetStore.get(sessionId, sourceAsset.assetId)).toBeUndefined()

    const reopenedStore = new WorkStore({ directory: join(directory, 'works'), assetStore })
    const works = reopenedStore.list(saved.work.spaceId)
    expect(works).toHaveLength(1)
    expect(works[0]).toMatchObject({ workId: saved.work.workId, title: 'Restart work', headRevision: 1 })
    expect(works[0]!.versions[0]).toMatchObject({ revision: 1, source: 'manual', layerCount: 1, assetCount: 1 })

    const detail = reopenedStore.openSnapshot(saved.version.snapshotRef, saved.version.snapshotDigest)
    expect(detail.snapshot.state.notes[0]?.text).toBe('keep this note')
    expect(detail.snapshot.assets[0]?.asset.assetId).toBe(sourceAsset.assetId)

    const restoredSessions = new MapSessionManager()
    const restoredAssetStore = new FileAssetStore({ directory: join(directory, 'restored-assets') })
    const restoredStore = new WorkStore({
      directory: join(directory, 'works'),
      assetStore: restoredAssetStore,
    })
    const restoredDetail = restoredStore.openSnapshot(saved.version.snapshotRef)
    const remapped = restoredStore.materializeAssets(restoredDetail, 'restored-session')
    expect(remapped.size).toBe(1)
    const state = structuredClone(restoredDetail.snapshot.state)
    state.sessionId = 'restored-session'
    state.assets = state.assets.map(asset => ({ ...asset, assetId: remapped.get(asset.assetId) ?? asset.assetId }))
    state.layers = state.layers.map(layer => layer.dataRefId
      ? { ...layer, dataRefId: remapped.get(layer.dataRefId) ?? layer.dataRefId }
      : layer)
    state.notes = state.notes.map(note => note.assetId
      ? { ...note, assetId: remapped.get(note.assetId) ?? note.assetId }
      : note)
    restoredSessions.importSessionState(state)
    const restoredAssetId = restoredSessions.get('restored-session')?.layers[0]?.dataRefId
    expect(restoredAssetId).toBeDefined()
    expect(restoredAssetId).not.toBe(sourceAsset.assetId)
    const bytes = restoredAssetStore.getGeoJson('restored-session', restoredAssetId!)
    expect(bytes?.features[0]?.geometry).toEqual({ type: 'Point', coordinates: [114.0579, 22.5431] })
  })

  it('is independent from normal session TTL cleanup', async () => {
    const { mapSessions, assetStore, workStore, advance } = await fixture()
    const sessionId = 'ttl-independent'
    seedSession(mapSessions, assetStore, sessionId)
    const saved = workStore.save({
      spaceId: workStore.localSpaceId,
      sessionId,
      state: mapSessions.get(sessionId)!,
      title: 'TTL independent',
      source: 'manual',
    })
    advance(25 * 60 * 60 * 1000)
    expect(mapSessions.cleanupExpired()).toBe(1)
    expect(mapSessions.get(sessionId)).toBeUndefined()
    expect(workStore.list(saved.work.spaceId)).toHaveLength(1)
    expect(workStore.get(saved.work.workId).version.revision).toBe(1)
  })

  it('rejects a tampered snapshot and a mismatched share digest', async () => {
    const { directory, mapSessions, assetStore, workStore } = await fixture()
    const sessionId = 'tamper'
    seedSession(mapSessions, assetStore, sessionId)
    const saved = workStore.save({
      spaceId: workStore.localSpaceId,
      sessionId,
      state: mapSessions.get(sessionId)!,
      source: 'manual',
    })
    const snapshotPath = join(
      directory, 'works', 'spaces', saved.work.spaceId, saved.work.workId,
      'versions', String(saved.version.revision), 'snapshot.json',
    )
    await writeFile(snapshotPath, '{"formatVersion":1,"state":{},"assets":[]}', 'utf8')
    expect(() => workStore.get(saved.work.workId)).toThrow(WorkStoreError)
    await expect(async () => workStore.openSnapshot(saved.version.snapshotRef, '0'.repeat(64)))
      .rejects.toThrow(/摘要不匹配|校验失败/)
  })
})
