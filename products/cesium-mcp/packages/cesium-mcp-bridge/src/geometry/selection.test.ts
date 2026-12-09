import { describe, expect, it } from 'vitest'

import {
  MAX_SELECTED_FEATURES,
  buildSelectionRing,
  collectionBounds,
  expandRingByMeters,
  featureKey,
  featureLabel,
  featureMatches,
  matchedFeatureBounds,
  selectFeatures,
} from './selection'
import { pointInRing } from './predicates'
import type { FeatureLike, GeoRing, SelectionResult } from './types'

const BOX: GeoRing = [[0, 0], [10, 0], [10, 10], [0, 10]]

function point(lng: number, lat: number, properties?: Record<string, unknown>): FeatureLike {
  return {
    type: 'Feature',
    geometry: { type: 'Point', coordinates: [lng, lat] },
    ...(properties ? { properties } : {}),
  }
}

function matchedIds(result: SelectionResult): (string | undefined)[] {
  return result.matched.map(ref => ref.id)
}

describe('buildSelectionRing', () => {
  it('包围盒转成外环，跨经线时向东越过 180°', () => {
    expect(buildSelectionRing({ kind: 'bbox', bbox: { west: 0, south: 0, east: 10, north: 10 } }))
      .toEqual([[0, 0], [10, 0], [10, 10], [0, 10]])
    expect(buildSelectionRing({
      kind: 'bbox',
      bbox: { west: 170, south: -5, east: -170, north: 5 },
    })).toEqual([[170, -5], [190, -5], [190, 5], [170, 5]])
  })

  it('多边形选区被解绕，首尾重复点被去掉', () => {
    expect(buildSelectionRing({
      kind: 'polygon',
      polygon: [[170, 0], [-170, 0], [-170, 10], [170, 10], [170, 0]],
    })).toEqual([[170, 0], [190, 0], [190, 10], [170, 10]])
  })

  it('形状缺失或顶点不足时返回 null', () => {
    expect(buildSelectionRing({ kind: 'bbox' })).toBeNull()
    expect(buildSelectionRing({ kind: 'polygon', polygon: [[0, 0], [1, 1]] })).toBeNull()
    expect(buildSelectionRing({ kind: 'polygon' })).toBeNull()
  })
})

describe('expandRingByMeters', () => {
  it('扩张后的环包含原来的顶点', () => {
    const expanded = expandRingByMeters(BOX, 2000)
    for (const vertex of BOX) {
      expect(pointInRing(vertex, expanded)).toBe(true)
    }
    // 顶点确实向外移动了
    expect(expanded[0]![0]).toBeLessThan(0)
    expect(expanded[0]![1]).toBeLessThan(0)
  })

  it('非正缓冲距离不改变环', () => {
    expect(expandRingByMeters(BOX, 0)).toEqual(BOX)
    expect(expandRingByMeters(BOX, -100)).toEqual(BOX)
  })

  it('顶点不足的环原样返回', () => {
    expect(expandRingByMeters([[0, 0], [1, 1]], 100)).toEqual([[0, 0], [1, 1]])
  })
})

describe('featureKey 与 featureLabel', () => {
  it('标识按 GeoJSON id、常见属性键、序号依次回退', () => {
    expect(featureKey({ id: 7 }, 0)).toBe('7')
    expect(featureKey({ properties: { id: 'a1' } }, 1)).toBe('a1')
    expect(featureKey({ properties: { code: 'C9' } }, 2)).toBe('C9')
    expect(featureKey({ properties: {} }, 3)).toBe('index:3')
    expect(featureKey(null, 4)).toBe('index:4')
  })

  it('名称按中英文常见键回退，空白视为没有名称', () => {
    expect(featureLabel({ properties: { name: '深圳北站' } })).toBe('深圳北站')
    expect(featureLabel({ properties: { title: 'T' } })).toBe('T')
    expect(featureLabel({ properties: { 名称: '福田CBD' } })).toBe('福田CBD')
    expect(featureLabel({ properties: { name: '   ' } })).toBeUndefined()
    expect(featureLabel({ properties: {} })).toBeUndefined()
    expect(featureLabel(null)).toBeUndefined()
  })
})

describe('featureMatches 的口径', () => {
  const crossing = { type: 'LineString', coordinates: [[5, -5], [5, 15]] } as const

  it('intersects 命中穿过的线，contains 不命中', () => {
    expect(featureMatches(crossing, BOX, 'intersects')).toBe(true)
    expect(featureMatches(crossing, BOX, 'contains')).toBe(false)
  })

  it('undefined 几何不命中', () => {
    expect(featureMatches(undefined, BOX, 'intersects')).toBe(false)
  })
})

