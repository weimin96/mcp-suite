import { describe, expect, it } from 'vitest'
import { DrawingInputError, parseViewerDrawing, parseViewerDrawingEdit } from './drawing-geometry.js'

const line = [[116.3, 39.8], [116.4, 39.9], [116.5, 40.0]]
const triangle = [[116.3, 39.8], [116.4, 39.8], [116.4, 39.9], [116.3, 39.8]]

describe('Viewer-authorized point/line/polygon GeoJSON', () => {
  it.each([
    { type: 'Point', coordinates: [116.3, 39.8] },
    { type: 'LineString', coordinates: line },
    { type: 'Polygon', coordinates: [triangle] },
  ])('converts a valid $type drawing into a restorable single-feature layer', geometry => {
    const result = parseViewerDrawing({ geometry, name: '勘测路线', color: '#AAbbCC' })
    expect(result.name).toBe('勘测路线')
    expect(result.color).toBe('#AAbbCC')
    expect(result.geoJson).toMatchObject({
      type: 'FeatureCollection',
      features: [{ type: 'Feature', geometry, properties: { name: '勘测路线', source: 'viewer-drawing' } }],
    })
    expect(result.style).toMatchObject({ color: '#AAbbCC', opacity: 1 })
  })

  it.each([
    { geometry: { type: 'Point', coordinates: [181, 0] } },
    { geometry: { type: 'Point', coordinates: ['116', 39.8] } },
    { geometry: { type: 'LineString', coordinates: [[116.3, 39.8]] } },
    { geometry: { type: 'LineString', coordinates: [[116.3, 39.8], [116.3, 39.8]] } },
    { geometry: { type: 'Polygon', coordinates: [triangle.slice(0, -1)] } },
    { geometry: { type: 'Polygon', coordinates: [[[1, 1], [2, 2], [1, 1], [1, 1]]] } },
    { geometry: { type: 'MultiLineString', coordinates: [line] } },
    { geometry: { type: 'Point', coordinates: [116, 38] }, unexpected: true },
    { geometry: { type: 'Point', coordinates: [116, 38] }, color: 'red' },
    { geometry: { type: 'Point', coordinates: [116, 38] }, name: 'a'.repeat(101) },
  ])('rejects malformed geometry or metadata %#', input => {
    expect(() => parseViewerDrawing(input)).toThrow(DrawingInputError)
  })

  it('requires an immutable asset version and forbids changes to geometry type schema', () => {
    const update = { expectedAssetId: 'asset-a', requestId: 'geometry-change-01', geometry: { type: 'LineString', coordinates: line } }
    expect(parseViewerDrawingEdit(update)).toEqual(update)
    expect(() => parseViewerDrawingEdit({ geometry: update.geometry })).toThrow(DrawingInputError)
    expect(() => parseViewerDrawingEdit({ ...update, name: 'Unexpected mutation' })).toThrow(DrawingInputError)
    expect(() => parseViewerDrawingEdit({ ...update, geometry: { type: 'LineString', coordinates: [line[0], line[0]] } })).toThrow(DrawingInputError)
  })

  it('accepts a bounded retry token and rejects unsafe ones', () => {
    const original = { geometry: { type: 'Point', coordinates: [116, 39] }, requestId: 'drawing_retry_123' }
    expect(parseViewerDrawing(original).requestId).toBe('drawing_retry_123')
    expect(() => parseViewerDrawing({ ...original, requestId: '../invalid' })).toThrow(DrawingInputError)
  })

  it('does not share source objects with returned feature properties', () => {
    const result = parseViewerDrawing({ geometry: { type: 'LineString', coordinates: line } })
    expect(result.name).toBe('绘制折线')
    expect(result.geoJson.features[0]?.geometry).toEqual({ type: 'LineString', coordinates: line })
  })
})
