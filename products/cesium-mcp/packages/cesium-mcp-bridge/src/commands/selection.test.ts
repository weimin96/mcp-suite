import { describe, it, expect, vi } from 'vitest'
import { exportSelectedFeaturesGeoJson, selectByArea, toAreaSelection } from './selection'
import type { LayerManager } from './layer'
import type { SelectByAreaParams } from '../types'

// --- Cesium mock：只实现 Entity → GeoJSON 还原真正用到的那几个 API ---
vi.mock('cesium', () => ({
  JulianDate: { now: () => 0 },
  Math: { toDegrees: (radians: number) => radians * (180 / Math.PI) },
  Cartographic: {
    fromCartesian: (cartesian: any) =>
      cartesian && typeof cartesian._lon === 'number'
        ? {
            longitude: cartesian._lon * (Math.PI / 180),
            latitude: cartesian._lat * (Math.PI / 180),
            height: 0,
          }
        : undefined,
  },
}))

const GUID = '9f8b2c1d-4e3a-4b5c-8d7e-1a2b3c4d5e6f'

function position(lon: number, lat: number) {
  return { _lon: lon, _lat: lat }
}

interface FakeEntityOptions {
  id?: string
  name?: string
  properties?: Record<string, unknown>
  point?: [number, number]
  line?: [number, number][]
  polygon?: { outer: [number, number][]; holes?: [number, number][][] }
}

function entity(options: FakeEntityOptions) {
  const result: Record<string, unknown> = { id: options.id ?? GUID }
  if (options.name !== undefined) result.name = options.name
  if (options.properties) {
    const properties = options.properties
    result.properties = { getValue: () => properties }
  }
  if (options.point) {
    const [lon, lat] = options.point
    result.position = { getValue: () => position(lon, lat) }
  }
  if (options.line) {
    const positions = options.line.map(([lon, lat]) => position(lon, lat))
    result.polyline = { positions: { getValue: () => positions } }
  }
  if (options.polygon) {
    const { outer, holes } = options.polygon
    result.polygon = {
      hierarchy: {
        getValue: () => ({
          positions: outer.map(([lon, lat]) => position(lon, lat)),
          holes: (holes ?? []).map(ring => ({
            positions: ring.map(([lon, lat]) => position(lon, lat)),
          })),
        }),
      },
    }
  }
  return result
}

/** 只实现 selectByArea 需要的两个成员，其余按 LayerManager 断言跳过。 */
function layerManager(entries: Array<{ id: string; refs: Record<string, unknown> }>): LayerManager {
  const byId = new Map(entries.map(entry => [entry.id, entry.refs]))
  return {
    layers: entries.map(entry => ({
      id: entry.id,
      name: entry.id,
      type: '点',
      visible: true,
      color: '#3B82F6',
    })),
    getCesiumRefs: (id: string) => byId.get(id),
  } as unknown as LayerManager
}

function bboxQuery(bbox: [number, number, number, number], extra: Partial<SelectByAreaParams> = {}): SelectByAreaParams {
  return { selection: { kind: 'bbox', bbox }, ...extra }
}

const BOX: [number, number, number, number] = [0, 0, 10, 10]

describe('toAreaSelection', () => {
  it('把 [west, south, east, north] 元组转成包围盒对象', () => {
    expect(toAreaSelection({ kind: 'bbox', bbox: [1, 2, 3, 4] }))
      .toEqual({ kind: 'bbox', bbox: { west: 1, south: 2, east: 3, north: 4 } })
  })

  it('透传多边形外环', () => {
    const polygon: [number, number][] = [[0, 0], [1, 0], [1, 1]]
    expect(toAreaSelection({ kind: 'polygon', polygon }))
      .toEqual({ kind: 'polygon', polygon })
  })

  it('只在缓冲距离为正时带上缓冲', () => {
    expect(toAreaSelection({ kind: 'bbox', bbox: [1, 2, 3, 4], bufferMeters: 500 }))
      .toHaveProperty('bufferMeters', 500)
    expect(toAreaSelection({ kind: 'bbox', bbox: [1, 2, 3, 4], bufferMeters: 0 }))
      .not.toHaveProperty('bufferMeters')
  })

  it('缺少形状时抛出可读错误', () => {
    expect(() => toAreaSelection({ kind: 'bbox' })).toThrow(/selection\.bbox is required/)
    expect(() => toAreaSelection({ kind: 'polygon' })).toThrow(/selection\.polygon is required/)
  })
})

