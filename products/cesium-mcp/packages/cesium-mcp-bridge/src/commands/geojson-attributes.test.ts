import * as Cesium from 'cesium'
import { describe, expect, it } from 'vitest'

import { indexGeoJsonAttributes } from './geojson-attributes.js'

const line = [[110, 23], [111, 24]]
const ring = [[110, 23], [111, 24], [110, 24], [110, 23]]
const features = [
  { type: 'Feature', id: 0, properties: { nested: [null, false] }, geometry: { type: 'LineString', coordinates: line } },
  { type: 'Feature', id: '0', properties: null, geometry: { type: 'MultiLineString', coordinates: [line, line] } },
  { type: 'Feature', id: '0_2', properties: {}, geometry: null },
  { type: 'Feature', id: 0, properties: {}, geometry: { type: 'GeometryCollection', geometries: [
    { type: 'Polygon', coordinates: [] },
    { type: 'MultiPolygon', coordinates: [[], [ring]] },
    { type: 'LineString', coordinates: line },
  ] } },
]
const source = { type: 'FeatureCollection', features }

// Use the pinned GeoJsonDataSource and EntityCollection. Lines and polygons need no DOM or WebGL.
describe('GeoJSON attribute identity', () => {
  it('links entities, outlines and multipart members to source features without normalizing IDs', async () => {
    const ds = await Cesium.GeoJsonDataSource.load(source)
    const entities = ds.entities.values
    const polygon = entities.find(entity => entity.polygon)!
    const outline = new Cesium.Entity({ polyline: { positions: Cesium.Cartesian3.fromDegreesArray([110, 23, 111, 24]) } })
    const index = indexGeoJsonAttributes(source, entities, new Map([[polygon, [outline]]]), 'asset-original')!
    expect(index.entitiesByFeature.map(members => members.length)).toEqual([1, 2, 1, 2])
    expect(entities.map(entity => index.indexByEntity.get(entity))).toEqual([0, 1, 1, 2, 3, 3])
    expect(index.indexByEntity.get(outline)).toBe(3)
    expect(index.indexByEntity.get(new Cesium.Entity({ id: String(entities[0]!.id) }))).toBeUndefined()
    expect(index.features).toEqual(features)
    expect(index.features.map(feature => feature.id)).toEqual([0, '0', '0_2', 0])
    expect(index.originalAssetId).toBe('asset-original')
    expect(indexGeoJsonAttributes(source, entities.slice(1), new Map())).toBeUndefined()
  })

  it('supports an empty collection and distinguishes a single feature', async () => {
    const empty = indexGeoJsonAttributes({ type: 'FeatureCollection', features: [] }, [], new Map())
    expect(empty?.features).toEqual([])
    const feature = { type: 'Feature', properties: null, geometry: null }
    const ds = await Cesium.GeoJsonDataSource.load(feature)
    const index = indexGeoJsonAttributes(feature, ds.entities.values, new Map())
    expect(index?.features).toEqual([feature])
    expect(index?.indexByEntity.get(ds.entities.values[0]!)).toBe(0)
  })
})
