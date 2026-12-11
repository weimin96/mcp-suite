import { describe, expect, it } from 'vitest'
import { parseGeoJsonUpload } from './geojson-upload.js'

const encoded = (input: unknown) => new TextEncoder().encode(JSON.stringify(input))

describe('GeoJSON manual upload validation', () => {
  it('normalizes one GeoJSON feature into an asset-ready collection', () => {
    const result = parseGeoJsonUpload(encoded({
      type: 'Feature', geometry: { type: 'Point', coordinates: [114.12, 22.55] },
      properties: { name: 'sample' },
    }))
    expect(result.type).toBe('FeatureCollection')
    expect(result.features).toHaveLength(1)
    expect(result.features[0]?.properties).toEqual({ name: 'sample' })
  })

  it('rejects malformed coordinates, unsupported CRS and non-GeoJSON JSON', () => {
    expect(() => parseGeoJsonUpload(encoded({
      type: 'FeatureCollection', features: [{ type: 'Feature',
        geometry: { type: 'Point', coordinates: [Number.NaN, 22.55] }, properties: {} }],
    }))).toThrow()
    expect(() => parseGeoJsonUpload(encoded({
      type: 'FeatureCollection', crs: { type: 'name', properties: { name: 'EPSG:3857' } },
      features: [],
    }))).toThrow(/WGS 84/)
    expect(() => parseGeoJsonUpload(encoded({ foo: 'bar' }))).toThrow(/GeoJSON/)
  })
})
