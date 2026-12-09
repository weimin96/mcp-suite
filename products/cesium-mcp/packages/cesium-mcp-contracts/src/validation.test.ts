import { describe, expect, it } from 'vitest'

import {
  validateCesiumToolInput,
  validateCesiumToolOutput,
} from './validation.js'

describe('validateCesiumToolInput', () => {
  it('accepts valid input for a known tool', () => {
    expect(validateCesiumToolInput('flyTo', {
      longitude: 116.4,
      latitude: 39.9,
    })).toEqual({
      knownTool: true,
      valid: true,
      issues: [],
    })
  })

  it('advertises a bounded WGS84 vertex edit and still accepts display-only edits', () => {
    const validate = (args: Record<string, unknown>) =>
      validateCesiumToolInput('updateEntity', { entityId: 'route', ...args }).valid
    expect(validate({ label: 'A' })).toBe(true)
    expect(validate({ coordinates: [[0,0], [180,90,150]] })).toBe(true)
    for (const coordinates of [[], [[0,0]], [[0,0],[-181,0]], [[0,0],[0,91]],
      [[0,0],[0,0,-12001]], [[0,0],[1,1,0,3]], [[0,0],['10',0]]])
      expect(validate({ coordinates })).toBe(false)
  })

  it('reports required, range, and additional-property violations', () => {
    const result = validateCesiumToolInput('flyTo', {
      longitude: 181,
      unexpected: true,
    })

    expect(result.knownTool).toBe(true)
    expect(result.valid).toBe(false)
    expect(result.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: '$.latitude' }),
      expect.objectContaining({ path: '$.longitude' }),
      expect.objectContaining({ path: '$.unexpected' }),
    ]))
  })

  it('validates nested oneOf schemas', () => {
    const valid = validateCesiumToolInput('addGeoJsonLayer', {
      data: {
        type: 'FeatureCollection',
        features: [{
          type: 'Feature',
          properties: {},
          geometry: { type: 'Point', coordinates: [116.4, 39.9] },
        }],
      },
    })
    const invalid = validateCesiumToolInput('addGeoJsonLayer', {
      data: {
        type: 'FeatureCollection',
        features: [{
          type: 'Feature',
          properties: {},
          geometry: { type: 'Point', coordinates: ['east', 'north'] },
        }],
      },
    })

    expect(valid.valid).toBe(true)
    expect(invalid.valid).toBe(false)
    expect(invalid.issues.some(issue => issue.path.includes('coordinates'))).toBe(true)
  })

  it('accepts MultiPolygon GeoJSON used by administrative boundaries', () => {
    const result = validateCesiumToolInput('addGeoJsonLayer', {
      data: {
        type: 'FeatureCollection',
        features: [{
          type: 'Feature',
          properties: { name: '南山区' },
          geometry: {
            type: 'MultiPolygon',
            crs: {
              type: 'name',
              properties: { name: 'EPSG:4490' },
            },
            coordinates: [[[
              [113.90, 22.45],
              [113.98, 22.45],
              [113.98, 22.55],
              [113.90, 22.55],
              [113.90, 22.45],
            ]]],
          },
        }],
      },
    })

    expect(result.valid).toBe(true)
  })

  it('leaves runtime-only and custom tools to their owning adapter', () => {
    expect(validateCesiumToolInput('customTool', {})).toEqual({
      knownTool: false,
      valid: true,
      issues: [],
    })
  })
})

describe('validateCesiumToolOutput', () => {
  it('accepts a valid structured result for a known tool', () => {
    expect(validateCesiumToolOutput('getView', {
      success: true,
      data: {
        longitude: 116.4,
        latitude: 39.9,
        height: 1000,
        heading: 0,
        pitch: -45,
        roll: 0,
      },
    })).toEqual({
      knownTool: true,
      valid: true,
      issues: [],
    })
  })

  it('reports required and additional-property violations', () => {
    const result = validateCesiumToolOutput('screenshot', {
      success: true,
      data: {
        dataUrl: 'not-a-png-data-url',
        width: 800,
        unexpected: true,
      },
    })

    expect(result.knownTool).toBe(true)
    expect(result.valid).toBe(false)
    expect(result.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: '$.data.dataUrl' }),
      expect.objectContaining({ path: '$.data.height' }),
      expect.objectContaining({ path: '$.data.unexpected' }),
    ]))
  })

  it('leaves runtime-only and custom tool output to their owning adapter', () => {
    expect(validateCesiumToolOutput('customTool', { anything: true })).toEqual({
      knownTool: false,
      valid: true,
      issues: [],
    })
  })
})