describe('selectByArea 的 Entity → GeoJSON 还原', () => {
  it('点要素按包围盒选区判定', () => {
    const manager = layerManager([{
      id: 'cities',
      refs: {
        styleEntities: [
          entity({ point: [5, 5], properties: { id: 'inside', name: '区内' } }),
          entity({ point: [50, 50], properties: { id: 'outside', name: '区外' } }),
        ],
      },
    }])

    const result = selectByArea(manager, bboxQuery(BOX))

    expect(result.matchedCount).toBe(1)
    expect(result.scannedCount).toBe(2)
    expect(result.scannedLayerCount).toBe(1)
    expect(result.matched[0]).toMatchObject({
      layerId: 'cities',
      featureIndex: 0,
      id: 'inside',
      label: '区内',
      geometryType: 'Point',
    })
    expect(result.kind).toBe('bbox')
    expect(result.predicate).toBe('intersects')
  })

  it('优先使用 styleEntities，避免把描边折线当成重复要素', () => {
    const original = entity({ point: [5, 5], properties: { id: 'a' } })
    const outline = entity({ line: [[0, 0], [10, 0]] })
    const manager = layerManager([{
      id: 'geojson',
      refs: {
        dataSource: { entities: { values: [original, outline] } },
        styleEntities: [original],
      },
    }])

    const result = selectByArea(manager, bboxQuery(BOX))

    expect(result.scannedCount).toBe(1)
    expect(result.matched).toHaveLength(1)
  })

  it('线穿过选区但两个顶点都在外面时命中 intersects', () => {
    const manager = layerManager([{
      id: 'roads',
      refs: {
        styleEntities: [entity({ line: [[8, 12], [13, 4]], properties: { id: 'ramp' } })],
      },
    }])

    const result = selectByArea(manager, bboxQuery(BOX))

    expect(result.matchedCount).toBe(1)
    expect(result.matched[0]?.geometryType).toBe('LineString')
  })

  it('同一条线在 centroid-in 口径下不命中，因为质心在选区外', () => {
    const manager = layerManager([{
      id: 'roads',
      refs: {
        styleEntities: [entity({ line: [[8, 12], [13, 4]], properties: { id: 'ramp' } })],
      },
    }])

    const result = selectByArea(manager, bboxQuery(BOX, { predicate: 'centroid-in' }))

    expect(result.matchedCount).toBe(0)
    expect(result.predicate).toBe('centroid-in')
  })

  it('面要素的洞被尊重：洞里不命中，环上命中', () => {
    const manager = layerManager([{
      id: 'parcels',
      refs: {
        styleEntities: [
          entity({
            polygon: {
              outer: [[0, 0], [10, 0], [10, 10], [0, 10]],
              holes: [[[4, 4], [6, 4], [6, 6], [4, 6]]],
            },
            properties: { id: 'ring', name: '环状地块' },
          }),
        ],
      },
    }])

    expect(selectByArea(manager, bboxQuery([4.5, 4.5, 5.5, 5.5])).matchedCount).toBe(0)
    expect(selectByArea(manager, bboxQuery([1, 1, 2, 2])).matchedCount).toBe(1)
    expect(selectByArea(manager, bboxQuery([1, 1, 2, 2])).matched[0]?.geometryType).toBe('Polygon')
  })

  it('多边形选区与包围盒选区口径一致', () => {
    const manager = layerManager([{
      id: 'cities',
      refs: { styleEntities: [entity({ point: [5, 5], properties: { id: 'a' } })] },
    }])

    const polygon = selectByArea(manager, {
      selection: {
        kind: 'polygon',
        polygon: [[0, 0], [10, 0], [10, 10], [0, 10]],
      },
    })

    expect(polygon.kind).toBe('polygon')
    expect(polygon.matchedCount).toBe(1)
  })

  it('bufferMeters 把选区外的要素纳入，并回传最近距离', () => {
    // 经度 10.05 处的点在 10° 边界以东约 4.8 km（赤道上 1° ≈ 111.3 km）。
    const manager = layerManager([{
      id: 'cities',
      refs: { styleEntities: [entity({ point: [10.05, 5], properties: { id: 'near' } })] },
    }])

    expect(selectByArea(manager, bboxQuery(BOX)).matchedCount).toBe(0)

    const buffered = selectByArea(manager, bboxQuery(BOX, {
      selection: { kind: 'bbox', bbox: BOX, bufferMeters: 10000 },
    }))

    expect(buffered.matchedCount).toBe(1)
    expect(buffered.matched[0]?.distanceMeters).toBeGreaterThan(4000)
    expect(buffered.matched[0]?.distanceMeters).toBeLessThan(6000)
  })

  it('不带缓冲区时不计算距离', () => {
    const manager = layerManager([{
      id: 'cities',
      refs: { styleEntities: [entity({ point: [5, 5], properties: { id: 'a' } })] },
    }])

    expect(selectByArea(manager, bboxQuery(BOX)).matched[0]?.distanceMeters).toBeUndefined()
  })

  it('缺少几何的图层被跳过，也不计入扫描数', () => {
    const manager = layerManager([
      { id: 'imagery', refs: { imageryLayer: {} } },
      { id: 'splat', refs: { tileset: {} } },
      { id: 'empty', refs: { styleEntities: [] } },
      { id: 'cities', refs: { styleEntities: [entity({ point: [5, 5] })] } },
    ])

    const result = selectByArea(manager, bboxQuery(BOX))

    expect(result.scannedLayerCount).toBe(1)
    expect(result.scannedCount).toBe(1)
    expect(result.matched[0]?.layerId).toBe('cities')
  })

  it('单体图层（标记/折线/多边形实体）也能被选中', () => {
    const manager = layerManager([
      { id: 'marker_1', refs: { entity: entity({ point: [3, 3], name: '单点' }) } },
    ])

    const result = selectByArea(manager, bboxQuery(BOX))

    expect(result.matchedCount).toBe(1)
    expect(result.matched[0]?.featureIndex).toBe(0)
  })

  it('layerIds 限定参与判定的图层', () => {
    const manager = layerManager([
      { id: 'a', refs: { styleEntities: [entity({ point: [5, 5], properties: { id: 'a0' } })] } },
      { id: 'b', refs: { styleEntities: [entity({ point: [5, 5], properties: { id: 'b0' } })] } },
    ])

    const result = selectByArea(manager, bboxQuery(BOX, { layerIds: ['b'] }))

    expect(result.scannedLayerCount).toBe(1)
    expect(result.matched.map(ref => ref.id)).toEqual(['b0'])
  })

  it('limit 截断返回，但 matchedCount 仍是真实总数', () => {
    const styleEntities = Array.from({ length: 5 }, (_, index) =>
      entity({ point: [index, index], properties: { id: `p${index}` } }))
    const manager = layerManager([{ id: 'cities', refs: { styleEntities } }])

    const result = selectByArea(manager, bboxQuery(BOX, { limit: 2 }))

    expect(result.matched).toHaveLength(2)
    expect(result.matchedCount).toBe(5)
    expect(result.truncated).toBe(true)
  })

  it('回传选区面积、选区包围盒与命中要素并集包围盒', () => {
    const manager = layerManager([{
      id: 'cities',
      refs: {
        styleEntities: [
          entity({ point: [2, 2], properties: { id: 'a' } }),
          entity({ point: [8, 9], properties: { id: 'b' } }),
        ],
      },
    }])

    const result = selectByArea(manager, bboxQuery(BOX))

    expect(result.bounds).toEqual({ west: 0, south: 0, east: 10, north: 10 })
    expect(result.matchedBounds).toEqual({ west: 2, south: 2, east: 8, north: 9 })
    expect(result.area?.unit).toBe('km²')
    expect(result.area?.value).toBeGreaterThan(1000000)
  })

  it('跨 180° 经线的选区选中 180° 附近的要素，而不是 0° 附近的', () => {
    const manager = layerManager([{
      id: 'islands',
      refs: {
        styleEntities: [
          entity({ point: [179, 1], properties: { id: 'east' } }),
          entity({ point: [-179, 1], properties: { id: 'west' } }),
          entity({ point: [0, 1], properties: { id: 'greenwich' } }),
        ],
      },
    }])

    const result = selectByArea(manager, bboxQuery([170, -5, -170, 5]))

    expect(result.matched.map(ref => ref.id).sort()).toEqual(['east', 'west'])
  })
})

