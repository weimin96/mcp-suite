import { describe, expect, it } from 'vitest'
import { strToU8, zipSync } from 'fflate'

import { MemoryAssetStore, parseShapefileZip } from './asset-store.js'

const WGS84_PRJ = 'GEOGCS["WGS 84",DATUM["WGS_1984",SPHEROID["WGS 84",6378137,298.257223563]],PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]]'

function pointShp(x: number, y: number): Uint8Array {
  const buffer = Buffer.alloc(128)
  buffer.writeInt32BE(9994, 0)
  buffer.writeInt32BE(64, 24)
  buffer.writeInt32LE(1000, 28)
  buffer.writeInt32LE(1, 32)
  buffer.writeDoubleLE(x, 36)
  buffer.writeDoubleLE(y, 44)
  buffer.writeDoubleLE(x, 52)
  buffer.writeDoubleLE(y, 60)
  buffer.writeInt32BE(1, 100)
  buffer.writeInt32BE(10, 104)
  buffer.writeInt32LE(1, 108)
  buffer.writeDoubleLE(x, 112)
  buffer.writeDoubleLE(y, 120)
  return new Uint8Array(buffer)
}

function pointShx(recordCount = 1): Uint8Array {
  const buffer = Buffer.alloc(100 + recordCount * 8)
  buffer.writeInt32BE(9994, 0)
  buffer.writeInt32BE(buffer.length / 2, 24)
  buffer.writeInt32LE(1000, 28)
  buffer.writeInt32LE(1, 32)
  for (let index = 0; index < recordCount; index++) {
    buffer.writeInt32BE(54 + index * 14, 100 + index * 8)
    buffer.writeInt32BE(10, 104 + index * 8)
  }
  return new Uint8Array(buffer)
}

function pointDbf(name = 'Test'): Uint8Array {
  const buffer = Buffer.alloc(77, 0)
  buffer[0] = 3
  buffer.writeUInt32LE(1, 4)
  buffer.writeUInt16LE(65, 8)
  buffer.writeUInt16LE(11, 10)
  Buffer.from('name').copy(buffer, 32)
  buffer[43] = 'C'.charCodeAt(0)
  buffer[48] = 10
  buffer[64] = 0x0d
  buffer[65] = 0x20
  Buffer.from(name.slice(0, 10).padEnd(10, ' ')).copy(buffer, 66)
  buffer[76] = 0x1a
  return new Uint8Array(buffer)
}

function validShapefileZip(options: {
  prefix?: string
  prj?: boolean
  shx?: boolean
  extra?: Record<string, Uint8Array>
} = {}): Uint8Array {
  const prefix = options.prefix ?? 'sample'
  return zipSync({
    [`${prefix}.shp`]: pointShp(114.05, 22.54),
    ...(options.shx === false ? {} : { [`${prefix}.shx`]: pointShx() }),
    [`${prefix}.dbf`]: pointDbf(),
    ...(options.prj === false ? {} : { [`${prefix}.prj`]: strToU8(WGS84_PRJ) }),
    [`${prefix}.cpg`]: strToU8('UTF-8'),
    ...(options.extra ?? {}),
  })
}

