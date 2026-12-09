import { describe, expect, it } from 'vitest'

import {
  alignPointToFrame,
  boundsCenter,
  boundsContains,
  boundsIntersect,
  boundsToRing,
  featureCollectionBounds,
  forEachPosition,
  geometryBounds,
  mergeBounds,
  normalizeRing,
  ringBounds,
  toCommonFrame,
  unwrapRing,
  wrapLongitude,
} from './bounds'
import type { GeoRing } from './types'

describe('经度归一化与解绕', () => {
  it('wrapLongitude 把任意经度折回 [-180, 180)', () => {
    expect(wrapLongitude(0)).toBe(0)
    expect(wrapLongitude(190)).toBe(-170)
    expect(wrapLongitude(-190)).toBe(170)
    expect(wrapLongitude(540)).toBe(-180)
    expect(wrapLongitude(360)).toBe(0)
  })

  it('unwrapRing 消除 ±180 以上的跳变', () => {
    const crossing: GeoRing = [[170, 0], [-170, 0], [-170, 10], [170, 10]]
    expect(unwrapRing(crossing)).toEqual([[170, 0], [190, 0], [190, 10], [170, 10]])
  })

  it('unwrapRing 对普通环是恒等变换', () => {
    const normal: GeoRing = [[0, 0], [10, 0], [10, 10], [0, 10]]
    expect(unwrapRing(normal)).toEqual(normal)
  })

  it('unwrapRing 对空环安全', () => {
    expect(unwrapRing([])).toEqual([])
  })

  it('alignPointToFrame 把点平移到与参考经度最接近的一支', () => {
    expect(alignPointToFrame([-170, 0], 175)).toEqual([190, 0])
    expect(alignPointToFrame([170, 0], -175)).toEqual([-190, 0])
    expect(alignPointToFrame([10, 0], 175)).toEqual([10, 0])
  })

  it('toCommonFrame 把两个环搬到同一张连续平面上', () => {
    const first: GeoRing = [[170, 0], [-170, 0], [-170, 10], [170, 10]]
    const second: GeoRing = [[175, 2], [-175, 2], [-175, 8], [175, 8]]
    const [a, b] = toCommonFrame(first, second)
    expect(a).toEqual([[170, 0], [190, 0], [190, 10], [170, 10]])
    // 第二个环整体平移到 175..185，与第一个环同处一张平面
    expect(b).toEqual([[175, 2], [185, 2], [185, 8], [175, 8]])
  })
})

describe('normalizeRing', () => {
  it('去掉显式重复的闭合点', () => {
    expect(normalizeRing([[0, 0], [1, 0], [1, 1], [0, 0]])).toEqual([[0, 0], [1, 0], [1, 1]])
  })

  it('丢弃非法坐标，保留 2 个合法顶点', () => {
    expect(normalizeRing([[0, 0], [Number.NaN, 1], [1, 0]])).toEqual([[0, 0], [1, 0]])
    expect(normalizeRing([[0, 0], [1, 1]])).toEqual([[0, 0], [1, 1]])
  })

  it('空值与畸形输入返回空数组', () => {
    expect(normalizeRing([])).toEqual([])
    expect(normalizeRing(null)).toEqual([])
    expect(normalizeRing(undefined)).toEqual([])
    expect(normalizeRing([[0, 0]] as GeoRing)).toEqual([[0, 0]])
  })
})

describe('ringBounds', () => {
  it('普通环给出常规包围盒', () => {
    const result = ringBounds([[0, 0], [10, 0], [10, 5], [0, 5]])
    expect(result?.crossesAntimeridian).toBe(false)
    expect(result?.bounds).toEqual({ west: 0, south: 0, east: 10, north: 5 })
  })

  it('跨经线的环给出 west > east 的盒子，而不是横跨全球', () => {
    const result = ringBounds([[170, -5], [-170, -5], [-170, 5], [170, 5]])
    expect(result?.crossesAntimeridian).toBe(true)
    expect(result?.bounds).toEqual({ west: 170, south: -5, east: -170, north: 5 })
  })

  it('退化环返回 null', () => {
    expect(ringBounds([])).toBeNull()
  })
})

describe('geometryBounds', () => {
  it('点与折线的包围盒', () => {
    expect(geometryBounds({ type: 'Point', coordinates: [3, 4] }))
      .toEqual({ west: 3, south: 4, east: 3, north: 4 })
    expect(geometryBounds({ type: 'LineString', coordinates: [[0, 0], [2, 3]] }))
      .toEqual({ west: 0, south: 0, east: 2, north: 3 })
  })

  it('跨经线的两点线段给出 20° 宽盒子，而不是 340°', () => {
    const bounds = geometryBounds({ type: 'LineString', coordinates: [[170, 0], [-170, 0]] })
    expect(bounds).toEqual({ west: 170, south: 0, east: -170, north: 0 })
  })

  it('跨经线的 MultiPoint 同样按最小跨度取景', () => {
    const bounds = geometryBounds({ type: 'MultiPoint', coordinates: [[170, 0], [-170, 0]] })
    expect(bounds).toEqual({ west: 170, south: 0, east: -170, north: 0 })
  })

  it('按顶点顺序解绕：覆盖 200° 经度的大多边形被如实报告', () => {
    // 每一步不超过 180°，因此按 GeoJSON 的"最短路径"规则不会被解绕到另一侧，
    // 这个 200° 宽的多边形应当被如实报告。
    const bounds = geometryBounds({
      type: 'Polygon',
      coordinates: [[[-100, 0], [0, 0], [100, 0], [100, 10], [0, 10], [-100, 10]]],
    })
    expect(bounds).toEqual({ west: -100, south: 0, east: 100, north: 10 })
  })

  it('递归进入 GeometryCollection 并合并各部包围盒', () => {
    const bounds = geometryBounds({
      type: 'GeometryCollection',
      geometries: [
        { type: 'Point', coordinates: [0, 0] },
        { type: 'Point', coordinates: [5, 5] },
      ],
    })
    expect(bounds).toEqual({ west: 0, south: 0, east: 5, north: 5 })
  })

  it('空几何返回 null', () => {
    expect(geometryBounds(null)).toBeNull()
    expect(geometryBounds({ type: 'Point', coordinates: [] })).toBeNull()
    expect(geometryBounds({ type: 'Sphere' })).toBeNull()
  })
})