describe('selectFeatures', () => {
  const sources = [
    {
      layerId: 'layer_a',
      features: [
        point(5, 5, { name: 'A点' }),
        point(50, 50, { name: '远点' }),
        point(1, 9, { name: '边缘点' }),
      ],
    },
  ]

  it('包围盒选区筛出区域内的要素', () => {
    const result = selectFeatures(sources, {
      selection: { kind: 'bbox', bbox: { west: 0, south: 0, east: 10, north: 10 } },
    })
    expect(matchedIds(result)).toEqual(['index:0', 'index:2'])
    expect(result.matchedCount).toBe(2)
    expect(result.scannedCount).toBe(3)
    expect(result.scannedLayerCount).toBe(1)
    expect(result.truncated).toBe(false)
    expect(result.predicate).toBe('intersects')
    expect(result.kind).toBe('bbox')
  })

  it('带上图层与要素下标、名称与几何类型，供调用方反查', () => {
    const result = selectFeatures(sources, {
      selection: { kind: 'bbox', bbox: { west: 0, south: 0, east: 10, north: 10 } },
    })
    expect(result.matched[0]).toEqual({
      layerId: 'layer_a',
      featureIndex: 0,
      id: 'index:0',
      label: 'A点',
      geometryType: 'Point',
    })
  })

  it('多边形选区与包围盒选区口径一致', () => {
    const result = selectFeatures(sources, {
      selection: { kind: 'polygon', polygon: [[0, 0], [10, 0], [10, 10], [0, 10]] },
    })
    expect(matchedIds(result)).toEqual(['index:0', 'index:2'])
  })

  it('contains 只保留完全落在选区内的要素', () => {
    const line = {
      layerId: 'layer_line',
      features: [
        { geometry: { type: 'LineString', coordinates: [[2, 2], [8, 8]] } },
        { geometry: { type: 'LineString', coordinates: [[5, 5], [25, 5]] } },
      ] as FeatureLike[],
    }
    const selection = { kind: 'bbox' as const, bbox: { west: 0, south: 0, east: 10, north: 10 } }

    expect(selectFeatures([line], { selection, predicate: 'intersects' }).matchedCount).toBe(2)
    expect(selectFeatures([line], { selection, predicate: 'contains' }).matchedCount).toBe(1)
    // 质心口径：两条线的质心分别是 (5,5) 与 (15,5)
    expect(selectFeatures([line], { selection, predicate: 'centroid-in' }).matchedCount).toBe(1)
  })

  it('命中数超过上限时截断，但 matchedCount 仍是真实总数', () => {
    const many = {
      layerId: 'layer_many',
      features: Array.from({ length: 5 }, (_, index) => point(1, 1 + index * 0.1)),
    }
    const result = selectFeatures([many], {
      selection: { kind: 'bbox', bbox: { west: 0, south: 0, east: 10, north: 10 } },
      limit: 2,
    })
    expect(result.matched).toHaveLength(2)
    expect(result.matchedCount).toBe(5)
    expect(result.truncated).toBe(true)
  })

  it('默认上限是 MAX_SELECTED_FEATURES', () => {
    const many = {
      layerId: 'layer_many',
      features: Array.from(
        { length: MAX_SELECTED_FEATURES + 10 },
        (_, index) => point(1, 1 + index * 0.0001),
      ),
    }
    const result = selectFeatures([many], {
      selection: { kind: 'bbox', bbox: { west: 0, south: 0, east: 10, north: 10 } },
    })
    expect(result.matched).toHaveLength(MAX_SELECTED_FEATURES)
    expect(result.truncated).toBe(true)
  })

  it('跳过缺少几何的要素，也不计入扫描数', () => {
    const result = selectFeatures([{
      layerId: 'layer_x',
      features: [
        { type: 'Feature', geometry: null },
        point(1, 1),
      ] as FeatureLike[],
    }], {
      selection: { kind: 'bbox', bbox: { west: 0, south: 0, east: 10, north: 10 } },
    })
    expect(result.scannedCount).toBe(1)
    expect(result.matchedCount).toBe(1)
  })

  it('跨多个图层汇总，并记录扫过的图层数', () => {
    const result = selectFeatures([
      { layerId: 'a', features: [point(1, 1)] },
      { layerId: 'b', features: [point(2, 2), point(80, 80)] },
    ], {
      selection: { kind: 'bbox', bbox: { west: 0, south: 0, east: 10, north: 10 } },
    })
    expect(result.matchedCount).toBe(2)
    expect(result.scannedLayerCount).toBe(2)
    expect(result.matched.map(ref => ref.layerId)).toEqual(['a', 'b'])
  })

  it('空来源集合安全返回', () => {
    const result = selectFeatures([], {
      selection: { kind: 'bbox', bbox: { west: 0, south: 0, east: 10, north: 10 } },
    })
    expect(result.matchedCount).toBe(0)
    expect(result.scannedLayerCount).toBe(0)
  })

  it('选区非法时抛出可读错误', () => {
    expect(() => selectFeatures(sources, { selection: { kind: 'bbox' } }))
      .toThrow(/bbox is required/)
    expect(() => selectFeatures(sources, { selection: { kind: 'polygon', polygon: [[0, 0]] } }))
      .toThrow(/at least 3 valid vertices/)
  })

  it('回传选区面积、选区包围盒与命中要素并集包围盒', () => {
    const result = selectFeatures(sources, {
      selection: { kind: 'bbox', bbox: { west: 0, south: 0, east: 10, north: 10 } },
    })
    expect(result.bounds).toEqual({ west: 0, south: 0, east: 10, north: 10 })
    expect(result.area?.unit).toBe('km²')
    expect(result.area?.value).toBeGreaterThan(1_000_000)
    // 命中要素是 (5,5) 与 (1,9)
    expect(result.matchedBounds).toEqual({ west: 1, south: 5, east: 5, north: 9 })
  })
})