describe('parseShapefileZip', () => {
  it('parses one shapefile dataset into WGS84 GeoJSON metadata', async () => {
    const parsed = await parseShapefileZip(validShapefileZip())

    expect(parsed.geoJson).toMatchObject({
      type: 'FeatureCollection',
      features: [{
        geometry: {
          type: 'Point',
          coordinates: [expect.closeTo(114.05), expect.closeTo(22.54)],
        },
        properties: { name: 'Test' },
      }],
    })
    expect(parsed.metadata).toEqual({
      bbox: [expect.closeTo(114.05), expect.closeTo(22.54), expect.closeTo(114.05), expect.closeTo(22.54)],
      crs: 'EPSG:4326',
      featureCount: 1,
      geometryTypes: ['Point'],
      fields: [{ name: 'name', type: 'string' }],
    })
  })

  it('requires the standard SHP sidecars and refuses to guess a missing CRS', async () => {
    await expect(parseShapefileZip(validShapefileZip({ prj: false })))
      .rejects.toThrow('Missing required .prj')
  })

  it('parses a valid dataset when the optional SHX index is missing', async () => {
    const parsed = await parseShapefileZip(validShapefileZip({ shx: false }))
    expect(parsed.metadata.featureCount).toBe(1)
    expect(parsed.geoJson.features[0]?.geometry).toMatchObject({
      type: 'Point',
      coordinates: [expect.closeTo(114.05), expect.closeTo(22.54)],
    })
  })

  it('ignores macOS ZIP metadata and AppleDouble sidecar files', async () => {
    const zip = validShapefileZip({
      extra: {
        '__MACOSX/._sample.shp': strToU8('apple-double'),
        '__MACOSX/._sample.dbf': strToU8('apple-double'),
        '__MACOSX/.DS_Store': strToU8('metadata'),
        '.DS_Store': strToU8('metadata'),
      },
    })
    const parsed = await parseShapefileZip(zip)
    expect(parsed.metadata.featureCount).toBe(1)
  })

  it('rejects an invalid .prj instead of silently treating coordinates as WGS84', async () => {
    const zip = validShapefileZip({
      extra: { 'sample.prj': strToU8('NOT_A_VALID_CRS') },
    })
    await expect(parseShapefileZip(zip)).rejects.toThrow('Invalid .prj CRS definition')
  })

  it('rejects archives containing multiple shapefile datasets', async () => {
    const zip = validShapefileZip({
      extra: {
        'other.shp': pointShp(120, 30),
        'other.shx': pointShx(),
        'other.dbf': pointDbf('Other'),
        'other.prj': strToU8(WGS84_PRJ),
      },
    })
    await expect(parseShapefileZip(zip)).rejects.toThrow('exactly one .shp')
  })

  it('rejects path traversal names before accepting archive contents', async () => {
    const zip = validShapefileZip({
      extra: { '../escape.txt': strToU8('nope') },
    })
    await expect(parseShapefileZip(zip)).rejects.toThrow('Unsafe ZIP entry path')
  })

  it('enforces a decompressed-size budget before parsing', async () => {
    const zip = validShapefileZip({
      extra: { 'large.bin': new Uint8Array(2048) },
    })
    await expect(parseShapefileZip(zip, { maxDecompressedBytes: 1024 }))
      .rejects.toThrow('decompressed size limit')
  })

  it('enforces the feature-count limit from SHP records before parsing', async () => {
    const zip = validShapefileZip()
    await expect(parseShapefileZip(zip, { maxFeatures: 0 }))
      .rejects.toThrow('feature count exceeds limit')
  })

  it('ignores an invalid SHX index because SHP record preflight is authoritative', async () => {
    const zip = validShapefileZip({
      extra: { 'sample.shx': new Uint8Array(100) },
    })
    const parsed = await parseShapefileZip(zip)
    expect(parsed.metadata.featureCount).toBe(1)
  })
})

