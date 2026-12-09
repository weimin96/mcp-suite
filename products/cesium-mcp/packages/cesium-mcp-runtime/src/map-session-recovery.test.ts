import { describe, expect, it } from 'vitest'

import { MemoryAssetStore } from './asset-store.js'
import { buildMapSessionRestorePayload } from './map-session-recovery.js'
import type { MapSessionState } from './map-session.js'

function state(overrides: Partial<MapSessionState> = {}): MapSessionState {
  return {
    sessionId: 'thread-a',
    revision: 3,
    connected: false,
    notes: [],
    assets: [],
    layers: [],
    recentEvents: [],
    createdAt: '2026-09-21T00:00:00.000Z',
    updatedAt: '2026-09-21T00:00:00.000Z',
    ...overrides,
  }
}

describe('buildMapSessionRestorePayload', () => {
  it('projects final model layer visibility into the restored 3D entity', () => {
    const payload = buildMapSessionRestorePayload(state({
      layers: [{ id: 'model-1', visible: false }],
      entities: [{ entityId: 'id-1', layerId: 'model-1', action: 'addModel',
        createParams: { longitude: 114, latitude: 22, url: '/assets/model.glb' },
        updateParams: { scale: 2, show: true } }],
    }), new MemoryAssetStore())
    expect(payload?.entities).toEqual([expect.objectContaining({
      entityId: 'id-1', updateParams: { scale: 2, show: false },
    })])
  })

  it('replays 3D model and polyline Entity intents without any asset-backed layers', () => {
    const entities = [
      { entityId: 'model_01', layerId: 'model_model_01', action: 'addModel' as const,
        createParams: { longitude: 113, latitude: 23, height: 20, url: 'https://example.com/a.glb' },
        updateParams: { scale: 2 } },
      { entityId: 'line_01', layerId: 'polyline_line_01', action: 'addPolyline' as const,
        createParams: { coordinates: [[114, 23], [115, 24]] } },
    ]
    const payload = buildMapSessionRestorePayload(state({ entities }), new MemoryAssetStore())
    expect(payload).toEqual({ revision: 3, notes: [], layers: [], entities })
  })

  it('restores view, selection and only layers backed by owned assets', () => {
    const assets = new MemoryAssetStore()
    const asset = assets.createGeoJsonArtifact({
      sessionId: 'thread-a',
      fileName: 'roads.geojson',
      geoJson: { type: 'FeatureCollection', features: [] },
    })
    const payload = buildMapSessionRestorePayload(state({
      lastView: {
        longitude: 114,
        latitude: 22.5,
        height: 1000,
        heading: 0,
        pitch: -45,
        roll: 0,
      },
      selection: {
        id: 'selection-1',
        kind: 'bbox',
        bbox: [113, 22, 114, 23],
        bufferMeters: 50,
        revision: 2,
        updatedAt: '2026-09-21T00:00:00.000Z',
      },
      layers: [
        {
          id: 'asset-layer',
          name: 'Roads',
          visible: false,
          dataRefId: asset.assetId,
          style: { layerStyle: { color: '#ff0000' } },
        },
        { id: 'inline-layer', name: 'Inline only', visible: true },
        { id: 'missing-asset-layer', dataRefId: 'asset_missing' },
      ],
    }), assets)

    expect(payload).toEqual({
      revision: 3,
      notes: [],
      entities: [],
      lastView: {
        longitude: 114,
        latitude: 22.5,
        height: 1000,
        heading: 0,
        pitch: -45,
        roll: 0,
      },
      selection: {
        selectionId: 'selection-1',
        kind: 'bbox',
        bbox: [113, 22, 114, 23],
        bufferMeters: 50,
      },
      layers: [{
        id: 'asset-layer',
        assetId: asset.assetId,
        assetPath: expect.stringContaining(`/api/assets/${asset.assetId}/data.geojson`),
        name: 'Roads',
        visible: false,
        styleUpdates: { layerStyle: { color: '#ff0000' } },
      }],
    })
  })

  it('separates legacy creation style from update buckets and restores cluster options', () => {
    const assets = new MemoryAssetStore()
    const asset = assets.createGeoJsonArtifact({
      sessionId: 'thread-a',
      fileName: 'places.geojson',
      geoJson: { type: 'FeatureCollection', features: [] },
    })

    const payload = buildMapSessionRestorePayload(state({
      layers: [{
        id: 'places',
        dataRefId: asset.assetId,
        color: '#ff0000',
        style: {
          color: '#ff0000',
          opacity: 0.6,
          layerStyle: { color: '#0000ff' },
          clusterStyle: { pixelRange: 96 },
        },
        cluster: { enabled: true, pixelRange: 80, minimumClusterSize: 4 },
      }],
    }), assets)

    expect(payload?.layers[0]).toMatchObject({
      loadOptions: {
        style: { color: '#ff0000', opacity: 0.6 },
        cluster: { enabled: true, pixelRange: 80, minimumClusterSize: 4 },
      },
      styleUpdates: {
        layerStyle: { color: '#0000ff' },
        clusterStyle: { pixelRange: 96 },
      },
    })
  })

  it('restores persisted note markers with their stable IDs and anchors', () => {
    const payload = buildMapSessionRestorePayload(state({
      notes: [{
        id: 'note-1',
        text: '重点看这里',
        selectionId: 'selection-1',
        anchor: [114.05, 22.55],
        mapRevision: 2,
        createdAt: '2026-09-21T00:00:00.000Z',
        source: 'user',
      }],
    }), new MemoryAssetStore())

    expect(payload).toEqual({
      revision: 3,
      entities: [],
      notes: [{
        id: 'note-1',
        text: '重点看这里',
        selectionId: 'selection-1',
        anchor: [114.05, 22.55],
      }],
      layers: [],
    })
  })

  it('does not send an empty restore command', () => {
    expect(buildMapSessionRestorePayload(state(), new MemoryAssetStore())).toBeUndefined()
  })
})
