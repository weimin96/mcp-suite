import { describe, expect, it } from 'vitest'
import { businessCatalogSchema, isMapToolName, mapToolSchemas, mapToolWrites } from './index.js'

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

  it('keeps remote endpoints in operator configuration and viewport reads bounded and read-only', () => {
    const source = {kind:'wfs',id:'land',name:'Land',url:'https://maps.example.test/ows',typeName:'city:land'}
    expect(businessCatalogSchema.safeParse([source]).success).toBe(true)
    expect(businessCatalogSchema.safeParse([source, source]).success).toBe(false)
    expect(mapToolSchemas.add_business_layer.safeParse({sourceId:'land',url:source.url}).success).toBe(false)
    const query = mapToolSchemas.query_viewport_features
    expect(mapToolWrites.query_viewport_features).toBe(false)
    expect(query.parse({layerId:'land'}).limit).toBe(50)
    for (const extra of [{limit:201},{offset:1},{url:source.url},{typeName:'other'},{bbox:[3,1,1,3]}]) {
      expect(query.safeParse({layerId:'land',...extra}).success).toBe(false)
    }
  })
})

