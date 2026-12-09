import { describe, expect, it } from 'vitest'
import { createStableId, isCoordinate, isValidSessionId, parseFeatureCollection } from './index.js'

describe('map-core domain validation', () => {
  it('accepts a valid WGS84 GeoJSON FeatureCollection', () => {
    const parsed = parseFeatureCollection({
      type: 'FeatureCollection',
      features: [{
        type: 'Feature',
        id: 'road-1',
        properties: { name: 'Road' },
        geometry: { type: 'LineString', coordinates: [[114, 22], [114.1, 22.1]] },
      }],
    })

    expect(parsed.features).toHaveLength(1)
    expect(parsed.features[0]?.id).toBe('road-1')
  })

  it('rejects invalid FeatureCollections and malformed feature entries', () => {
    expect(() => parseFeatureCollection({ type: 'Feature', geometry: null })).toThrow('FeatureCollection')
    expect(() => parseFeatureCollection({ type: 'FeatureCollection', features: [null] })).toThrow('index 0')
    expect(() => parseFeatureCollection({ type: 'FeatureCollection', features: [{ type: 'Feature' }] })).toThrow('not a valid')
  })

  it('enforces feature and serialized byte limits', () => {
    const collection = { type: 'FeatureCollection', features: [{ type: 'Feature', geometry: null }] }
    expect(() => parseFeatureCollection(collection, { maxFeatures: 0, maxSerializedBytes: 1000 })).toThrow('feature limit')
    expect(() => parseFeatureCollection(collection, { maxFeatures: 10, maxSerializedBytes: 8 })).toThrow('exceeds')
  })

  it('validates coordinates and session identifiers at domain boundaries', () => {
    expect(isCoordinate([114.05, 22.54])).toBe(true)
    expect(isCoordinate([181, 22])).toBe(false)
    expect(isCoordinate([114, Number.NaN])).toBe(false)
    expect(isValidSessionId('session-01')).toBe(true)
    expect(isValidSessionId('../other-session')).toBe(false)
    expect(isValidSessionId('')).toBe(false)
  })

  it('preserves supplied stable IDs and creates unique IDs otherwise', () => {
    expect(createStableId('layer', 'road-network')).toBe('road-network')
    expect(createStableId('layer')).toMatch(/^layer_[0-9a-f-]{36}$/)
  })
})

