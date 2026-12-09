import { describe, expect, it } from 'vitest'
import { isMapToolName, mapToolSchemas } from './index.js'

describe('map tool contracts', () => {
  it('validates geographic coordinate and geometry boundaries', () => {
    expect(mapToolSchemas.set_view.safeParse({ longitude: 114, latitude: 22, zoom: 12 }).success).toBe(true)
    expect(mapToolSchemas.set_view.safeParse({ longitude: 181, latitude: 22 }).success).toBe(false)
    expect(mapToolSchemas.add_polyline.safeParse({ coordinates: [[114, 22]] }).success).toBe(false)
    expect(mapToolSchemas.add_polygon.safeParse({
      coordinates: [[[114, 22], [114.1, 22], [114.1, 22.1], [114, 22.1]]],
    }).success).toBe(false)
    expect(mapToolSchemas.add_polygon.safeParse({
      coordinates: [[[114, 22], [114.1, 22], [114.1, 22.1], [114, 22.1], [114, 22]]],
    }).success).toBe(true)
  })

  it('rejects inverted selection bounds', () => {
    expect(mapToolSchemas.select_by_area.safeParse({ bbox: [113, 22, 115, 23] }).success).toBe(true)
    expect(mapToolSchemas.select_by_area.safeParse({ bbox: [115, 22, 113, 23] }).success).toBe(false)
    expect(mapToolSchemas.select_by_area.safeParse({ bbox: [113, 23, 115, 22] }).success).toBe(false)
  })

  it('recognizes only the advertised MCP command names', () => {
    expect(isMapToolName('add_geojson_layer')).toBe(true)
    expect(isMapToolName('restore_state')).toBe(false)
    expect(isMapToolName('arbitrary_command')).toBe(false)
  })
})

