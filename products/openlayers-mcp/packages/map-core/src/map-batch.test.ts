import { expect, it } from 'vitest'
import { mapBatchSchema, type MapSessionSnapshot } from '@openlayers-mcp/contracts'
import { planMapBatch } from './map-batch.js'

it('uses the typed ID of a polygon feature as a spatial selector without changing the input snapshot', () => {
  const base: MapSessionSnapshot = {
    version: 1, view: { center: [0, 0], zoom: 10, rotation: 0 }, layers: [
      { id: 'regions', name: 'Regions', type: 'geojson', visible: false, style: {}, data: {
        type: 'FeatureCollection', features: [
          { type: 'Feature', id: 9, properties: null, geometry: {
            type: 'Polygon', coordinates: [[[0, 0], [4, 0], [4, 4], [0, 4], [0, 0]]],
          } },
        ],
      } },
      { id: 'points', name: 'Points', type: 'geojson', visible: false, style: {}, data: {
        type: 'FeatureCollection', features: [
          { type: 'Feature', id: 1, properties: null, geometry: { type: 'Point', coordinates: [2, 2] } },
          { type: 'Feature', id: '2', properties: null, geometry: { type: 'Point', coordinates: [5, 5] } },
        ],
      } },
    ],
  }
  const batch = (featureId: string | number) => mapBatchSchema.parse({
    operationId: 'tag', expectedMapRevision: 1, steps: [
      { op: 'select_features', layer: { id: 'points' }, intersects: { layer: { id: 'regions' }, featureId }, as: 'selected' },
      { op: 'patch_attributes', selection: 'selected', set: { reviewed: true } },
    ],
  })
  expect(() => planMapBatch(base, batch('9').steps)).toThrow(/typed ID/)
  const { snapshot, result } = planMapBatch(base, batch(9).steps)
  expect(result.steps).toEqual([
    { op: 'select_features', layerId: 'points', matched: 1 },
    { op: 'patch_attributes', layerId: 'points', targeted: 1 },
  ])
  expect(snapshot.layers[1]?.data.features.map(row => row.properties)).toEqual([{ reviewed: true }, null])
  expect(base.layers[1]?.data.features.map(row => row.properties)).toEqual([null, null])
})