describe('MemoryAssetStore', () => {
  it('stores source ZIP and generated GeoJSON under one session-owned asset id', async () => {
    const store = new MemoryAssetStore()
    const asset = await store.createShapefileZip({
      sessionId: 'thread-a',
      fileName: 'roads.zip',
      mimeType: 'application/zip',
      bytes: validShapefileZip(),
    })

    expect(asset).toMatchObject({
      sessionId: 'thread-a',
      name: 'roads.zip',
      format: 'shapefile',
      mimeType: 'application/zip',
      metadata: {
        crs: 'EPSG:4326',
        featureCount: 1,
      },
    })
    expect(store.list('thread-a')).toHaveLength(1)
    expect(store.getGeoJson('thread-a', asset.assetId)).toMatchObject({
      type: 'FeatureCollection',
    })
    expect(store.getSource('thread-a', asset.assetId)).toEqual(expect.any(Uint8Array))
  })

  it('does not expose an asset to a different session', async () => {
    const store = new MemoryAssetStore()
    const asset = await store.createShapefileZip({
      sessionId: 'thread-a',
      fileName: 'roads.zip',
      bytes: validShapefileZip(),
    })

    expect(store.get('thread-b', asset.assetId)).toBeUndefined()
    expect(store.getGeoJson('thread-b', asset.assetId)).toBeUndefined()
    expect(store.delete('thread-b', asset.assetId)).toBe(false)
    expect(store.get('thread-a', asset.assetId)).toBeDefined()
  })

  it('stores generated PNG and JSON exports as downloadable assets', () => {
    const store = new MemoryAssetStore({ now: () => 1234 })
    const png = store.createArtifact({
      sessionId: 'thread-a',
      fileName: 'map.png',
      format: 'png',
      mimeType: 'image/png',
      bytes: new Uint8Array([137, 80, 78, 71]),
      metadata: { width: 800, height: 600 },
    })
    const json = store.createArtifact({
      sessionId: 'thread-a',
      fileName: 'scene.json',
      format: 'json',
      mimeType: 'application/json',
      bytes: new TextEncoder().encode('{"ok":true}'),
    })

    expect(png).toMatchObject({
      sessionId: 'thread-a',
      name: 'map.png',
      format: 'png',
      mimeType: 'image/png',
      metadata: { width: 800, height: 600 },
      createdAt: new Date(1234).toISOString(),
    })
    expect(json.format).toBe('json')
    expect(store.getSource('thread-a', png.assetId)).toEqual(new Uint8Array([137, 80, 78, 71]))
    expect(new TextDecoder().decode(store.getSource('thread-a', json.assetId))).toBe('{"ok":true}')
  })

  it('stores generated GeoJSON with both source bytes and structured representation', () => {
    const store = new MemoryAssetStore()
    const geoJson = {
      type: 'FeatureCollection' as const,
      features: [{
        type: 'Feature' as const,
        geometry: { type: 'Point', coordinates: [114, 22] },
        properties: { name: 'A' },
      }],
    }
    const asset = store.createGeoJsonArtifact({
      sessionId: 'thread-a',
      fileName: 'selection.geojson',
      geoJson,
      metadata: { featureCount: 1, geometryTypes: ['Point'], crs: 'EPSG:4326' },
    })

    expect(asset).toMatchObject({ format: 'geojson', mimeType: 'application/geo+json' })
    expect(store.getGeoJson('thread-a', asset.assetId)).toEqual(geoJson)
    expect(new TextDecoder().decode(store.getSource('thread-a', asset.assetId))).toContain('FeatureCollection')
  })

  it('applies the same byte budget to generated artifacts', () => {
    const store = new MemoryAssetStore({ maxUploadBytes: 3 })
    expect(() => store.createArtifact({
      sessionId: 'thread-a',
      fileName: 'large.json',
      format: 'json',
      mimeType: 'application/json',
      bytes: new Uint8Array(4),
    })).toThrow('Asset exceeds size limit')
  })

  it('bounds asset count per session without blocking another session', () => {
    const store = new MemoryAssetStore({ maxAssetsPerSession: 1 })
    store.createArtifact({
      sessionId: 'thread-a',
      fileName: 'a.json',
      format: 'json',
      mimeType: 'application/json',
      bytes: new Uint8Array([1]),
    })

    expect(() => store.createArtifact({
      sessionId: 'thread-a',
      fileName: 'b.json',
      format: 'json',
      mimeType: 'application/json',
      bytes: new Uint8Array([2]),
    })).toThrow('Asset count exceeds session limit')

    expect(() => store.createArtifact({
      sessionId: 'thread-b',
      fileName: 'c.json',
      format: 'json',
      mimeType: 'application/json',
      bytes: new Uint8Array([3]),
    })).not.toThrow()
  })

  it('bounds stored bytes per session and across the Runtime', () => {
    const store = new MemoryAssetStore({
      maxBytesPerSession: 4,
      maxTotalBytes: 6,
    })
    store.createArtifact({
      sessionId: 'thread-a',
      fileName: 'a.bin',
      format: 'json',
      mimeType: 'application/octet-stream',
      bytes: new Uint8Array(3),
    })
    expect(() => store.createArtifact({
      sessionId: 'thread-a',
      fileName: 'b.bin',
      format: 'json',
      mimeType: 'application/octet-stream',
      bytes: new Uint8Array(2),
    })).toThrow('Asset storage exceeds session limit')

    store.createArtifact({
      sessionId: 'thread-b',
      fileName: 'c.bin',
      format: 'json',
      mimeType: 'application/octet-stream',
      bytes: new Uint8Array(3),
    })
    expect(() => store.createArtifact({
      sessionId: 'thread-c',
      fileName: 'd.bin',
      format: 'json',
      mimeType: 'application/octet-stream',
      bytes: new Uint8Array(1),
    })).toThrow('Asset storage exceeds Runtime limit')
  })
})
