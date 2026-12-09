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

  it('reshapes lines and polygons in place while preserving their graphics, ID, and style', () => {
    const v = viewer(), now = Cesium.JulianDate.now()
    const line = addPolyline(v, { coordinates: [[2, 3], [3, 4]], width: 7, label: 'route' })
    const area = addPolygon(v, { coordinates: [[1, 1], [2, 2], [2, 1]], extrudedHeight: 300, label: 'area' })
    const coords = [[10, 1, 20], [11, 2, 30], [12, 1, 40]]
    const positions = coords.map(([x,y,h]) => Cesium.Cartesian3.fromDegrees(x!,y!,h))
    const lineGraphic = line.polyline, areaGraphic = area.polygon
    const lineMaterial = lineGraphic!.material, areaMaterial = areaGraphic!.material
    expect(updateEntity(v, { entityId: line.id, coordinates: coords, label: 'new' })).toBe(true)
    expect(updateEntity(v, { entityId: area.id, coordinates: coords })).toBe(true)
    expect(v.entities.getById(line.id)).toBe(line)
    expect(v.entities.getById(area.id)).toBe(area)
    expect(v.entities.values).toHaveLength(2)
    expect(line.polyline).toBe(lineGraphic)
    expect(area.polygon).toBe(areaGraphic)
    expect(line.polyline!.width!.getValue(now)).toBe(7)
    expect(area.polygon!.extrudedHeight!.getValue(now)).toBe(300)
    expect(line.polyline!.material).toBe(lineMaterial)
    expect(area.polygon!.material).toBe(areaMaterial)
    expect(line.polyline!.positions!.getValue(now)).toEqual(positions)
    expect(area.polygon!.hierarchy!.getValue(now).positions).toEqual(positions)
    expect(line.label!.text!.getValue(now)).toBe('new')
    expect(line.position!.getValue(now)).toEqual(positions[1])
    expect(area.position!.getValue(now)).toEqual(Cesium.Cartesian3.fromDegrees(11,4/3))
    const explicit = { longitude: 19, latitude: 9 }
    updateEntity(v, { entityId: area.id, coordinates: coords, position: explicit })
    expect(area.position!.getValue(now)).toEqual(Cesium.Cartesian3.fromDegrees(19, 9))
  })

  it('rejects malformed edits and unsupported entity kinds before changing any property', () => {
    const v = viewer(), now = Cesium.JulianDate.now()
    const line = addPolyline(v, { coordinates: [[2,3],[3,4]], label: 'before' })
    const area = addPolygon(v, { coordinates: [[1,1],[2,2],[2,1]] })
    const marker = addMarker(v, { longitude: 0, latitude: 0 })
    const linePositions = line.polyline!.positions, anchor = line.position
    for (const coords of [[[1,1]], [[1,1],[1,1,0]], [[1,1],[181,1]],
      [[1,1],[1,-91]], [[1,1],[NaN,0]], [[1,1],[1,1,50000001]], [[1,1],[2,2,0,3]],
      Array.from({ length: 10001 }, (_, i) => [i%180, 0])]) {
      expect(() => updateEntity(v, { entityId: line.id, coordinates: coords, label: 'after', show: false })).toThrow()
    }
    expect(() => updateEntity(v, { entityId: line.id, coordinates: [[5,5],[6,6]], color: 'not-a-color' })).toThrow()
    expect(line.show).toBe(true)
    expect(line.label!.text!.getValue(now)).toBe('before')
    expect(line.polyline!.positions).toBe(linePositions)
    expect(line.position).toBe(anchor)
    for (const coords of [[[0,0],[1,1]], [[0,0],[1,1],[0,0,20]]])
      expect(() => updateEntity(v, { entityId: area.id, coordinates: coords })).toThrow()
    expect(() => updateEntity(v, { entityId: marker.id, coordinates: [[0,0],[1,1]], show: false })).toThrow()
    expect(marker.show).toBe(true)
    const hierarchy = area.polygon!.hierarchy!.getValue(now)
    area.polygon!.hierarchy = new Cesium.ConstantProperty(new Cesium.PolygonHierarchy(hierarchy.positions, [hierarchy]))
    expect(() => updateEntity(v, { entityId: area.id, coordinates: [[1,1],[2,2],[3,1]] })).toThrow(/holes/)
    line.polyline!.positions = new Cesium.CallbackProperty(() => [], false)
    expect(() => updateEntity(v, { entityId: line.id, coordinates: [[1,1],[2,2]] })).toThrow(/dynamic/)
  })
})
