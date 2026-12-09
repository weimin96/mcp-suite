import { describe, expect, it, vi } from 'vitest'

import { MemoryAssetStore } from './asset-store.js'
import { createMapArtifact } from './map-artifact.js'
import type { MapSessionState } from './map-session.js'

function session(overrides: Partial<MapSessionState> = {}): MapSessionState {
  return {
    sessionId: 'thread-a',
    revision: 1,
    connected: true,
    notes: [],
    assets: [],
    layers: [],
    recentEvents: [],
    createdAt: '2026-09-21T00:00:00.000Z',
    updatedAt: '2026-09-21T00:00:00.000Z',
    ...overrides,
  }
}

describe('createMapArtifact', () => {
  it('stores a browser screenshot as PNG without returning base64', async () => {
    const store = new MemoryAssetStore({ now: () => Date.UTC(2026, 8, 21) })
    const runBrowserCommand = vi.fn().mockResolvedValue({
      success: true,
      data: {
        dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
        width: 800,
        height: 600,
      },
    })

    const result = await createMapArtifact({
      sessionId: 'thread-a',
      input: { type: 'view', format: 'png' },
      state: session(),
      store,
      runBrowserCommand,
    })

    expect(runBrowserCommand).toHaveBeenCalledWith('screenshot', { full: true })
    expect(result.asset).toMatchObject({
      format: 'png',
      mimeType: 'image/png',
      metadata: { width: 800, height: 600, artifactType: 'view' },
    })
    expect(result).not.toHaveProperty('dataUrl')
    expect(store.getSource('thread-a', result.asset.assetId)?.byteLength).toBeGreaterThan(0)
  })

  it('stores exportScene output as JSON', async () => {
    const store = new MemoryAssetStore()
    const runBrowserCommand = vi.fn().mockResolvedValue({
      success: true,
      data: { view: { longitude: 114 }, layers: [], entities: [], timestamp: 'now' },
    })

    const result = await createMapArtifact({
      sessionId: 'thread-a',
      input: { type: 'scene', format: 'json' },
      state: session(),
      store,
      runBrowserCommand,
    })

    expect(runBrowserCommand).toHaveBeenCalledWith('exportScene', {})
    expect(result.asset).toMatchObject({ format: 'json', metadata: { artifactType: 'scene' } })
    expect(new TextDecoder().decode(store.getSource('thread-a', result.asset.assetId))).toContain('longitude')
  })

  it('exports the current bbox selection as GeoJSON without a browser round trip', async () => {
    const store = new MemoryAssetStore()
    const runBrowserCommand = vi.fn()
    const result = await createMapArtifact({
      sessionId: 'thread-a',
      input: { type: 'selection', format: 'geojson' },
      state: session({
        selection: {
          id: 'selection-1',
          kind: 'bbox',
          bbox: [113, 22, 114, 23],
          bufferMeters: 100,
          revision: 1,
          updatedAt: '2026-09-21T00:00:00.000Z',
        },
      }),
      store,
      runBrowserCommand,
    })

    expect(runBrowserCommand).not.toHaveBeenCalled()
    expect(store.getGeoJson('thread-a', result.asset.assetId)).toEqual({
      type: 'FeatureCollection',
      features: [{
        type: 'Feature',
        properties: {
          selectionId: 'selection-1',
          bufferMeters: 100,
        },
        geometry: {
          type: 'Polygon',
          coordinates: [[
            [113, 22], [114, 22], [114, 23], [113, 23], [113, 22],
          ]],
        },
      }],
    })
  })

  it('splits an antimeridian bbox into a GeoJSON MultiPolygon', async () => {
    const store = new MemoryAssetStore()
    const result = await createMapArtifact({
      sessionId: 'thread-a',
      input: { type: 'selection', format: 'geojson' },
      state: session({
        selection: {
          id: 'selection-dateline',
          kind: 'bbox',
          bbox: [179, -10, -179, 10],
          revision: 1,
          updatedAt: '2026-09-21T00:00:00.000Z',
        },
      }),
      store,
      runBrowserCommand: vi.fn(),
    })

    expect(store.getGeoJson('thread-a', result.asset.assetId)?.features[0]?.geometry).toEqual({
      type: 'MultiPolygon',
      coordinates: [
        [[[179, -10], [180, -10], [180, 10], [179, 10], [179, -10]]],
        [[[-180, -10], [-179, -10], [-179, 10], [-180, 10], [-180, -10]]],
      ],
    })
  })

  it('exports selected feature geometry through the internal browser primitive', async () => {
    const store = new MemoryAssetStore()
    const runBrowserCommand = vi.fn().mockResolvedValue({
      success: true,
      data: {
        type: 'FeatureCollection',
        features: [{
          type: 'Feature',
          properties: { name: 'A' },
          geometry: { type: 'Point', coordinates: [114, 22] },
        }],
      },
    })
    const state = session({
      selection: {
        id: 'selection-1',
        kind: 'polygon',
        polygon: [[113, 21], [115, 21], [115, 23]],
        revision: 1,
        updatedAt: '2026-09-21T00:00:00.000Z',
      },
    })

    const result = await createMapArtifact({
      sessionId: 'thread-a',
      input: {
        type: 'selected-features',
        format: 'geojson',
        layerIds: ['roads'],
        predicate: 'intersects',
      },
      state,
      store,
      runBrowserCommand,
    })

    expect(runBrowserCommand).toHaveBeenCalledWith('session.exportSelectedFeatures', {
      selection: { kind: 'polygon', polygon: state.selection!.polygon },
      layerIds: ['roads'],
      predicate: 'intersects',
      limit: 1000,
    })
    expect(result.asset).toMatchObject({
      format: 'geojson',
      metadata: { artifactType: 'selected-features', featureCount: 1 },
    })
  })

  it('rejects invalid type/format combinations and missing selections', async () => {
    const store = new MemoryAssetStore()
    await expect(createMapArtifact({
      sessionId: 'thread-a',
      input: { type: 'view', format: 'geojson' },
      state: session(),
      store,
      runBrowserCommand: vi.fn(),
    })).rejects.toThrow('view export requires png')

    await expect(createMapArtifact({
      sessionId: 'thread-a',
      input: { type: 'selection', format: 'geojson' },
      state: session(),
      store,
      runBrowserCommand: vi.fn(),
    })).rejects.toThrow('No active map selection')
  })
})