describe('selectByArea 的要素标识', () => {
  it('Cesium 生成的 GUID 不作为要素 id 透出，退回属性里的业务键', () => {
    const manager = layerManager([{
      id: 'cities',
      refs: { styleEntities: [entity({ point: [5, 5], properties: { id: 'BJ' } })] },
    }])

    const result = selectByArea(manager, bboxQuery(BOX))

    expect(result.matched[0]?.id).toBe('BJ')
  })

  it('原要素自带 id 时原样透出', () => {
    const manager = layerManager([{
      id: 'roads',
      refs: { styleEntities: [entity({ id: 'road-7', point: [5, 5] })] },
    }])

    expect(selectByArea(manager, bboxQuery(BOX)).matched[0]?.id).toBe('road-7')
  })

  it('没有业务 id 时退回序号，名称优先取属性再退回 entity.name', () => {
    const manager = layerManager([{
      id: 'cities',
      refs: {
        styleEntities: [
          entity({ point: [1, 1], properties: { name: '属性名' } }),
          entity({ point: [2, 2], name: '实体名' }),
          entity({ point: [3, 3] }),
        ],
      },
    }])

    const result = selectByArea(manager, bboxQuery(BOX))

    expect(result.matched.map(ref => ref.id)).toEqual(['index:0', 'index:1', 'index:2'])
    expect(result.matched.map(ref => ref.label)).toEqual(['属性名', '实体名', undefined])
  })
})