describe('缓冲区查询', () => {
  const selection = { kind: 'bbox' as const, bbox: { west: 0, south: 0, east: 1, north: 1 } }
  const near = {
    layerId: 'layer_near',
    // 距盒子右边界约 0.5° 经度，赤道附近约 55.6 km
    features: [point(1.5, 0.5, { name: '附近点' }), point(9, 9, { name: '很远点' })],
  }

  it('缓冲区外不命中，缓冲区内命中', () => {
    expect(selectFeatures([near], { selection }).matchedCount).toBe(0)
    expect(selectFeatures([near], { selection: { ...selection, bufferMeters: 100_000 } })
      .matchedCount).toBe(1)
  })

  it('带缓冲时回传与选区的最近距离', () => {
    const result = selectFeatures([near], {
      selection: { ...selection, bufferMeters: 100_000 },
    })
    const distance = result.matched[0]!.distanceMeters
    expect(distance).toBeDefined()
    // 到选区（而非扩张后的范围）的距离，落在 50~60 km 区间
    expect(distance!).toBeGreaterThan(50_000)
    expect(distance!).toBeLessThan(60_000)
  })

  it('不带缓冲时不计算距离', () => {
    const result = selectFeatures([{ layerId: 'l', features: [point(0.5, 0.5)] }], { selection })
    expect(result.matched[0]!.distanceMeters).toBeUndefined()
  })
})

describe('跨经线的端到端选区', () => {
  it('选中经度 180 附近的要素，而不是经度 0 附近的', () => {
    const result = selectFeatures([{
      layerId: 'layer_pacific',
      features: [point(180, 0), point(-179, 3), point(0, 0), point(-100, 0)],
    }], {
      selection: { kind: 'bbox', bbox: { west: 170, south: -5, east: -170, north: 5 } },
    })
    expect(result.matchedCount).toBe(2)
    expect(result.matched.map(ref => ref.featureIndex)).toEqual([0, 1])
    // 选区自身也按跨经线口径回传
    expect(result.bounds).toEqual({ west: 170, south: -5, east: -170, north: 5 })
  })
})

describe('matchedFeatureBounds 与 collectionBounds', () => {
  it('matchedFeatureBounds 只覆盖命中要素', () => {
    const sources = [{
      layerId: 'l',
      features: [point(1, 1), point(2, 2), point(90, 90)],
    }]
    const matched = [
      { layerId: 'l', featureIndex: 0, id: 'a', geometryType: 'Point' },
      { layerId: 'l', featureIndex: 1, id: 'b', geometryType: 'Point' },
    ]
    expect(matchedFeatureBounds(sources, matched))
      .toEqual({ west: 1, south: 1, east: 2, north: 2 })
  })

  it('matchedFeatureBounds 对空命中返回 null', () => {
    expect(matchedFeatureBounds([], [])).toBeNull()
  })

  it('collectionBounds 汇总 FeatureCollection 的范围', () => {
    expect(collectionBounds({ features: [point(1, 1), point(4, 6)] }))
      .toEqual({ west: 1, south: 1, east: 4, north: 6 })
    expect(collectionBounds(null)).toBeNull()
  })
})
