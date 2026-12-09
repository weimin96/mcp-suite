import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { FileAssetStore, type GeoJsonFeatureCollection } from './asset-store.js'
import {
  countGeoJsonCoordinates, createMapPreview, createMapPreviewFromFile,
  MAP_PREVIEW_MAX_BYTES, MAP_PREVIEW_MAX_COORDINATES, MapPreviewLimitError,
} from './asset-geojson-preview.js'

function highDensityRing(count: number): number[][] {
  const ring = Array.from({ length: count }, (_, index) => {
    const angle = index / count * 2 * Math.PI
    const radius = 0.25 + Math.sin(angle * 23) * 0.008
    return [114 + radius * Math.cos(angle), 22 + radius * Math.sin(angle)]
  })
  ring.push([...ring[0]!])
  return ring
}

function mapWithRing(size: number): GeoJsonFeatureCollection {
  return {
    type: 'FeatureCollection',
    features: [{
      type: 'Feature', id: 'local-1',
      properties: { name: '行政区划「测试」', note: '包含括号 { [ ] } 和转义 " 符号' },
      geometry: { type: 'Polygon', coordinates: [highDensityRing(size)] },
    }],
  }
}

describe('bounded GeoJSON map preview', () => {
  it('keeps original geometry unchanged and reduces a >100k-vertex polygon for display', () => {
    const original = mapWithRing(130_000)
    const vertexCount = countGeoJsonCoordinates(original)
    expect(vertexCount).toBeGreaterThan(MAP_PREVIEW_MAX_COORDINATES)
    const source = JSON.stringify(original)
    expect(source.length).toBeLessThan(MAP_PREVIEW_MAX_BYTES)
    const preview = createMapPreview(
      original, Buffer.byteLength(source), [113.7, 21.7, 114.3, 22.3],
    )
    expect(preview).toBeDefined()
    const output = JSON.parse(new TextDecoder().decode(preview)) as GeoJsonFeatureCollection
    expect(preview!.byteLength).toBeLessThanOrEqual(MAP_PREVIEW_MAX_BYTES)
    expect(countGeoJsonCoordinates(output)).toBeLessThanOrEqual(MAP_PREVIEW_MAX_COORDINATES)
    expect(output.features[0]?.id).toBe('local-1')
    expect(output.features[0]?.properties).toEqual(original.features[0]?.properties)
    expect(output.features[0]?.geometry?.type).toBe('Polygon')
    const ring = (output.features[0]?.geometry?.coordinates as number[][][])[0]!
    expect(ring.length).toBeGreaterThanOrEqual(4)
    expect(ring[0]).toEqual(ring[ring.length - 1])
    expect(countGeoJsonCoordinates(original)).toBe(vertexCount)
  })

  it('leaves small features untouched', () => {
    const data: GeoJsonFeatureCollection = {
      type: 'FeatureCollection',
      features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [114, 22] }, properties: {} }],
    }
    expect(createMapPreview(data, Buffer.byteLength(JSON.stringify(data)), [114, 22, 114, 22])).toBeUndefined()
  })

  it('rejects geometry that cannot be safely simplified instead of crashing the renderer', () => {
    const data: GeoJsonFeatureCollection = {
      type: 'FeatureCollection',
      features: [{ type: 'Feature', geometry: {
        type: 'MultiPoint',
        coordinates: Array.from({ length: MAP_PREVIEW_MAX_COORDINATES + 1 },
          (_, index) => [114 + (index % 300) / 1000, 22 + Math.floor(index / 300) / 1000]),
      }, properties: {} }],
    }
    expect(() => createMapPreview(data, JSON.stringify(data).length, [114, 22, 115, 23]))
      .toThrow(MapPreviewLimitError)
  })

  it('parses existing multi-feature files across read chunks without loading the whole file', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'cesium-preview-file-'))
    const path = join(directory, 'data.geojson')
    try {
      const a = mapWithRing(18_000)
      a.features.push({
        type: 'Feature', id: 'multi',
        geometry: {
          type: 'MultiPolygon',
          coordinates: [[
            [[114, 22], [114.5, 22], [114.5, 22.5], [114, 22.5], [114, 22]],
            [[114.1, 22.1], [114.15, 22.1], [114.15, 22.15], [114.1, 22.15], [114.1, 22.1]],
          ]],
        },
        properties: { title: 'a}{ "quoted" \\\\ value' },
      })
      writeFileSync(path, JSON.stringify(a))
      expect(readFileSync(path).byteLength).toBeGreaterThan(256 * 1024)
      const preview = await createMapPreviewFromFile(path, [113.7, 21.7, 114.6, 22.6])
      const parsed = JSON.parse(new TextDecoder().decode(preview)) as GeoJsonFeatureCollection
      expect(parsed.features).toHaveLength(2)
      expect(parsed.features[0]?.properties?.name).toBe('行政区划「测试」')
      expect(parsed.features[1]?.properties).toEqual(a.features[1]?.properties)
      expect(parsed.features[1]?.geometry?.type).toBe('MultiPolygon')
      expect(countGeoJsonCoordinates(parsed)).toBeLessThan(countGeoJsonCoordinates(a))
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('lazily creates and reuses a preview sidecar for existing large-vertex assets', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'cesium-preview-legacy-'))
    try {
      const geoJson = mapWithRing(115_000)
      const first = new FileAssetStore({ directory })
      const asset = first.createGeoJsonArtifact({
        sessionId: 'owner',
        fileName: 'boundaries.geojson',
        geoJson,
        metadata: { bbox: [113.7, 21.7, 114.3, 22.3], featureCount: 1, crs: 'EPSG:4326' },
      })
      const path = join(directory, asset.assetId, 'preview.geojson')
      expect(existsSync(path)).toBe(false)
      const recovered = new FileAssetStore({ directory })
      expect(await recovered.openMapPreview('not-owner', asset.assetId)).toBeUndefined()
      const [a, b] = await Promise.all([
        recovered.openMapPreview('owner', asset.assetId),
        recovered.openMapPreview('owner', asset.assetId),
      ])
      expect(a?.simplified).toBe(true)
      expect(b?.simplified).toBe(true)
      // Consume both response streams before deleting the asset directory.
      for (const response of [a, b]) {
        const chunks: Uint8Array[] = []
        for await (const chunk of response!.stream) chunks.push(chunk as Uint8Array)
        expect(Buffer.concat(chunks).byteLength).toBeGreaterThan(0)
      }
      expect(existsSync(path)).toBe(true)
      const preview = JSON.parse(readFileSync(path, 'utf8')) as GeoJsonFeatureCollection
      expect(countGeoJsonCoordinates(preview)).toBeLessThan(MAP_PREVIEW_MAX_COORDINATES)
      // The original full resolution is still available for precise GIS consumers.
      expect(countGeoJsonCoordinates(recovered.getGeoJson('owner', asset.assetId)!)).toBe(115_001)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