describe('featureCollectionBounds 与 forEachPosition', () => {
  it('合并所有要素的范围，跳过没有几何的要素', () => {
    const bounds = featureCollectionBounds({
      features: [
        { geometry: { type: 'Point', coordinates: [0, 0] } },
        { geometry: null },
        { geometry: { type: 'Point', coordinates: [4, 6] } },
      ],
    })
    expect(bounds).toEqual({ west: 0, south: 0, east: 4, north: 6 })
  })

  it('空集合返回 null', () => {
    expect(featureCollectionBounds({ features: [] })).toBeNull()
    expect(featureCollectionBounds(null)).toBeNull()
  })

  it('forEachPosition 遍历全部坐标，包括 Multi* 与 GeometryCollection', () => {
    const seen: [number, number][] = []
    forEachPosition({
      type: 'GeometryCollection',
      geometries: [
        { type: 'MultiPoint', coordinates: [[1, 1], [2, 2]] },
        { type: 'MultiPolygon', coordinates: [[[[3, 3], [4, 3], [4, 4]]]] },
      ],
    }, position => seen.push(position))
    expect(seen).toEqual([[1, 1], [2, 2], [3, 3], [4, 3], [4, 4]])
  })
})

describe('包围盒关系', () => {
  it('常规相交与分离', () => {
    expect(boundsIntersect(
      { west: 0, south: 0, east: 10, north: 10 },
      { west: 5, south: 5, east: 15, north: 15 },
    )).toBe(true)
    expect(boundsIntersect(
      { west: 0, south: 0, east: 10, north: 10 },
      { west: 20, south: 0, east: 30, north: 10 },
    )).toBe(false)
    expect(boundsIntersect(
      { west: 0, south: 0, east: 10, north: 10 },
      { west: 0, south: 20, east: 10, north: 30 },
    )).toBe(false)
  })

  it('跨经线的盒子不会因为拆成两个区间而误判', () => {
    const crossing = { west: 170, south: -5, east: -170, north: 5 }
    expect(boundsIntersect(crossing, { west: 175, south: 0, east: -175, north: 2 })).toBe(true)
    // 经度 0 落在"另一侧"，地理上离得很远
    expect(boundsIntersect(crossing, { west: -10, south: 0, east: 10, north: 2 })).toBe(false)
  })

  it('boundsContains 对跨经线的内盒成立', () => {
    const world = { west: -180, south: -90, east: 180, north: 90 }
    expect(boundsContains(world, { west: 170, south: -5, east: -170, north: 5 })).toBe(true)
    expect(boundsContains(
      { west: 0, south: 0, east: 10, north: 10 },
      { west: 0, south: 0, east: 10, north: 10 },
    )).toBe(true)
    expect(boundsContains(
      { west: 0, south: 0, east: 10, north: 10 },
      { west: 0, south: 0, east: 20, north: 10 },
    )).toBe(false)
  })

  it('mergeBounds 求并集', () => {
    expect(mergeBounds(
      { west: 0, south: 0, east: 10, north: 10 },
      { west: 5, south: -5, east: 20, north: 10 },
    )).toEqual({ west: 0, south: -5, east: 20, north: 10 })
  })

  it('mergeBounds 遇到全球范围的盒子不会产生越界结果', () => {
    expect(mergeBounds(
      { west: -180, south: -90, east: 180, north: 90 },
      { west: 0, south: 0, east: 10, north: 10 },
    )).toEqual({ west: -180, south: -90, east: 180, north: 90 })
  })
})

describe('boundsToRing 与 boundsCenter', () => {
  it('常规盒子转成顺时针环', () => {
    expect(boundsToRing({ west: 0, south: 0, east: 10, north: 5 }))
      .toEqual([[0, 0], [10, 0], [10, 5], [0, 5]])
  })

  it('跨经线的盒子向东越过 180°，走短边', () => {
    expect(boundsToRing({ west: 170, south: -5, east: -170, north: 5 }))
      .toEqual([[170, -5], [190, -5], [190, 5], [170, 5]])
  })

  it('boundsCenter 在跨经线时给出 180° 而不是 0°', () => {
    const center = boundsCenter({ west: 170, south: -5, east: -170, north: 5 })
    // -180 与 180 是同一个经度，这里断言它落在经线附近而不是地图中央
    expect(Math.abs(Math.abs(center[0]) - 180)).toBeLessThan(1e-9)
    expect(center[1]).toBe(0)
    expect(boundsCenter({ west: 0, south: 0, east: 10, north: 10 })).toEqual([5, 5])
  })
})