describe('exportSelectedFeaturesGeoJson', () => {
  it('导出命中要素的 GeoJSON，并附带稳定的 layerId/featureIndex', () => {
    const manager = layerManager([
      {
        id: 'areas',
        refs: {
          styleEntities: [
            entity({
              id: 'area-1',
              properties: { name: 'Area 1' },
              polygon: {
                outer: [[0, 0], [2, 0], [2, 2], [0, 2]],
              },
            }),
          ],
        },
      },
    ])

    const exported = exportSelectedFeaturesGeoJson(manager, {
      selection: { kind: 'bbox', bbox: [-1, -1, 3, 3] },
    })

    expect(exported).toEqual({
      type: 'FeatureCollection',
      features: [{
        type: 'Feature',
        id: 'area-1',
        properties: {
          name: 'Area 1',
          id: 'area-1',
          _cesiumMcpLayerId: 'areas',
          _cesiumMcpFeatureIndex: 0,
        },
        geometry: {
          type: 'Polygon',
          coordinates: [[
            [0, 0],
            [2, 0],
            [2, 2],
            [0, 2],
            [0, 0],
          ]],
        },
      }],
      cesiumMcp: {
        matchedCount: 1,
        exportedCount: 1,
        truncated: false,
        predicate: 'intersects',
        kind: 'bbox',
      },
    })
  })
})
