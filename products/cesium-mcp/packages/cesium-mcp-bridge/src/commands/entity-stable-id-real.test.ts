import { describe, expect, it } from 'vitest'
import * as Cesium from 'cesium'
import { addMarker, addModel, addPolygon, addPolyline, removeEntity, updateEntity } from './entity.js'

function viewer() {
  const entities = new Cesium.EntityCollection()
  return { entities } as unknown as Cesium.Viewer
}

describe('real Cesium Entity stable-ID restoration', () => {
  it('adds point, polyline, polygon, and GLB model with the exact persisted IDs', () => {
    const instance = viewer()
    const point = addMarker(instance, { entityId: 'history-point', longitude: 114, latitude: 22, color: '#ff0000' })
    const line = addPolyline(instance, { entityId: 'history-line', coordinates: [[114, 22], [115, 23]], width: 4 })
    const polygon = addPolygon(instance, { entityId: 'history-polygon', coordinates: [[114, 22], [115, 22], [115, 23]] })
    const model = addModel(instance, { entityId: 'history-glb', longitude: 114, latitude: 22, height: 100,
      url: 'https://example.invalid/building.glb', scale: 2 })
    expect([point.id, line.id, polygon.id, model.id]).toEqual([
      'history-point', 'history-line', 'history-polygon', 'history-glb',
    ])
    expect(instance.entities.values).toHaveLength(4)
    expect(instance.entities.getById('history-glb')?.model?.uri?.getValue(Cesium.JulianDate.now()))
      .toBe('https://example.invalid/building.glb')
    expect(updateEntity(instance, { entityId: 'history-glb', scale: 3, show: false })).toBe(true)
    expect(instance.entities.getById('history-glb')?.show).toBe(false)
    expect(instance.entities.getById('history-glb')?.model?.scale?.getValue(Cesium.JulianDate.now())).toBe(3)
    expect(removeEntity(instance, 'history-glb')).toBe(true)
    const restored = addModel(instance, { entityId: 'history-glb', longitude: 114, latitude: 22, height: 100,
      url: 'https://example.invalid/building.glb' })
    expect(restored.id).toBe('history-glb')
    expect(instance.entities.values).toHaveLength(4)
  })
})
