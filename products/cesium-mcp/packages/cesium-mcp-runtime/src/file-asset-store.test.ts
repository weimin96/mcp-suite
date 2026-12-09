import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { FileAssetStore } from './asset-store.js'

const temporaryDirectories: string[] = []

function tempDir(): string {
  const directory = mkdtempSync(join(tmpdir(), 'cesium-assets-'))
  temporaryDirectories.push(directory)
  return directory
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

describe('FileAssetStore', () => {
  it('restores generated artifacts and GeoJSON across store instances', () => {
    const directory = tempDir()
    const first = new FileAssetStore({ directory, now: () => 1_000 })
    const png = first.createArtifact({
      sessionId: 'thread-a',
      fileName: 'map.png',
      format: 'png',
      mimeType: 'image/png',
      bytes: new Uint8Array([137, 80, 78, 71]),
      metadata: { width: 800, height: 600 },
    })
    const geo = first.createGeoJsonArtifact({
      sessionId: 'thread-a',
      fileName: 'selection.geojson',
      geoJson: {
        type: 'FeatureCollection',
        features: [{
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [114, 22] },
          properties: { name: 'A' },
        }],
      },
      metadata: { featureCount: 1, crs: 'EPSG:4326' },
    })
    expect(existsSync(join(directory, geo.assetId, 'source.bin'))).toBe(true)
    expect(existsSync(join(directory, geo.assetId, 'data.geojson'))).toBe(false)

    const second = new FileAssetStore({ directory })
    expect(second.list('thread-a')).toHaveLength(2)
    expect(second.getSource('thread-a', png.assetId)).toEqual(new Uint8Array([137, 80, 78, 71]))
    expect(second.getGeoJson('thread-a', geo.assetId)).toMatchObject({
      type: 'FeatureCollection',
      features: [{ properties: { name: 'A' } }],
    })
    expect(second.get('thread-b', png.assetId)).toBeUndefined()
  })

  it('deletes every asset owned by an expired session without touching another session', () => {
    const directory = tempDir()
    const store = new FileAssetStore({ directory })
    const a1 = store.createArtifact({
      sessionId: 'thread-a',
      fileName: 'a.json',
      format: 'json',
      mimeType: 'application/json',
      bytes: new TextEncoder().encode('{}'),
    })
    store.createArtifact({
      sessionId: 'thread-a',
      fileName: 'b.json',
      format: 'json',
      mimeType: 'application/json',
      bytes: new TextEncoder().encode('{}'),
    })
    const b1 = store.createArtifact({
      sessionId: 'thread-b',
      fileName: 'c.json',
      format: 'json',
      mimeType: 'application/json',
      bytes: new TextEncoder().encode('{}'),
    })

    expect(store.deleteSession('thread-a')).toBe(2)
    expect(store.get('thread-a', a1.assetId)).toBeUndefined()
    expect(store.get('thread-b', b1.assetId)).toBeDefined()

    const restored = new FileAssetStore({ directory })
    expect(restored.list('thread-a')).toEqual([])
    expect(restored.list('thread-b')).toHaveLength(1)
  })

  it('applies session quotas to assets restored from disk', () => {
    const directory = tempDir()
    const first = new FileAssetStore({ directory, maxAssetsPerSession: 1 })
    first.createArtifact({
      sessionId: 'thread-a',
      fileName: 'a.json',
      format: 'json',
      mimeType: 'application/json',
      bytes: new TextEncoder().encode('{}'),
    })

    const second = new FileAssetStore({ directory, maxAssetsPerSession: 1 })
    expect(() => second.createArtifact({
      sessionId: 'thread-a',
      fileName: 'b.json',
      format: 'json',
      mimeType: 'application/json',
      bytes: new TextEncoder().encode('{}'),
    })).toThrow('Asset count exceeds session limit')
    expect(() => second.createArtifact({
      sessionId: 'thread-b',
      fileName: 'c.json',
      format: 'json',
      mimeType: 'application/json',
      bytes: new TextEncoder().encode('{}'),
    })).not.toThrow()
  })

  it('reports a missing backing file before opening a download stream', () => {
    const directory = tempDir()
    const store = new FileAssetStore({ directory })
    const asset = store.createArtifact({
      sessionId: 'thread-a',
      fileName: 'scene.json',
      format: 'json',
      mimeType: 'application/json',
      bytes: new TextEncoder().encode('{}'),
    })

    rmSync(join(directory, asset.assetId, 'source.bin'))

    expect(store.getSource('thread-a', asset.assetId)).toBeUndefined()
    expect(store.openSource('thread-a', asset.assetId)).toBeUndefined()
  })
})
